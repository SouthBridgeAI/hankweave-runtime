/**
 * The failure reason CodonRunner reports for an attempt that ended with an
 * error result. The verdict is the harness's (server/harness/
 * failure-classification.ts, applied in BaseProcessManager.emitExit): the
 * recorded result is delivered through the real recording path and the
 * attempt ended through the real emitExit, so these pin classification end
 * to end rather than forwarding of an injected reason. Transient errors
 * (timeouts, rate limits, transport faults, unknown text) are retriable;
 * billing/auth/invalid-request errors are not.
 */

import { describe, expect, test } from "bun:test";
import { jsonl, sdkLog, useCodonRunnerSuite } from "../utils/codon-runner-test-harness.js";

describe("CodonRunner failure reason classification", () => {
  const suite = useCodonRunnerSuite("failure-reason");

  async function runAndGetFailureReason(logContent: string) {
    const h = await suite.makeRunner({ log: logContent });
    await h.deliverMessages();
    await h.emitProcessExit(0);
    return h.runner.getOutcome().failureReason;
  }

  test("classifies timeout error as { type: 'timeout', retriable: true }", async () => {
    const failureReason = await runAndGetFailureReason(
      jsonl(sdkLog.init(), sdkLog.errorResult("API Error: Request timed out.")),
    );
    expect(failureReason).toMatchObject({ type: "timeout", retriable: true });
  });

  test("classifies rate-limit error as { type: 'rate-limit', retriable: true }", async () => {
    const failureReason = await runAndGetFailureReason(
      jsonl(sdkLog.init(), sdkLog.errorResult("Rate limit exceeded (429)")),
    );
    expect(failureReason).toMatchObject({ type: "rate-limit", retriable: true });
  });

  test("classifies api error as { type: 'api-error', retriable: true }", async () => {
    const failureReason = await runAndGetFailureReason(
      jsonl(sdkLog.init(), sdkLog.errorResult("Internal API error 500")),
    );
    expect(failureReason).toMatchObject({ type: "api-error", retriable: true });
  });

  test("classifies unknown error as retriable api-error (transient by default)", async () => {
    const failureReason = await runAndGetFailureReason(
      jsonl(sdkLog.init(), sdkLog.errorResult("Something unexpected happened")),
    );
    expect(failureReason).toMatchObject({ type: "api-error", retriable: true });
  });

  test("classifies billing error as non-retriable", async () => {
    const failureReason = await runAndGetFailureReason(
      jsonl(sdkLog.init(), sdkLog.errorResult("Credit balance is too low")),
    );
    expect(failureReason).toMatchObject({ type: "api-error", retriable: false });
  });

  test("an empty error-subtype result (legacy SDK placeholder) is a generic retriable failure", async () => {
    // Replayed Claude SDK logs carry result:"" for subtype:"error". There is no
    // later thrown error to defer to any more (pi records every failure as a
    // result with text), so the harness says what it knows: an error result
    // with no message, retriable within maxAttempts.
    const failureReason = await runAndGetFailureReason(
      jsonl(sdkLog.init(), sdkLog.errorResult("")),
    );
    expect(failureReason).toMatchObject({ type: "api-error", retriable: true });
  });

  test("falls back to the passthrough `error` field when `result` is empty", async () => {
    // Some result shapes carry the real text in an `error` field alongside an
    // empty `result`. The fallback must classify it — here a permanent billing
    // error — instead of leaving the failure to the generic retriable backstop.
    const failureReason = await runAndGetFailureReason(
      jsonl(
        sdkLog.init(),
        sdkLog.errorResult("", {
          error: "API Error: Your credit balance is too low to access the API.",
        }),
      ),
    );
    expect(failureReason).toMatchObject({ type: "api-error", retriable: false });
  });

  test("classifies disguised error (subtype=success, is_error=true) as retriable failure", async () => {
    const failureReason = await runAndGetFailureReason(
      jsonl(
        sdkLog.init(),
        sdkLog.disguisedErrorResult(
          "API Error: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
        ),
      ),
    );
    expect(failureReason).toMatchObject({ type: "api-error", retriable: true });
  });

  test("does NOT extend on an empty error-subtype result followed by a clean exit", async () => {
    // An empty subtype:"error" result (the legacy SDK placeholder, result:"")
    // followed by a clean exit (code 0) must not re-prompt through the
    // internal extension loop: the codon must fail and let the runtime's
    // failure policy apply.
    let onExtensionCalled = false;
    const h = await suite.makeRunner({
      log: jsonl(sdkLog.init(), sdkLog.errorResult("")),
      codon: { exhaustWithPrompt: "Continue" }, // enable extensions
      runner: {
        extensionConfig: { maxExtensions: 2, exhaustWithPrompt: "Continue" },
        shouldInterrupt: () => false,
        onExtension: () => {
          onExtensionCalled = true;
        },
      },
    });

    // Guard: even if the (buggy) extension path fires, never spawn a real SDK.
    h.stubRunExtension();

    // Deliver init + the empty error result (sets resultMessageReceived and
    // currentSessionId), then end the attempt cleanly.
    await h.deliverMessages();
    await h.emitProcessExit(0);

    expect(onExtensionCalled).toBe(false);
    expect(h.events.exits.map((e) => e.code)).toEqual([0]);
  });

  test("codonFailure is emitted once, at exit, with the harness's reason", async () => {
    const h = await suite.makeRunner({
      log: jsonl(sdkLog.init(), sdkLog.errorResult("Credit balance is too low")),
    });
    await h.deliverMessages();
    expect(h.events.codonFailures).toEqual([]);
    await h.emitProcessExit(0);
    expect(h.events.codonFailures).toHaveLength(1);
    expect(h.events.codonFailures[0]?.reason).toMatchObject({
      type: "api-error",
      retriable: false,
    });
  });
});
