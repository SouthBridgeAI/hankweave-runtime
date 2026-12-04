/**
 * Timeout results reach the runner as the harness's verdict: an error result
 * whose text names a timeout classifies as { type:"timeout", retriable:true }
 * on exit, with the provider's own text preserved in reason.message (the Pi
 * agent's idle watchdog is the live producer). No typed Error rides along —
 * the Claude CLI's synthetic timeout shapes are retired with that harness.
 *
 * Also covers the getOutcome() surface: the single per-attempt outcome struct
 * the runtime reads once in handleCodonComplete.
 */

import { describe, expect, test } from "bun:test";
import { jsonl, sdkLog, useCodonRunnerSuite } from "../utils/codon-runner-test-harness.js";

describe("CodonRunner timeout classification", () => {
  const suite = useCodonRunnerSuite("timeout");

  async function makeRunnerWithLog(logContent: string) {
    const h = await suite.makeRunner({ log: logContent });
    await h.deliverMessages();
    return h;
  }

  test("Pi idle-timeout result → timeout classification with the provider's text, no kill", async () => {
    const piIdleText = "Idle timeout: no events received for 180000ms";
    const h = await makeRunnerWithLog(
      jsonl(sdkLog.init(), sdkLog.errorResult(piIdleText, { duration_ms: 180_000 })),
    );
    await h.emitProcessExit(1);

    expect(h.runner.getOutcome().failureReason).toMatchObject({
      type: "timeout",
      retriable: true,
      message: piIdleText,
    });
    expect(h.events.codonFailures).toHaveLength(1);
    expect(h.events.codonFailures[0]?.reason.message).toBe(piIdleText);
    // A result message means the session already ended — nothing to kill.
    expect(h.killCalls.length).toBe(0);

    const outcome = h.runner.getOutcome();
    expect(outcome.resultReceived).toBe(true);
    expect(outcome.success).toBe(false);
    expect(outcome.errorResultReceived).toBe(true);
    expect(outcome.sessionEstablished).toBe(true);
  });

  test("assistant messages are forwarded, never classified by the runner", async () => {
    const h = await makeRunnerWithLog(
      jsonl(sdkLog.init(), sdkLog.assistantText("API Error: Request timed out.")),
    );

    expect(h.events.assistantTexts).toContain("API Error: Request timed out.");
    expect(h.runner.getOutcome().failureReason).toBeUndefined();
    expect(h.events.codonFailures).toEqual([]);
    expect(h.killCalls.length).toBe(0);
  });

  test("getOutcome(): clean success run", async () => {
    const h = await makeRunnerWithLog(jsonl(sdkLog.init(), sdkLog.successResult()));
    await h.emitProcessExit(0);

    expect(h.runner.getOutcome()).toMatchObject({
      resultReceived: true,
      success: true,
      errorResultReceived: false,
      failureReason: undefined,
      sessionEstablished: true,
    });
  });
});
