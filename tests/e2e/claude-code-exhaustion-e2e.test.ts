#!/usr/bin/env bun
/**
 * Live door suite: Claude Code over ACP at the real context boundary.
 *
 * Restores the Claude half of the context-exhaustion suite (the marathon on
 * develop, whose Claude cells PR #303 removed) on the ACP door: the pinned
 * adapter, the real CLI, claude-haiku-4-5 and its real 200k window. Together
 * the two tests are the live on/off pair for auto-compaction (intermediates/55):
 *
 *   Test 1 — compaction default-OFF (the door sets DISABLE_AUTO_COMPACT),
 *   terminateOn: contextExceeded. The loop codon's prompt alone is ~250k
 *   tokens, so the very first request is over the window: the API refuses it
 *   ("prompt is too long", unbilled) and Claude Code ends the turn with a
 *   "Prompt is too long" error result, which the door stamps as overflow. The
 *   loop must COMPLETE on it after one iteration, with zero compact_boundary
 *   lines, and the post-loop codon must run.
 *
 *   Test 2 — autoCompact: true, terminateOn: iterationLimit. The codon opts in
 *   and shrinks Claude Code's compaction window through its own env
 *   (CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, CLAUDE_CODE_AUTO_COMPACT_WINDOW: the
 *   vetting's item 7 settings), so a few small turns cross it. Claude Code
 *   compacts (compact_boundary, trigger auto, in the codon log) and the
 *   iterationLimit loop runs THROUGH it to its limit: exhaustion terminates
 *   only contextExceeded loops.
 *
 * The same boundaries are pinned offline, for free, against a mock endpoint in
 * claude-code-mock-endpoint-e2e.test.ts; only this suite proves the real API
 * and the real Claude Code still produce those shapes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  assistantText,
  countCompactBoundaries,
  type DoorRun,
  HAIKU,
  installPinnedClaudeCode,
  launchDoorHank,
  type PinnedClaudeCode,
  readCodonLog,
  stopQuietly,
} from "../utils/claude-code-door.js";

const RUN_WAIT_MS = 5 * 60_000;
const SENTENCE = "The quick brown fox jumps over the lazy dog. ";

/** `reps` sentences, ~10 tokens each, numbered so the text doesn't compress. */
function filler(reps: number): string {
  let out = "";
  for (let i = 0; i < reps; i++) out += `${i}: ${SENTENCE}`;
  return out;
}

const plainCodon = (id: string, reply: string) => ({
  id,
  name: id,
  harness: "claude-code",
  model: HAIKU,
  continuationMode: "fresh",
  promptText: `Do not use any tools. Reply with exactly: ${reply}`,
});
/** The loop codon continues a session: this opens it. */
const setupCodon = plainCodon("setup", "SETUP DONE");
const finalCodon = plainCodon("final-codon", "FINAL CODON RAN");

