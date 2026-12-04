#!/usr/bin/env bun
/**
 * E2E: the same hank, through the real headless CLI, on both codon runtimes —
 * the embedded pi SDK, and omp over its RPC mode (`HANKWEAVE_OMP`, which is
 * how Langton runs every hank). Offline and keyless: a local OpenAI
 * chat-completions mock stands in for the model and scripts the agent's tool
 * calls, so each runtime's REAL tools touch the workspace.
 *
 * The hank is two codons:
 *
 * 1. `write-and-edit` (fresh, watching notes.md): the agent writes notes.md
 *    ("alpha"), then edits it to "beta" with the runtime's own edit tool —
 *    pi's `edit` (path + edits[]), omp's hashline `edit` (one patch naming
 *    `[notes.md#TAG]`, the tag read back from omp's `read` first).
 * 2. `recall` (continue-previous): answers whether it can see the first
 *    codon's conversation, which only a resumed session carries.
 *
 * Per runtime, the contract a hank author relies on: the run exits 0 and
 * says which runtime ran it; the edit lands on disk; `file.updated` journals
 * the write as created and the edit as modified (what sentinels watching
 * files see); the continuation resumes the first codon's session from that
 * runtime's session folder; the codon log names the file tools as hankweave
 * does (Write, Edit) and carries the usage the provider reported. Then the
 * two runtimes are compared: same files, same file events, same outcome.
 *
 * The omp half needs an omp binary: HANKWEAVE_TEST_OMP names it (CI installs
 * a pinned release on ubuntu and macos; locally, `which omp`). Without one,
 * the pi half runs and the omp half and the comparison report as skipped.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { rehydrateDietedJournal } from "../../server/storage/journal-diet.js";
import { logMessageSchema } from "../../server/types/codon-log-schema.js";
import { writeOmpMockModels } from "../utils/omp-mock-models.js";
import { generateTestTimestamp, getFreePort } from "../utils/test-helpers.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TEST_AREA = path.join(PROJECT_ROOT, "tests", "test-area");
const TEST_OMP = process.env.HANKWEAVE_TEST_OMP?.trim() || undefined;

const MODEL = "pi/mocklocal/mock-1";
const TASK_ONE = "TASK-ONE";
const TASK_TWO = "TASK-TWO";
const ONE_DONE = "NOTES WRITTEN AND EDITED";
const TWO_SAW = "RECALL SAW THE FIRST CODON";
const TWO_BLIND = "RECALL SAW NOTHING BEFORE";
const NOTES = "notes.md";
/** Usage the mock reports on every completion, so a codon's total is checkable. */
const USAGE = { prompt_tokens: 40, completion_tokens: 7 };

const SPAWN_TIMEOUT_MS = 180_000;
const TEST_TIMEOUT_MS = 240_000;

type Runtime = "pi" | "omp";

interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: unknown[];
}

interface ChatRequest {
  messages: ChatMessage[];
  tools?: Array<{ function: { name: string; parameters?: { properties?: object } } }>;
}

/** A message's text, whether content is a string or an array of parts. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
}

type Reply = { text: string } | { tool: string; args: Record<string, unknown> };

/** The last user message carrying a task marker: which codon a request is for (-1: none). */
function lastTaskIndex(messages: ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const text = textOf(messages[index].content);
    if (messages[index].role === "user" && (text.includes(TASK_ONE) || text.includes(TASK_TWO))) {
      return index;
    }
  }
  return -1;
}

/**
 * `write-and-edit`'s next move, by how many tool results it has seen. The
 * edit is spoken in the dialect the request's `edit` tool declares: `input`
 * (omp's hashline patch, after a read for its tag) or `path` + `edits` (pi's).
 */
