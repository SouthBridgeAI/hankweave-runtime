/**
 * The two channels an attempt can end on, as CodonRunner sees them:
 *
 *  - `exit` carries the harness's verdict (AttemptOutcome). A provider failure
 *    the harness recorded as an error result arrives here, classified, and
 *    flows into getOutcome() for the runtime's failure policy. The runner
 *    never classifies text itself.
 *  - `error` means the harness could not do its job (a failed log write, a
 *    missing replay source). It carries no API status, cannot be retried, and
 *    stays fatal — the runner re-emits it and does not synthesize an exit.
 */

import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { jsonl, sdkLog, useCodonRunnerSuite } from "../utils/codon-runner-test-harness.js";

describe("CodonRunner: harness verdict on exit, harness failure on error", () => {
  const suite = useCodonRunnerSuite("harness-error");

  test("a provider failure recorded as an error result exits with the harness's classification", async () => {
    const h = await suite.makeRunner({
      log: jsonl(sdkLog.init(), sdkLog.errorResult("API Error: 500 Internal Server Error")),
    });
    await h.deliverMessages();
    await h.emitProcessExit(1);

    expect(h.events.errors).toEqual([]);
    expect(h.events.exits.map((e) => e.code)).toEqual([1]);
    expect(h.runner.getOutcome().failureReason).toMatchObject({
      type: "api-error",
      retriable: true,
    });
    // Live display follows the verdict, once, at exit.
    expect(h.events.codonFailures).toHaveLength(1);
    expect(h.events.codonFailures[0]?.reason.retriable).toBe(true);
  });

  test("a harness error is fatal: re-emitted as the runner's error, no exit, no classification", async () => {
    const h = await suite.makeRunner({ log: jsonl(sdkLog.init()) });
    await h.deliverMessages();

    const failure = new Error("log write failed: ENOSPC");
    await h.emitProcessError(failure);

    expect(h.events.errors).toEqual([failure]);
    expect(h.events.exits).toEqual([]);
    expect(h.events.codonFailures).toEqual([]);
    expect(h.runner.getOutcome().failureReason).toBeUndefined();
  });

  test("a harness error during budget cancellation stays fatal rather than completing the codon", async () => {
    // Budget cancellation ends the attempt through the harness's own exit (a
    // killed pi prompt still records its result). A recording failure racing
    // that cancellation is a different thing: converting it to exit(0) would
    // report a codon whose log is broken as a normal budget completion.
    const h = await suite.makeRunner({ log: jsonl(sdkLog.init()) });
    await h.deliverMessages();
    h.budget.isExceeded = () => true;

    const failure = new Error("log write failed during cancellation");
    await h.emitProcessError(failure);

    expect(h.events.errors).toEqual([failure]);
    expect(h.events.exits).toEqual([]);
  });

  test("cleanup releases all resources after a log write failure and remains idempotent", async () => {
    const h = await suite.makeRunner();
    // A directory at the log path makes the real recording stream fail without
    // relying on disk exhaustion or platform-specific device files.
    fs.rmSync(h.logPath);
    fs.mkdirSync(h.logPath);
    h.internals.processManager.openLog();
    await expect(h.internals.processManager.recordReplayLine(sdkLog.init())).rejects.toThrow();

    const dispose = spyOn(h.internals.processManager, "dispose");
    const closeTracker = spyOn(h.internals.fileTracker, "close");
    const sharedBudgetListener = () => {};
    h.budget.on("exceeded", sharedBudgetListener);
    expect(h.budget.listenerCount("exceeded")).toBe(2);
    expect(h.internals.processManager.eventNames().length).toBeGreaterThan(0);
    expect(h.internals.fileTracker.eventNames().length).toBeGreaterThan(0);
    expect(h.runner.eventNames().length).toBeGreaterThan(0);

    await h.runner.cleanup();

    expect(closeTracker).toHaveBeenCalledTimes(1);
    expect(h.internals.fileTracker.eventNames()).toEqual([]);
    expect(h.internals.processManager.eventNames()).toEqual([]);
    expect(h.budget.listeners("exceeded")).toEqual([sharedBudgetListener]);
    expect(h.runner.eventNames()).toEqual([]);

    await h.runner.cleanup();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(closeTracker).toHaveBeenCalledTimes(1);
  });
});
