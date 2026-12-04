/**
 * Upgrade policy for in-flight ≤0.13 executions (intermediates/71):
 *
 * A pending `continueFromPrevious` codon whose predecessor session was written
 * by the removed Claude Agent SDK is refused at startup — early and explicitly —
 * instead of dying mid-run inside PiSdkManager.makeSessionManager. Executions
 * with no pending continuation, or whose continuations are from pi codons,
 * resume normally; a 0.12 plan whose only legacy trait is the
 * `harnessOverride: "pi"` marker resumes with no migration log line.
 */

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeLegacyProviderModelInfo } from "../../server/config-validation/model-validator.js";
import { ExecutionPlanner } from "../../server/execution-planner.js";
import { analyzeExecutionThread } from "../../server/execution-thread.js";
import {
  assertNoLegacySdkContinuations,
  findLegacySdkContinuations,
  LEGACY_SDK_SESSIONS_DIR,
} from "../../server/legacy-sdk-continuation.js";
import type { ModelInfo } from "../../server/llm/index.js";
import { modelInfoSchema } from "../../server/llm/internal/models-dev-schema.js";
import type { CodonId, HankweaveState, RunId, SessionId } from "../../server/types/state-types.js";
import type { Logger } from "../../server/utils.js";
import { createTestCodon } from "../utils/test-codon-factory.js";

const logs: string[] = [];
const logger = {
  log: (message: string) => {
    logs.push(message);
  },
  logSocketTraffic: () => {},
} as unknown as Logger;

/** Two-codon plan: `first` fresh, `second` continues from it. */
function buildPlan(model = "anthropic/claude-haiku-4-5") {
  return new ExecutionPlanner([
    createTestCodon({
      id: "first",
      name: "First",
      model,
      continuationMode: "fresh",
      promptText: "a",
    }),
    createTestCodon({
      id: "second",
      name: "Second",
      model,
      continuationMode: "continue-previous",
      promptText: "b",
    }),
  ]).buildInitialPlan();
}

/** A state where `first` completed in one run with the given session id. */
function stateWithCompletedFirst(
  sessionId: string,
  model = "anthropic/claude-haiku-4-5",
): HankweaveState {
  return {
    runs: [
      {
        runId: "run-1" as RunId,
        runFolder: "/exec/.hankweave/runs/run-1",
        gitBranch: "run-run-1",
        startingConditions: { type: "fresh" },
        codons: [
          {
            codonId: "first" as CodonId,
            startTime: "2026-09-30T00:00:00Z",
            status: "completed",
            endTime: "2026-09-30T00:01:00Z",
            claudeSessionId: sessionId as SessionId,
            claudeLogPath: "/exec/.hankweave/runs/run-1/first-codon.log",
            exitCode: 0,
            finalCost: 0.01,
            finalTokens: {
              inputTokens: 10,
              outputTokens: 20,
              cacheCreationTokens: 0,
              cacheReadTokens: 0,
            },
            resultMessageReceived: true,
            extensionCount: 0,
            completionCheckpoint: "checkpoint-1",
          },
        ],
        status: "completed",
        startTime: "2026-09-30T00:00:00Z",
        endTime: "2026-09-30T00:01:00Z",
        serverPid: 1,
      },
    ],
    currentRunId: null,
    executionPlan: buildPlan(model),
  };
}

function makeExecutionDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-sdk-continuation-"));
  fs.mkdirSync(path.join(dir, ".hankweave/logs/pi-sessions"), { recursive: true });
  return dir;
}

