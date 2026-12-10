#!/usr/bin/env bun
/**
 * Live door suite: codon extension (exhaustWithPrompt) on Claude Code over ACP.
 *
 * Restores the Claude cell of codon-extension-e2e (develop) on the ACP door:
 * the pinned adapter, the real CLI, claude-haiku-4-5. `extending-codon` writes
 * a poem with a real tool call, then is extended twice (maxExtensions: 2):
 * each extension is a new adapter process that resumes the codon's session
 * (session/resume) with the exhaustWithPrompt, appending to the same codon
 * log. `final-codon` then runs on a fresh session.
 *
 * What only the door can break here: the resume of an extension (same
 * session, prior context), the appended log (one init per attempt, one result
 * per turn, no resume placeholder), and billing across resumed attempts —
 * Claude Code's `total_cost_usd` is cumulative for a session, so the codon's
 * cost must equal the session's last total, not the sum of the totals.
 * Sentinels are not the door's concern and are left to codon-extension-e2e.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type {
  CodonExtendedEvent,
  CodonStartedEvent,
  StateTransitionEvent,
} from "../../server/schemas/event-schemas.js";
import {
  type CodonLogRecord,
  type DoorRun,
  HAIKU,
  installPinnedClaudeCode,
  launchDoorHank,
  type PinnedClaudeCode,
  readCodonLog,
  stopQuietly,
} from "../utils/claude-code-door.js";

const MAX_EXTENSIONS = 2;
const EXHAUST_PROMPT =
  "Continue writing more poems. Write another short 4-line poem about a different topic and " +
  "save it to notes/poem_<N>.txt, where N is one more than the highest number already in notes/. " +
  "Reply with only the file name.";

describe("Claude Code door: codon extension (live)", () => {
  let door: PinnedClaudeCode;
  let run: DoorRun | undefined;
  let log: CodonLogRecord[] = [];

  beforeAll(async () => {
    door = await installPinnedClaudeCode();
    run = await launchDoorHank(door, {
      name: "extension",
      codons: [
        {
          id: "extending-codon",
          name: "Extending Codon",
          harness: "claude-code",
          model: HAIKU,
          continuationMode: "fresh",
          promptText:
            "Write a short 4-line poem about nature and save it to notes/poem_1.txt. Reply with only the file name.",
          checkpointedFiles: ["notes/**/*"],
          exhaustWithPrompt: EXHAUST_PROMPT,
          maxExtensions: MAX_EXTENSIONS,
        },
        {
          id: "final-codon",
          name: "Final Codon",
          harness: "claude-code",
          model: HAIKU,
          continuationMode: "fresh",
          promptText: "Do not use any tools. Reply with exactly: FINAL CODON RAN",
        },
      ],
    });
    await run.server.waitForEvent("server.ready", 60_000);
    await run.server.waitForRunToComplete(480_000);
    await run.server.waitForState(
      (s) => s.runs[0]?.codons.every((c) => c.status === "completed") === true,
      15_000,
    );
    log = readCodonLog(run.executionDir, "extending-codon");
  }, 600_000);

  afterAll(async () => {
    await stopQuietly(run);
    door?.remove();
  }, 60_000);

  test("exhaustWithPrompt extends the codon maxExtensions times, each on the resumed session", () => {
    if (!run) throw new Error("no run");
    const events = run.server.getEvents();
    const extended = events.filter(
      (e): e is CodonExtendedEvent =>
        e.type === "codon.extended" && e.data.codonId === "extending-codon",
    );
    expect([...new Set(extended.map((e) => e.data.extensionNumber))].sort()).toEqual([1, 2]);
    for (const event of extended) expect(event.data.exhaustWithPrompt).toBe(EXHAUST_PROMPT);

    const state = run.server.getState();
    const codon = state.runs[0]?.codons.find((c) => c.codonId === "extending-codon");
    expect(codon?.status).toBe("completed");
    expect(codon && "extensionCount" in codon ? codon.extensionCount : -1).toBe(MAX_EXTENSIONS);

    // One attempt per turn, all on one session: an init and a result each.
    const inits = log.filter((r) => r.type === "system" && r.subtype === "init");
    const results = log.filter((r) => r.type === "result");
    expect(inits).toHaveLength(1 + MAX_EXTENSIONS);
    expect(new Set(inits.map((r) => r.session_id)).size).toBe(1);
    expect(results).toHaveLength(1 + MAX_EXTENSIONS);
    expect(results.every((r) => r.is_error === false && r.num_turns !== 0)).toBe(true);

    // Every turn wrote its poem with a real tool call.
    const notes = path.join(run.executionDir, "agentRoot", "notes");
    const poems = fs.readdirSync(notes).filter((f) => /^poem_\d+\.txt$/.test(f));
    expect(poems.length).toBe(1 + MAX_EXTENSIONS);

    // The final codon ran on a fresh session of its own.
    const finalStarted = events.find(
      (e): e is CodonStartedEvent => e.type === "codon.started" && e.data.codonId === "final-codon",
    );
    expect(finalStarted?.data.previousSessionId).toBeUndefined();
    const finalInit = readCodonLog(run.executionDir, "final-codon").find(
      (r) => r.type === "system" && r.subtype === "init",
    );
    expect(finalInit?.session_id).toBeDefined();
    expect(finalInit?.session_id).not.toBe(inits[0]?.session_id);
  });

  test("resumed attempts neither re-process nor double-bill earlier turns", () => {
    if (!run) throw new Error("no run");
    // Each API message's usage is recorded once, and each one is one cost update.
    const withUsage = log.filter((r) => r.type === "assistant" && r.message?.usage);
    expect(new Set(withUsage.map((r) => r.message?.id)).size).toBe(withUsage.length);
    const costTransitions = run.server
      .getEvents()
      .filter(
        (e): e is StateTransitionEvent =>
          e.type === "state.transition" &&
          e.data.transitionType === "CostsIncremented" &&
          e.data.codonId === "extending-codon",
      );
    expect(costTransitions.length).toBe(withUsage.length);

    // A codon's last logged result carries the codon's own cumulative cost,
    // extensions included (Claude Code's total_cost_usd counts the session;
    // the door subtracts what the session cost before the codon). So the
    // results never decrease and the codon is billed its last one — not
    // their sum, which would bill each earlier turn again per extension.
    const codon = run.server
      .getState()
      .runs[0]?.codons.find((c) => c.codonId === "extending-codon");
    const billed = codon && "finalCost" in codon ? Number(codon.finalCost) : Number.NaN;
    const totals = log.filter((r) => r.type === "result").map((r) => r.total_cost_usd ?? 0);
    expect(billed).toBeGreaterThan(0);
    for (let i = 1; i < totals.length; i++) {
      expect(totals[i]).toBeGreaterThanOrEqual(totals[i - 1] ?? 0);
    }
    expect(billed).toBeCloseTo(totals.at(-1) ?? 0, 6);
  });
});
