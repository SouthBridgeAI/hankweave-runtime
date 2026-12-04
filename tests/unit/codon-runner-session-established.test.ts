/**
 * CodonRunner owns `sessionEstablished`: it is set by the first delivered
 * system record (init or compact_boundary), reported through getOutcome(),
 * kept across extensions, and reset by run(). The harness no longer tracks
 * it; the runtime reads it to decide whether an exit with no result is a
 * local setup failure (non-retriable) or an unexplained crash (retriable).
 */

import { describe, expect, spyOn, test } from "bun:test";
import { jsonl, sdkLog, useCodonRunnerSuite } from "../utils/codon-runner-test-harness.js";

describe("CodonRunner sessionEstablished", () => {
  const suite = useCodonRunnerSuite("session-established");

  test("reads false when no system record was delivered before exit", async () => {
    // The missing-credential shape: pi records the error result without ever
    // writing init. The runtime turns this into a non-retriable failure.
    const h = await suite.makeRunner({
      log: jsonl(sdkLog.errorResult("Missing API key for provider 'openai'")),
    });
    expect(h.runner.getOutcome().sessionEstablished).toBe(false);
    await h.deliverMessages();
    await h.emitProcessExit(1);
    expect(h.runner.getOutcome().sessionEstablished).toBe(false);
  });

  test("non-system records never establish the session", async () => {
    const h = await suite.makeRunner({
      log: jsonl(sdkLog.assistantText("hello"), sdkLog.successResult()),
    });
    await h.deliverMessages();
    await h.emitProcessExit(0);
    expect(h.runner.getOutcome()).toMatchObject({
      resultReceived: true,
      sessionEstablished: false,
    });
  });

  test("a compact_boundary establishes the session without an init", async () => {
    // A resumed session can compact before re-emitting init; both subtypes count.
    const h = await suite.makeRunner({
      log: jsonl(sdkLog.compactBoundary("manual"), sdkLog.successResult()),
    });
    await h.deliverMessages();
    await h.emitProcessExit(0);
    expect(h.runner.getOutcome().sessionEstablished).toBe(true);
    expect(h.events.exits).toEqual([{ code: 0, contextExceeded: false, extensionCount: 0 }]);
  });

  test("is current while the systemMessage listener runs and at exit, with or without a result", async () => {
    const h = await suite.makeRunner({ log: jsonl(sdkLog.init()) });
    const duringSystemMessage: boolean[] = [];
    const atExit: boolean[] = [];
    h.runner.on("systemMessage", () => {
      duringSystemMessage.push(h.runner.getOutcome().sessionEstablished);
    });
    h.runner.on("exit", () => atExit.push(h.runner.getOutcome().sessionEstablished));
    await h.deliverMessages();
    expect(duringSystemMessage).toEqual([true]);
    // Init with no result: the session started, so an unexplained exit is retriable.
    await h.emitProcessExit(1);
    expect(atExit).toEqual([true]);
    expect(h.runner.getOutcome()).toMatchObject({
      resultReceived: false,
      sessionEstablished: true,
    });
  });

  test("survives an extension whose attempt carries no init", async () => {
    const h = await suite.makeRunner({
      log: jsonl(sdkLog.init(), sdkLog.successResult()),
      codon: { exhaustWithPrompt: "Continue" },
      runner: {
        extensionConfig: { maxExtensions: 1, exhaustWithPrompt: "Continue" },
        shouldInterrupt: () => false,
        onExtension: () => {},
      },
    });
    h.stubRunExtension();
    await h.deliverMessages();
    await h.emitProcessExit(0);
    // The per-extension reset ran (the extension loop fired) but kept the flag.
    expect(h.runner.getExtensionCount()).toBe(1);
    expect(h.runner.getOutcome()).toMatchObject({
      resultReceived: false,
      sessionEstablished: true,
    });

    // The extension's records: a reply and a result, no system record.
    const pm = h.internals.processManager;
    pm.openLog(true);
    await pm.recordReplayLine(sdkLog.assistantText("more"));
    await pm.recordReplayLine(sdkLog.successResult());
    await pm.finishLog();
    await h.emitProcessExit(0);
    expect(h.events.exits).toEqual([{ code: 0, contextExceeded: false, extensionCount: 1 }]);
    expect(h.runner.getOutcome()).toMatchObject({ resultReceived: true, sessionEstablished: true });
  });

  test("run() resets the flag for a fresh attempt", async () => {
    const h = await suite.makeRunner({ log: jsonl(sdkLog.init(), sdkLog.successResult()) });
    await h.deliverMessages();
    await h.emitProcessExit(0);
    expect(h.runner.getOutcome().sessionEstablished).toBe(true);

    spyOn(h.internals.processManager, "spawn").mockResolvedValue(h.logPath);
    await h.runner.run();
    expect(h.runner.getOutcome().sessionEstablished).toBe(false);
  });
});