describe("Claude Code door: context exhaustion (live)", () => {
  let door: PinnedClaudeCode;
  let run: DoorRun | undefined;

  beforeAll(async () => {
    door = await installPinnedClaudeCode();
  }, 300_000);

  afterEach(async () => {
    await stopQuietly(run);
    run = undefined;
  }, 60_000);

  afterAll(() => door?.remove());

  function iterations(): Array<{ codonId: string; status: string }> {
    return (run?.server.getState().runs[0]?.codons ?? [])
      .filter((c) => String(c.codonId).startsWith("ingest#"))
      .map((c) => ({ codonId: String(c.codonId), status: c.status }));
  }

  test("compaction OFF: the real overflow terminates a contextExceeded loop", async () => {
    run = await launchDoorHank(door, {
      name: "exhaustion-off",
      files: {
        "ingest.md": `Below is a corpus. Do not use any tools.\n\n${filler(25_000)}\nReply with ONLY the word INGESTED.\n`,
      },
      codons: [
        setupCodon,
        {
          type: "loop",
          id: "exhaust-loop",
          name: "Exhaust Loop",
          terminateOn: { type: "contextExceeded" },
          budget: { maxTimeSeconds: 600 },
          codons: [
            {
              id: "ingest",
              name: "Ingest",
              harness: "claude-code",
              model: HAIKU,
              continuationMode: "continue-previous",
              promptFile: "./ingest.md",
            },
          ],
        },
        finalCodon,
      ],
    });
    await run.server.waitForEvent("server.ready", 60_000);
    await run.server.waitForRunToComplete(RUN_WAIT_MS);

    // The exit carried the exhaustion flag...
    expect(run.server.serverLogFile()).toContain(
      "[HANKWEAVE-SERVER] Context exceeded error detected",
    );
    // ...from Claude Code's own overflow result, in the codon log.
    const ingest = readCodonLog(run.executionDir, "ingest#0");
    const result = ingest.filter((r) => r.type === "result").at(-1);
    expect(result?.is_error).toBe(true);
    expect(String(result?.result)).toMatch(/prompt is too long/i);
    // The refused request used no tokens: the codon that sent it is billed
    // nothing (the resumed session's earlier turn is the setup codon's).
    const overflowCodon = run.server
      .getState()
      .runs[0]?.codons.find((c) => c.codonId === "ingest#0");
    expect(
      overflowCodon && "finalCost" in overflowCodon ? overflowCodon.finalCost : -1,
    ).toBeCloseTo(0, 6);

    // One iteration, completed (not failed): the loop ended on the signal.
    expect(iterations()).toEqual([{ codonId: "ingest#0", status: "completed" }]);
    // Compaction is off by default: the boundary was an error, not a compaction.
    expect(countCompactBoundaries(run.executionDir)).toBe(0);
    // The post-loop codon ran.
    expect(assistantText(readCodonLog(run.executionDir, "final-codon"))).toContain(
      "FINAL CODON RAN",
    );
  }, 420_000);

  test("autoCompact ON: Claude Code compacts and an iterationLimit loop runs through it", async () => {
    run = await launchDoorHank(door, {
      name: "exhaustion-on",
      files: {
        "ingest.md": `Part of a long document follows. Do not use any tools.\n\n${filler(1_400)}\nReply with ONLY the word OK.\n`,
      },
      codons: [
        setupCodon,
        {
          type: "loop",
          id: "compact-loop",
          name: "Compact Loop",
          terminateOn: { type: "iterationLimit", limit: 3 },
          budget: { maxTimeSeconds: 600 },
          codons: [
            {
              id: "ingest",
              name: "Ingest",
              harness: "claude-code",
              model: HAIKU,
              continuationMode: "continue-previous",
              promptFile: "./ingest.md",
              autoCompact: true,
              env: {
                CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "8",
                CLAUDE_CODE_AUTO_COMPACT_WINDOW: "40000",
              },
            },
          ],
        },
        finalCodon,
      ],
    });
    await run.server.waitForEvent("server.ready", 60_000);
    await run.server.waitForRunToComplete(RUN_WAIT_MS);

    // Real compaction happened, automatically...
    const boundaries = [0, 1, 2].flatMap((i) =>
      readCodonLog(run?.executionDir ?? "", `ingest#${i}`).filter(
        (r) => r.type === "system" && r.subtype === "compact_boundary",
      ),
    );
    expect(boundaries.length).toBeGreaterThan(0);
    expect(boundaries.every((r) => JSON.stringify(r).includes('"trigger":"auto"'))).toBe(true);
    expect(run.server.serverLogFile()).toContain(
      "[HANKWEAVE-SERVER] Context exceeded error detected",
    );
    // ...and the iterationLimit loop ran its full count through it.
    expect(iterations()).toEqual([
      { codonId: "ingest#0", status: "completed" },
      { codonId: "ingest#1", status: "completed" },
      { codonId: "ingest#2", status: "completed" },
    ]);
    expect(assistantText(readCodonLog(run.executionDir, "final-codon"))).toContain(
      "FINAL CODON RAN",
    );
  }, 420_000);
});