function writeAndEditReply(body: ChatRequest, results: ChatMessage[]): Reply {
  const edit = body.tools?.find((t) => t.function.name === "edit");
  const hashline = !!edit && "input" in (edit.function.parameters?.properties ?? {});
  // omp's tools require a stated intent (`i`); pi's take none.
  const intent = hashline ? { i: "scripted by the e2e mock" } : {};
  const hashlineEdit = (): Reply => {
    const tag = /#([0-9A-Fa-f]{4})\]/.exec(textOf(results.at(-1)?.content))?.[1];
    return {
      tool: "edit",
      args: { input: `[${NOTES}#${tag ?? "0000"}]\nPUT 1.=1:\n+beta\n`, ...intent },
    };
  };
  const steps: Array<() => Reply> = hashline
    ? [() => ({ tool: "read", args: { path: NOTES, ...intent } }), hashlineEdit]
    : [
        () => ({
          tool: "edit",
          args: { path: NOTES, edits: [{ oldText: "alpha", newText: "beta" }] },
        }),
      ];
  steps.unshift(() => ({ tool: "write", args: { path: NOTES, content: "alpha\n", ...intent } }));
  return steps[results.length]?.() ?? { text: ONE_DONE };
}

/**
 * The agent the mock plays: the codon a request belongs to, and its reply.
 * `recall` says whether its conversation holds the first codon's reply, which
 * only a resumed session carries.
 */
function script(body: ChatRequest): { codon: string | undefined; reply: Reply } {
  const { messages } = body;
  const task = lastTaskIndex(messages);
  // omp asks a model a sum of its own before a session (no tools, no task).
  if (task === -1) return { codon: undefined, reply: { text: "391" } };
  if (textOf(messages[task].content).includes(TASK_TWO)) {
    const sawFirst = messages.some(
      (m) => m.role === "assistant" && textOf(m.content).includes(ONE_DONE),
    );
    return { codon: "recall", reply: { text: sawFirst ? TWO_SAW : TWO_BLIND } };
  }
  const results = messages.slice(task + 1).filter((m) => m.role === "tool");
  return { codon: "write-and-edit", reply: writeAndEditReply(body, results) };
}

/** The mock provider: a streamed chat completion per scripted reply; counts requests per codon. */
function startMockProvider() {
  const requestsPerCodon = new Map<string, number>();
  const bodies: ChatRequest[] = [];
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
        return new Response("not found", { status: 404 });
      }
      const body = (await req.json()) as ChatRequest;
      bodies.push(body);
      const { codon, reply } = script(body);
      if (codon) requestsPerCodon.set(codon, (requestsPerCodon.get(codon) ?? 0) + 1);

      const chunk = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
      const base = { id: `chatcmpl-${++calls}`, object: "chat.completion.chunk", created: 1 };
      const delta =
        "text" in reply
          ? { role: "assistant", content: reply.text }
          : {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call_${calls.toString(16).padStart(8, "0")}`,
                  type: "function",
                  function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
                },
              ],
            };
      const sse = [
        chunk({ ...base, model: "mock-1", choices: [{ index: 0, delta, finish_reason: null }] }),
        chunk({
          ...base,
          model: "mock-1",
          choices: [
            { index: 0, delta: {}, finish_reason: "text" in reply ? "stop" : "tool_calls" },
          ],
        }),
        chunk({
          ...base,
          model: "mock-1",
          choices: [],
          usage: { ...USAGE, total_tokens: USAGE.prompt_tokens + USAGE.completion_tokens },
        }),
        "data: [DONE]\n\n",
      ].join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { server, requestsPerCodon, bodies, baseUrl: `http://127.0.0.1:${server.port}/v1` };
}

interface CodonLogRecord {
  type: string;
  subtype?: string;
  session_id?: string;
  is_error?: boolean;
  usage?: { input_tokens: number; output_tokens: number };
  message?: { content?: Array<{ type: string; name?: string; text?: string }> };
}

