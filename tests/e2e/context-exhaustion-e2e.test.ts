#!/usr/bin/env bun
import { afterEach, describe, expect, it } from "bun:test";
/**
 * Live ground truth for context exhaustion — everything real: the embedded pi
 * agent, the real OpenAI Codex API (pi/openai-codex/gpt-5.6-luna,
 * authenticated from pi's credential store; CODEX_AUTH_JSON marks that the
 * store is provisioned and gates the suite), no mocks. Together the two tests
 * are the live on/off pair for auto-compaction (intermediates/55):
 *
 *   Test 1 — compaction default-OFF, terminateOn: contextExceeded.
 *   Each iteration re-sends a ~520k-token prompt into one continued session,
 *   so the second request carries >1M tokens and the REAL boundary rejects it.
 *   pi surfaces that rejection as a terminal error result ("Codex error: Your
 *   input exceeds the context window of this model…"), which the harness
 *   stamps context_overflow from pi's own detector — no wording of ours is
 *   involved. The loop must COMPLETE on it after exactly two iterations,
 *   with zero compact_boundary lines anywhere (proof the default is really
 *   off against the live API).
 *
 *   Test 2 — autoCompact: true, terminateOn: iterationLimit.
 *   Each iteration re-sends a ~150k-token prompt. pi compacts proactively
 *   against the model's catalog window (272k), so compaction fires by the
 *   second iteration and the loop keeps iterating THROUGH it to its limit.
 *   Compaction emits compact_boundary, which must NOT terminate an
 *   iterationLimit loop (execution-planner PRIORITY 1 applies only to
 *   contextExceeded loops).
 *
 * Why prompt injection: filling a window through tool reads is slow (pi's Read
 * caps one call at 50KB, ~13k tokens) and the provider's real limit is far
 * above the catalog's 272k — probed 2026-10-08, gpt-5.6-luna accepts 871k
 * input tokens and rejects ~969k. A loop ingesting files needed 70+
 * iterations and never got there. A prompt file carries the bulk directly:
 * two requests reach the real boundary in seconds, which is why this runs in
 * the ordinary e2e-live tier rather than as a human-started marathon. Both
 * tests still exercise the real session resume, the real provider error, and
 * pi's real compaction (summarization) call.
 *
 * Measured limits (2026-10-08): 581k/871k accepted, 969k/1.2M rejected;
 * gpt-5.3-codex-spark (the only sub-272k Codex entry) is refused on ChatGPT
 * accounts, so a smaller window is not an option on this route.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchHankweave } from "../utils/hankweave-server-test-helpers.js";
import { getFreePort } from "../utils/test-helpers.js";

const MODEL = "pi/openai-codex/gpt-5.6-luna";
/** The openai-codex credential lives in pi's store; the env var marks it provisioned. */
const hasCodexCredential = !!process.env.CODEX_AUTH_JSON;
/** Two or three 1M-token-scale requests plus server boot: well under this. */
const TEST_TIMEOUT_MS = 6 * 60 * 1_000;
const RUN_WAIT_MS = 4 * 60 * 1_000;

/**
 * ~4 chars per token for this vocabulary (measured 0.97 tokens per 4 chars on
 * gpt-5.6-luna). Numbered entries keep the text incompressible so the token
 * count is what it looks like.
 */
function bulkText(tokens: number): string {
  let out = "";
  for (let i = 0; out.length < tokens * 4; i++) {
    out += `Entry ${i}: alpha bravo charlie delta echo foxtrot golf hotel india juliett kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu\n`;
  }
  return out;
}

/** Write a hank whose loop codon ingests `promptTokens` of bulk per iteration. */
function writeHank(
  dir: string,
  opts: { promptTokens: number; autoCompact?: boolean; terminateOn: Record<string, unknown> },
): string {
  const promptPath = path.join(dir, "ingest-prompt.md");
  fs.writeFileSync(
    promptPath,
    `Below is a corpus to ingest into this session. Do not use any tools. After the corpus, follow the final instruction.\n\n${bulkText(opts.promptTokens)}\nReply with ONLY the word INGESTED.\n`,
  );
  const configPath = path.join(dir, "hank.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        hank: [
          {
            id: "initial-setup",
            name: "Initial Setup",
            promptText: "Reply with exactly: Setup done. Do not use any tools.",
            model: MODEL,
            continuationMode: "fresh",
            rigSetup: [
              {
                type: "command",
                command: { run: "mkdir -p large_content", workingDirectory: "project" },
              },
            ],
          },
          {
            type: "loop",
            id: "context-exhaustion-loop",
            name: "Context Exhaustion Loop",
            terminateOn: opts.terminateOn,
            budget: { maxTimeSeconds: 600 },
            codons: [
              {
                id: "ingest-content",
                name: "Ingest Corpus",
                promptFile: "./ingest-prompt.md",
                model: MODEL,
                continuationMode: "continue-previous",
                ...(opts.autoCompact !== undefined ? { autoCompact: opts.autoCompact } : {}),
              },
            ],
          },
          {
            id: "final-codon",
            name: "Final Codon",
            promptText:
              "Create a file at <%PROJECT_DIR%>/large_content/final_summary.txt containing exactly the text 'Loop completed. Final codon executed successfully.'",
            model: MODEL,
            continuationMode: "fresh",
          },
        ],
      },
      null,
      2,
    ),
  );
  return configPath;
}