describe("legacy Claude Agent SDK continuations are refused on resume", () => {
  test("(b) a completed SDK codon + a pending continuation is refused with the upgrade message", async () => {
    const executionPath = makeExecutionDir();
    try {
      const state = stateWithCompletedFirst("sdk-session-1");
      // The SDK's own session store: the proof the predecessor ran on the
      // removed runtime (pi never writes here).
      const sessionsDir = path.join(executionPath, LEGACY_SDK_SESSIONS_DIR);
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.writeFileSync(path.join(sessionsDir, "sdk-session-1.jsonl"), '{"type":"summary"}\n');

      const thread = await analyzeExecutionThread(state, new Map(), undefined, logger);
      const found = findLegacySdkContinuations(thread, state, executionPath);
      expect(found).toHaveLength(1);
      expect(found[0].codonId).toBe("second" as CodonId);
      expect(found[0].sessionId).toBe("sdk-session-1" as SessionId);

      expect(() => assertNoLegacySdkContinuations(thread, state, executionPath)).toThrow(
        `Execution ${path.basename(executionPath)} has a continuation from a codon that ran on ` +
          "the removed Claude Agent SDK; finish it with hankweave 0.13.x or start a new " +
          "execution (`--new`)",
      );
    } finally {
      fs.rmSync(executionPath, { recursive: true, force: true });
    }
  });

  test("a pending continuation from a pi codon resumes normally", async () => {
    const executionPath = makeExecutionDir();
    try {
      const state = stateWithCompletedFirst("pi-session-1");
      fs.writeFileSync(
        path.join(executionPath, ".hankweave/logs/pi-sessions/pi-session-1.jsonl"),
        "{}\n",
      );
      const thread = await analyzeExecutionThread(state, new Map(), undefined, logger);
      expect(findLegacySdkContinuations(thread, state, executionPath)).toEqual([]);
      expect(() => assertNoLegacySdkContinuations(thread, state, executionPath)).not.toThrow();
    } finally {
      fs.rmSync(executionPath, { recursive: true, force: true });
    }
  });

  test("an SDK session whose continuation already completed is not pending, so it resumes", async () => {
    const executionPath = makeExecutionDir();
    try {
      const state = stateWithCompletedFirst("sdk-session-2");
      const sessionsDir = path.join(executionPath, LEGACY_SDK_SESSIONS_DIR);
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.writeFileSync(path.join(sessionsDir, "sdk-session-2.jsonl"), "{}\n");
      // `second` ran too (on the SDK, in 0.12) — nothing is left to continue.
      const first = state.runs[0].codons[0];
      if (first.status !== "completed") throw new Error("fixture: first must be completed");
      state.runs[0].codons.push({
        ...first,
        codonId: "second" as CodonId,
        claudeSessionId: "sdk-session-2" as SessionId,
      });
      const thread = await analyzeExecutionThread(state, new Map(), undefined, logger);
      expect(findLegacySdkContinuations(thread, state, executionPath)).toEqual([]);
    } finally {
      fs.rmSync(executionPath, { recursive: true, force: true });
    }
  });

  test("no runs at all (fresh execution) is never refused", () => {
    const state: HankweaveState = { runs: [], currentRunId: null, executionPlan: buildPlan() };
    expect(findLegacySdkContinuations(null, state, "/nowhere")).toEqual([]);
  });
});

describe("(a) a 0.12 pi/… plan resumes under 0.14 without a migration", () => {
  test("the explicit pi runner choice survives serialization, schema parsing, and normalization", () => {
    // What a 0.12 execution persisted for `pi/anthropic/claude-haiku-4-5`:
    // the real identity plus the explicit runner choice.
    const persisted = {
      ...createTestCodon({
        id: "x",
        name: "x",
        model: "pi/anthropic/claude-haiku-4-5",
        continuationMode: "fresh",
        promptText: "p",
      }).model,
      harnessOverride: "pi",
    } as ModelInfo;
    const restored = modelInfoSchema.parse(JSON.parse(JSON.stringify(persisted)));
    const normalized = normalizeLegacyProviderModelInfo(restored);
    expect(normalized.providerId).toBe("anthropic");
    expect(normalized.modelId).toBe("claude-haiku-4-5");
    expect(normalized.harnessOverride).toBe("pi");
    expect(normalized).toBe(restored);
    expect(normalized).toEqual(persisted);
  });
});