interface RunOutcome {
  runtime: Runtime;
  exitCode: number;
  stdout: string;
  stderr: string;
  execDir: string;
  /** notes.md in the agent root after the run (null: absent). */
  notes: string | null;
  /** notes.md's file.updated events from tool calls, in journal order. */
  noteEvents: Array<{ action: string; toolUseId?: string }>;
  logs: Record<"write-and-edit" | "recall", CodonLogRecord[]>;
  requestsPerCodon: Map<string, number>;
  bodies: ChatRequest[];
}

function readCodonLog(execDir: string, codonId: string): CodonLogRecord[] {
  const runsDir = path.join(execDir, ".hankweave/runs");
  if (!fs.existsSync(runsDir)) return [];
  const file = fs
    .readdirSync(runsDir)
    .map((run) => path.join(runsDir, run, `${codonId}-codon.log`))
    .find((candidate) => fs.existsSync(candidate));
  if (!file) return [];
  return fs
    .readFileSync(file, "utf-8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

async function readNoteEvents(execDir: string): Promise<RunOutcome["noteEvents"]> {
  const eventsDir = path.join(execDir, ".hankweave/events");
  const live = path.join(eventsDir, "events.jsonl");
  const text = fs.existsSync(live)
    ? fs.readFileSync(live, "utf-8")
    : (await rehydrateDietedJournal(eventsDir)).toString("utf-8");
  return text
    .split("\n")
    .filter((line) => line.includes('"file.updated"'))
    .map((line) => JSON.parse(line))
    .filter((event) => event.data?.path === NOTES && event.data?.source?.kind === "tool_use")
    .map((event) => ({ action: event.data.action, toolUseId: event.data.source.toolUseId }));
}

/** Run the two-codon hank once on `runtime` through the headless CLI. */
async function runHank(runtime: Runtime, cleanups: Array<() => void>): Promise<RunOutcome> {
  const mock = startMockProvider();
  cleanups.push(() => mock.server.stop(true));

  fs.mkdirSync(TEST_AREA, { recursive: true });
  const work = fs.mkdtempSync(
    path.join(TEST_AREA, `codon-runtimes-${runtime}-${generateTestTimestamp()}-`),
  );
  cleanups.push(() => fs.rmSync(work, { recursive: true, force: true }));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), `codon-runtimes-${runtime}-`));
  cleanups.push(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const configPath = path.join(work, "hank.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      hank: [
        {
          id: "write-and-edit",
          name: "write-and-edit",
          promptText: `${TASK_ONE}: write ${NOTES} saying alpha, then edit it to say beta.`,
          model: MODEL,
          continuationMode: "fresh",
          checkpointedFiles: [NOTES],
        },
        {
          id: "recall",
          name: "recall",
          promptText: `${TASK_TWO}: what did you do to ${NOTES}?`,
          model: MODEL,
          continuationMode: "continue-previous",
        },
      ],
    }),
  );
  const dataPath = path.join(work, "input.txt");
  fs.writeFileSync(dataPath, "codon runtimes e2e input\n");
  const execDir = path.join(work, "execution");

  const env: Record<string, string | undefined> = {
    ...process.env,
    PI_OFFLINE: "1",
  };
  // An omp session running this test exports its own profile: never let it in.
  for (const key of ["HANKWEAVE_OMP", "PI_PROFILE", "OMP_PROFILE", "PI_CONFIG_FILES"]) {
    delete env[key];
  }
  if (runtime === "pi") {
    const piDir = path.join(scratch, "pi-agent");
    fs.mkdirSync(piDir);
    fs.writeFileSync(
      path.join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          mocklocal: {
            baseUrl: mock.baseUrl,
            api: "openai-completions",
            apiKey: "test-key-never-checked",
            models: [
              {
                id: "mock-1",
                name: "Mock",
                contextWindow: 128000,
                maxTokens: 4096,
                cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      }),
    );
    env.PI_CODING_AGENT_DIR = piDir;
  } else {
    if (!TEST_OMP) throw new Error("the omp run needs HANKWEAVE_TEST_OMP");
    // omp reads its models from its home; HANKWEAVE_HOME hands omp (and only
    // omp: it is the codon environment's HOME) a home with the mock in it.
    const ompHome = path.join(scratch, "omp-home");
    delete env.PI_CODING_AGENT_DIR;
    env.HANKWEAVE_OMP = TEST_OMP;
    env.HANKWEAVE_HOME = ompHome;
    writeOmpMockModels(TEST_OMP, ompHome, mock.baseUrl, { env });
  }

  const proc = Bun.spawn(
    [
      "bun",
      path.join(PROJECT_ROOT, "server/index.ts"),
      "--execution",
      execDir,
      "--config",
      configPath,
      "--data",
      dataPath,
      "--port",
      String(await getFreePort()),
      "--headless",
      "-y",
    ],
    { cwd: PROJECT_ROOT, env, stdout: "pipe", stderr: "pipe" },
  );
  const watchdog = setTimeout(() => proc.kill(), SPAWN_TIMEOUT_MS);
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  clearTimeout(watchdog);

  const notesPath = path.join(execDir, "agentRoot", NOTES);
  return {
    runtime,
    exitCode,
    stdout,
    stderr,
    execDir,
    notes: fs.existsSync(notesPath) ? fs.readFileSync(notesPath, "utf-8") : null,
    noteEvents: fs.existsSync(path.join(execDir, ".hankweave/events"))
      ? await readNoteEvents(execDir)
      : [],
    logs: {
      "write-and-edit": readCodonLog(execDir, "write-and-edit"),
      recall: readCodonLog(execDir, "recall"),
    },
    requestsPerCodon: mock.requestsPerCodon,
    bodies: mock.bodies,
  };
}

