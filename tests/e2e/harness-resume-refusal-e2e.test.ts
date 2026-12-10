#!/usr/bin/env bun
/**
 * E2E: an execution keeps its harnesses (spec 73). Resuming it with settings
 * that would move its planned codons to another harness must be refused at
 * startup, before anything runs: a session one harness started can't be
 * continued on another, and a plan run half on each fails partway (the
 * reproduction: a resumed loop split across two harnesses died at the first
 * `continue-previous` that crossed).
 *
 * Through the REAL CLI, offline and keyless:
 *
 * 1. Run 1 starts on the DEFAULT harness (pi; HANKWEAVE_OMP unset) against the
 *    local mock provider of tests/e2e/noop-resume-e2e.test.ts
 *    (`PI_CODING_AGENT_DIR` models.json defines `mocklocal`; `PI_OFFLINE=1`).
 *    The first codon completes; the provider holds the second codon's request
 *    open, and the run is interrupted there.
 * 2. Run 2 resumes with `--harness mockacp`, a custom ACP harness the
 *    hankweave.json in the working directory declares over
 *    tests/utils/mock-acp-agent.ts. Its model check passes (the mock offers
 *    `mock-1`), so the only thing that can stop it is the refusal: exit 1,
 *    naming every planned codon and the move, with nothing run.
 * 3. Run 3 resumes on the default harness again and finishes: the refusal is
 *    about the harness changing, not about resuming.
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { HankweaveState } from "../../server/types/state-types.js";
import {
  type LaunchedServer,
  type LaunchServerOptions,
  launchHankweave,
  ServerLaunchError,
} from "../utils/hankweave-server-test-helpers.js";
import { generateTestTimestamp, getFreePort, waitForCondition } from "../utils/test-helpers.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TEST_AREA = path.join(PROJECT_ROOT, "tests", "test-area");
const MOCK_ACP_AGENT = path.join(PROJECT_ROOT, "tests", "utils", "mock-acp-agent.ts");

const MOCK_REPLY = "MOCK PROVIDER OK";
/** In the second codon's prompt: the mock provider holds such a request open while `holding`. */
const HOLD_MARKER = "SECOND-CODON-HOLD";
const TEST_TIMEOUT_MS = 300_000;

/**
 * Minimal OpenAI chat-completions endpoint streaming one canned reply. While
 * `holding`, a request carrying HOLD_MARKER gets its headers and then nothing,
 * so the codon is mid-turn until the run is interrupted.
 */
