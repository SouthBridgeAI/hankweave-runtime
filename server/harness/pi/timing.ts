/**
 * The waits a codon session's watchdog and cancellation share, whichever
 * runtime runs it (the embedded pi, or omp, which is a pi): plain values, no
 * runtime, so a build without pi (scripts/build-bundle.ts) keeps them.
 */

/**
 * Default idle timeout for Pi sessions, in seconds — the single built-in
 * default for every provider (the config schema documents it).
 *
 * The removed pi shim binary applied its own internal 120s default. The
 * in-process manager must supply that fallback itself, or an unset
 * shimIdleTimeout disables the watchdog entirely and a silent provider or
 * hung tool blocks the workflow indefinitely.
 */
export const DEFAULT_PI_IDLE_TIMEOUT_SECONDS = 120;

/**
 * Minimum silence allowed while pi reports a busy step (turn or tool call in
 * flight) before the watchdog fires: max(idleTimeout, this). The removed pi
 * shim's withAdaptiveTimeout used the same 300s floor — a legitimate build or
 * test command can produce no events for far longer than the 120s idle
 * default, and aborting it mid-run corrupts the codon for no reason.
 */
export const PI_BUSY_TIMEOUT_MS = 300_000;

/** Whether `promise` settles (either way) within `timeoutMs`. */
export async function settlesWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