/** What the run printed and the mock saw, for a failing assertion's message. */
function evidence(outcome: RunOutcome): string {
  return [
    `exit ${outcome.exitCode} (${outcome.runtime}), execution ${outcome.execDir}`,
    `stdout (tail):\n${outcome.stdout.slice(-3000)}`,
    `stderr (tail):\n${outcome.stderr.slice(-2000)}`,
    `mock requests per codon: ${JSON.stringify([...outcome.requestsPerCodon])}`,
    `notes.md file events: ${JSON.stringify(outcome.noteEvents)}`,
    `write-and-edit tool calls: ${JSON.stringify(
      outcome.logs["write-and-edit"].flatMap((record) =>
        (record.message?.content ?? []).filter((part) => part.type === "tool_use"),
      ),
    ).slice(0, 2000)}`,
  ].join("\n");
}

function toolUses(records: CodonLogRecord[]): string[] {
  return records.flatMap((record) =>
    record.type === "assistant"
      ? (record.message?.content ?? []).flatMap((part) =>
          part.type === "tool_use" && part.name ? [part.name] : [],
        )
      : [],
  );
}

function assistantText(records: CodonLogRecord[]): string {
  return records
    .flatMap((record) =>
      record.type === "assistant"
        ? (record.message?.content ?? []).flatMap((part) =>
            part.type === "text" ? [part.text] : [],
          )
        : [],
    )
    .join("\n");
}

const RUNTIMES: Runtime[] = ["pi", "omp"];
/** omp's half runs only with a binary named; without one its tests report as skipped. */
const skips = (runtime: Runtime) => runtime === "omp" && !TEST_OMP;