/** Count compact_boundary lines across every codon JSONL log of a run. */
function countCompactBoundaries(executionDir: string): number {
  let count = 0;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith("-codon.log")) {
        const content = fs.readFileSync(p, "utf-8");
        for (const line of content.split("\n")) {
          if (line.includes('"compact_boundary"')) count++;
        }
      }
    }
  };
  walk(executionDir);
  return count;
}

describe("Context Exhaustion E2E Test", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // best-effort
      }
    }
  });

  async function launch(prefix: string, hankOpts: Parameters<typeof writeHank>[1]) {
    const hankDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
    cleanups.push(() => fs.rmSync(hankDir, { recursive: true, force: true }));
    const configPath = writeHank(hankDir, hankOpts);
    const port = await getFreePort();
    const hankweave = await launchHankweave({
      port,
      configPath,
      executionDir: hankDir,
      reuseTestDirectory: true,
      logPrefix: `[${prefix}]`,
      extraArgs: ["--force"],
    });
    cleanups.push(() => hankweave.stop());
    await hankweave.waitForEvent("server.ready", 30_000);
    return hankweave;
  }

  function ingestIterations(hankweave: Awaited<ReturnType<typeof launch>>) {
    return hankweave
      .getState()
      .runs[0].codons.filter((c) => String(c.codonId).startsWith("ingest-content#"));
  }

  it.skipIf(!hasCodexCredential)(
    "compaction OFF: the real provider overflow terminates a contextExceeded loop",
    async () => {
      const hankweave = await launch("context-exhaustion", {
        promptTokens: 520_000,
        terminateOn: { type: "contextExceeded" },
      });
      await hankweave.waitForCodonCompletion("initial-setup");

      // Compaction is OFF (default): the loop must terminate on the real
      // overflow rejection and the run must COMPLETE (not fail, not run
      // forever — the loop budget is only the runaway brake).
      await hankweave.waitForRunToComplete(RUN_WAIT_MS);

      // The runtime logs this when an exit event carries the exhaustion
      // flag — the authoritative marker that the signal genuinely arrived.
      expect(hankweave.serverLogFile()).toContain(
        "[HANKWEAVE-SERVER] Context exceeded error detected",
      );

      // Iteration 0 fits (~520k); iteration 1 carries >1M and is rejected,
      // terminating the loop. A loop that did not see the signal would run on
      // until the budget brake.
      const iterations = ingestIterations(hankweave);
      expect(iterations.map((c) => c.status)).toEqual(["completed", "completed"]);

      // Compaction default is OFF — the live proof: not a single
      // compact_boundary in any codon log. The boundary arrived as the
      // provider's overflow error (stamped by the harness), not as compaction.
      expect(countCompactBoundaries(hankweave.executionDir)).toBe(0);

      // The post-loop codon ran.
      const finalCompleted = hankweave
        .getEvents()
        .find(
          (e) =>
            e.type === "codon.completed" &&
            e.data.codonId === "final-codon" &&
            e.data.success === true,
        );
      expect(finalCompleted).toBeDefined();
      const summaryPath = path.join(
        hankweave.executionDir,
        "agentRoot",
        "large_content",
        "final_summary.txt",
      );
      expect(fs.existsSync(summaryPath)).toBe(true);
      expect(fs.readFileSync(summaryPath, "utf-8")).toContain("Loop completed");
    },
    { timeout: TEST_TIMEOUT_MS },
  );

  it.skipIf(!hasCodexCredential)(
    "autoCompact ON: pi compacts at the boundary and an iterationLimit loop runs through it",
    async () => {
      const hankweave = await launch("context-exhaustion-iterlimit", {
        promptTokens: 150_000,
        autoCompact: true,
        terminateOn: { type: "iterationLimit", limit: 3 },
      });
      await hankweave.waitForCodonCompletion("initial-setup");

      // ON-mode contract (intermediates/55): the codon opts in, so when the
      // session crosses pi's compaction threshold (catalog window 272k minus
      // its reserve) on the second request, pi compacts and keeps going. An
      // iterationLimit loop must iterate THROUGH the boundary to its limit —
      // the exhaustion flag only terminates terminateOn:contextExceeded loops.
      await hankweave.waitForRunToComplete(RUN_WAIT_MS);

      // The boundary genuinely happened mid-loop...
      expect(hankweave.serverLogFile()).toContain(
        "[HANKWEAVE-SERVER] Context exceeded error detected",
      );
      // ...as REAL compaction: autoCompact: true produced compact_boundary
      // lines in the codon logs (the live ON-mode proof, mirroring test 1's
      // zero-boundary OFF-mode proof).
      expect(countCompactBoundaries(hankweave.executionDir)).toBeGreaterThan(0);

      // ...and the loop still ran its full iteration count.
      const iterations = ingestIterations(hankweave);
      expect(iterations.map((c) => c.status)).toEqual(["completed", "completed", "completed"]);

      // The post-loop codon ran (the run completed normally).
      expect(
        fs.existsSync(
          path.join(hankweave.executionDir, "agentRoot", "large_content", "final_summary.txt"),
        ),
      ).toBe(true);
    },
    { timeout: TEST_TIMEOUT_MS },
  );
});
