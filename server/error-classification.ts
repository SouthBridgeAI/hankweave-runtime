import type { FailureReason } from "./types/types.js";

/**
 * Pure decision core of the failure policy.
 *
 * - abort: retriable errors leave the server active for manual retry,
 *   permanent ones shut the run down.
 * - retry: retriable errors retry until maxAttempts is exhausted; permanent
 *   errors shut down immediately.
 * - ignore: always continue to the next codon.
 */
export function resolveFailureAction(params: {
  onFailure: "abort" | "retry" | "ignore";
  retriable: boolean;
  attempts: number;
  maxAttempts: number;
}): "shutdown" | "stay-active" | "retry" | "continue" {
  switch (params.onFailure) {
    case "abort":
      return params.retriable ? "stay-active" : "shutdown";
    case "retry":
      if (!params.retriable) return "shutdown";
      return params.attempts < params.maxAttempts ? "retry" : "shutdown";
    case "ignore":
      return "continue";
  }
}

/**
 * Upper bound on any single retry wait (computed backoff or provider
 * Retry-After): a long hint must not silently park an unattended run — better
 * to retry early and fail fast than to look hung.
 */
export const MAX_RETRY_DELAY_MS = 60_000;

/**
 * Compute how long to wait before a retry attempt.
 *
 * A provider-supplied Retry-After wins outright (it reflects the actual limit
 * window; backoff is a guess); otherwise exponential backoff
 * (`baseDelayMs * 2^attempts`). Both paths are clamped to maxDelayMs. No
 * random jitter: codons run sequentially within a run, so there is no
 * self-contended thundering herd, and a deterministic delay keeps retry
 * timing reproducible.
 *
 * @param attempts Retries already made (0 on the first retry).
 */
export function computeRetryDelayMs(params: {
  baseDelayMs: number;
  attempts: number;
  retryAfterMs?: number;
  maxDelayMs?: number;
}): number {
  const maxDelayMs = params.maxDelayMs ?? MAX_RETRY_DELAY_MS;
  const clamp = (ms: number): number => Math.max(0, Math.min(ms, maxDelayMs));

  if (params.retryAfterMs !== undefined && Number.isFinite(params.retryAfterMs)) {
    return clamp(params.retryAfterMs);
  }

  const base = Number.isFinite(params.baseDelayMs) ? Math.max(0, params.baseDelayMs) : 0;
  const attempts = Number.isFinite(params.attempts) ? Math.max(0, Math.floor(params.attempts)) : 0;
  // Cap the exponent before multiplying so a large attempts value cannot
  // overflow to Infinity on the way to the clamp.
  const factor = 2 ** Math.min(attempts, 30);
  return clamp(base * factor);
}

/**
 * Synthesize a failure reason for a codon that ended FAILED without any
 * classified reason of its own (the attempt ended with no result, so the
 * harness had no error text to classify). Retriability follows session
 * establishment: established → plausibly transient, RETRIABLE; never
 * established → local setup failure, NON-retriable (defaults to established
 * when unknown).
 *
 * Returns undefined when the failure is owned by another mechanism:
 * force-stop (retrying would fight the user's intent) and context-exceeded
 * (the loop/termination logic owns that outcome).
 */
export function synthesizeMissingFailureReason(params: {
  isForceStopping: boolean;
  isContextExceeded: boolean;
  exitCode: number;
  sessionEstablished?: boolean;
}): FailureReason | undefined {
  if (params.isForceStopping) return undefined;
  if (params.isContextExceeded) return undefined;

  const sessionEstablished = params.sessionEstablished ?? true;
  return {
    type: "api-error",
    retriable: sessionEstablished !== false,
    message:
      sessionEstablished === false
        ? `Codon process exited before establishing a session (exit code ${params.exitCode})`
        : `Codon process exited without a result message (exit code ${params.exitCode})`,
  };
}