describe("E2E: the same hank on both codon runtimes (pi, omp)", () => {
  const cleanups: Array<() => void> = [];
  const outcomes = new Map<Runtime, RunOutcome>();

  beforeAll(async () => {
    for (const runtime of RUNTIMES) {
      if (!skips(runtime)) outcomes.set(runtime, await runHank(runtime, cleanups));
    }
  }, 2 * SPAWN_TIMEOUT_MS);

  afterAll(() => {
    for (const cleanup of cleanups.reverse()) {
      try {
        cleanup();
      } catch {
        // best-effort
      }
    }
  });

  const outcome = (runtime: Runtime): RunOutcome => {
    const found = outcomes.get(runtime);
    if (!found) throw new Error(`no ${runtime} run`);
    return found;
  };

  for (const runtime of RUNTIMES) {
    describe.skipIf(skips(runtime))(
      runtime === "omp" ? "omp (needs HANKWEAVE_TEST_OMP)" : runtime,
      () => {
        test(
          "runs both codons to completion and names its runtime at startup",
          () => {
            const run = outcome(runtime);
            expect(run.exitCode, evidence(run)).toBe(0);
            const banner = stripVTControlCharacters(run.stdout);
            expect(banner, evidence(run)).toMatch(new RegExp(`Runtime\\s+→\\s+${runtime}\\b`));
          },
          TEST_TIMEOUT_MS,
        );

        test(
          "the agent's write then edit land in the workspace",
          () => {
            const run = outcome(runtime);
            expect(run.notes, evidence(run)).toBe("beta\n");
          },
          TEST_TIMEOUT_MS,
        );

        test(
          "file.updated journals the write as created and the edit as modified",
          () => {
            const run = outcome(runtime);
            expect(
              run.noteEvents.map((event) => event.action),
              evidence(run),
            ).toEqual(["created", "modified"]);
          },
          TEST_TIMEOUT_MS,
        );

        test(
          "the codon log names the file tools as hankweave does and sums the provider's usage",
          () => {
            const run = outcome(runtime);
            const records = run.logs["write-and-edit"];
            for (const record of records) logMessageSchema.parse(record);
            const tools = toolUses(records);
            expect(tools, evidence(run)).toContain("Write");
            expect(tools, evidence(run)).toContain("Edit");
            const result = records.find((record) => record.type === "result");
            expect(result?.is_error, evidence(run)).toBe(false);
            const requests = run.requestsPerCodon.get("write-and-edit") ?? 0;
            expect(requests).toBeGreaterThan(0);
            expect(result?.usage?.input_tokens).toBe(requests * USAGE.prompt_tokens);
            expect(result?.usage?.output_tokens).toBe(requests * USAGE.completion_tokens);
          },
          TEST_TIMEOUT_MS,
        );

        test(
          "a continue-previous codon resumes the first codon's session from its runtime's folder",
          () => {
            const run = outcome(runtime);
            expect(assistantText(run.logs.recall), evidence(run)).toContain(TWO_SAW);
            const firstSession = run.logs["write-and-edit"].find(
              (record) => record.type === "system" && record.subtype === "init",
            )?.session_id;
            const sessions = fs.readdirSync(
              path.join(run.execDir, `.hankweave/logs/${runtime}-sessions`),
            );
            expect(firstSession).toBeTruthy();
            expect(sessions.some((name) => name.endsWith(`_${firstSession}.jsonl`))).toBe(true);
          },
          TEST_TIMEOUT_MS,
        );
      },
    );
  }

  test.skipIf(!TEST_OMP)(
    "pi and omp agree: same file, same file events, same codon outcomes",
    () => {
      const [pi, omp] = [outcome("pi"), outcome("omp")];
      expect(omp.notes).toBe(pi.notes);
      expect(omp.noteEvents.map((e) => e.action)).toEqual(pi.noteEvents.map((e) => e.action));
      for (const codon of ["write-and-edit", "recall"] as const) {
        const verdict = (run: RunOutcome) =>
          run.logs[codon].find((record) => record.type === "result")?.subtype;
        expect(verdict(omp)).toBe(verdict(pi));
      }
      // omp reads the file before its hashline edit; otherwise the same calls.
      const fileTools = (run: RunOutcome) =>
        toolUses(run.logs["write-and-edit"]).filter((name) => name !== "Read");
      expect(fileTools(omp)).toEqual(fileTools(pi));
    },
    TEST_TIMEOUT_MS,
  );
});