function startMockProvider() {
  const state = { holding: true, held: 0, requests: 0 };
  const chunk = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
        return new Response("not found", { status: 404 });
      }
      state.requests += 1;
      const body = await req.text();
      const headers = { "content-type": "text/event-stream", "cache-control": "no-cache" };
      if (state.holding && body.includes(HOLD_MARKER)) {
        state.held += 1;
        // Never enqueues or closes: the client's abort ends it.
        return new Response(new ReadableStream({ start() {} }), { headers });
      }
      const base = {
        id: `chatcmpl-mock-${state.requests}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "mock-1",
      };
      return new Response(
        [
          chunk({
            ...base,
            choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
          }),
          chunk({
            ...base,
            choices: [{ index: 0, delta: { content: MOCK_REPLY }, finish_reason: null }],
          }),
          chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
          chunk({
            ...base,
            choices: [],
            usage: { prompt_tokens: 40, completion_tokens: 7, total_tokens: 47 },
          }),
          "data: [DONE]\n\n",
        ].join(""),
        { headers },
      );
    },
  });
  return { server, state };
}

describe("E2E: an execution refuses to resume on another harness", () => {
  const cleanups: Array<() => void | Promise<void>> = [];

  afterAll(async () => {
    for (const fn of cleanups.reverse()) {
      try {
        await fn();
      } catch {
        // best-effort
      }
    }
  });

  test(
    "started on the default harness, interrupted, resumed with --harness mockacp: refused",
    async () => {
      const mock = startMockProvider();
      cleanups.push(() => mock.server.stop(true));

      fs.mkdirSync(TEST_AREA, { recursive: true });
      const workDir = fs.mkdtempSync(
        path.join(TEST_AREA, `harness-resume-refusal-${generateTestTimestamp()}-`),
      );
      cleanups.push(() => fs.rmSync(workDir, { recursive: true, force: true }));

      // pi's config root: the keyless local provider, spelled `mocklocal/mock-1`
      // (no `pi/` prefix, so the custom harness may run it too).
      const piDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-resume-pi-"));
      cleanups.push(() => fs.rmSync(piDir, { recursive: true, force: true }));
      fs.writeFileSync(
        path.join(piDir, "models.json"),
        JSON.stringify({
          providers: {
            mocklocal: {
              baseUrl: `http://127.0.0.1:${mock.server.port}/v1`,
              api: "openai-completions",
              apiKey: "test-key-never-checked",
              models: [
                {
                  id: "mock-1",
                  name: "Local Mock Model",
                  contextWindow: 128000,
                  maxTokens: 4096,
                  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        }),
      );

      // The working directory's hankweave.json declares the second harness.
      fs.writeFileSync(
        path.join(workDir, "hankweave.json"),
        JSON.stringify({
          harnesses: {
            mockacp: {
              command: [
                "env",
                `MOCK_ACP_HOME=${path.join(workDir, "mock-acp-home")}`,
                "MOCK_ACP_MODELS=mock-1",
                "bun",
                MOCK_ACP_AGENT,
              ],
              providers: ["mocklocal"],
            },
          },
        }),
      );

      const configPath = path.join(workDir, "hank.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          hank: [
            {
              id: "first",
              name: "first",
              model: "mocklocal/mock-1",
              continuationMode: "fresh",
              promptText: `Reply with exactly: ${MOCK_REPLY}`,
            },
            {
              id: "second",
              name: "second",
              model: "mocklocal/mock-1",
              continuationMode: "continue-previous",
              promptText: `${HOLD_MARKER}: reply with exactly: ${MOCK_REPLY}`,
            },
          ],
        }),
      );
      const dataPath = path.join(workDir, "input.txt");
      fs.writeFileSync(dataPath, "harness resume refusal e2e input\n");
      const executionDir = path.join(workDir, "execution");

      const launch = async (
        name: string,
        options: Pick<LaunchServerOptions, "harness"> = {},
      ): Promise<LaunchedServer> => {
        const server = await launchHankweave({
          port: await getFreePort(),
          cwd: workDir,
          configPath,
          dataDir: dataPath,
          executionDir,
          reuseTestDirectory: true,
          logPrefix: `[harness-resume ${name}]`,
          extraArgs: ["--headless", "-y"],
          env: { PI_CODING_AGENT_DIR: piDir, PI_OFFLINE: "1" },
          // The default harness is pi only without these.
          unsetEnv: ["HANKWEAVE_OMP", "HANKWEAVE_RUNTIME_HARNESS"],
          ...options,
        });
        cleanups.push(async () => {
          if (server.process.exitCode === null && server.process.signalCode === null) {
            await server.kill();
          }
        });
        return server;
      };
      const readState = (): HankweaveState =>
        JSON.parse(fs.readFileSync(path.join(executionDir, ".hankweave", "state.json"), "utf-8"));
      const planHarnesses = (state: HankweaveState) =>
        state.executionPlan.map((entry) => [entry.codonId, entry.codon.harness]);

      // ── Run 1: the default harness, interrupted mid-way ──────────────────
      const run1 = await launch("run 1 (default)");
      await run1.waitForState(
        (state) =>
          state.runs.some((run) =>
            run.codons.some((c) => c.codonId === "first" && c.status === "completed"),
          ),
        120_000,
      );
      await waitForCondition(() => mock.state.held > 0, 60_000);
      await run1.stop(30_000);

      const interrupted = readState();
      // The plan records the default the run started on, pinned per codon.
      expect(planHarnesses(interrupted)).toEqual([
        ["first", "pi"],
        ["second", "pi"],
      ]);
      const secondDone = interrupted.runs.some((run) =>
        run.codons.some((c) => c.codonId === "second" && c.status === "completed"),
      );
      expect(secondDone).toBe(false);

      // ── Run 2: another harness must be refused before anything runs ──────
      const refused = await launch("run 2 (--harness mockacp)", { harness: "mockacp" }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(ServerLaunchError);
      const failure = refused as ServerLaunchError;
      expect(failure.exitCode).toBe(1);
      expect(failure.stderr).toContain("can't resume on a different harness");
      expect(failure.stderr).toContain("pi → mockacp: first, second");
      expect(failure.stderr).toContain("--new");
      // A refusal the message explains prints no stack.
      expect(failure.stderr).not.toContain("Stack trace");

      // Nothing ran: no new run, and the saved plan still names pi.
      const afterRefusal = readState();
      expect(afterRefusal.runs.length).toBe(interrupted.runs.length);
      expect(planHarnesses(afterRefusal)).toEqual(planHarnesses(interrupted));

      // ── Run 3: the harness it started on still resumes it ────────────────
      mock.state.holding = false;
      const run3 = await launch("run 3 (default)");
      const finished = await run3.waitForState(
        (state) =>
          state.runs.some((run) =>
            run.codons.some((c) => c.codonId === "second" && c.status === "completed"),
          ),
        120_000,
      );
      expect(planHarnesses(finished)).toEqual([
        ["first", "pi"],
        ["second", "pi"],
      ]);
    },
    TEST_TIMEOUT_MS,
  );
});
