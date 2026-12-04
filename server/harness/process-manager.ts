import fs from "node:fs";
import path from "node:path";
import type { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { TypedEventEmitter } from "../typed-event-emitter.js";
import { type LogMessage, logMessageSchema } from "../types/codon-log-schema.js";
import type { Codon, FailureReason } from "../types/types.js";
import { type Logger, toError } from "../utils.js";
import { classifyApiErrorText } from "./failure-classification.js";

/** One recording attempt; an extension opens a new stream in append mode. */
interface Recording {
  stream: Writable;
  pending: Promise<void>;
  closed: Promise<void>;
  completion?: Promise<void>;
  failure?: Error;
  accepting: boolean;
  complete: boolean;
  aborted: boolean;
}

/**
 * How one spawn/extension ended, derived from the records the harness wrote
 * to the codon log for that attempt. The log stays the data contract: nothing
 * here is stored separately from it.
 */
export interface AttemptOutcome {
  exitCode: number;
  /** Exhaustion observed in this spawn's recorded messages (sticky across extensions). */
  contextExceeded: boolean;
  /**
   * The harness's verdict on the attempt's recorded error result, if it
   * recorded one: classified from the result's text, or a generic retriable
   * api-error when the result carried none. Absent on a successful result and
   * on an attempt that ended without any result (the runtime's backstop owns
   * that case). Reported independently of `contextExceeded`: whether an
   * exhausted attempt counts as completion is the runtime's decision.
   */
  failure?: FailureReason;
}

/** Events a process manager emits; the runner subscribes through ProcessManager.on. */
export interface ProcessEvents {
  /**
   * A validated codon-log record, delivered exactly once in recording order.
   * Delivery uses the schema's parsed value (including defaults); malformed
   * or schema-invalid records may be recorded but are not delivered.
   */
  message: [msg: LogMessage];
  /**
   * The only way an attempt ends, including every provider failure (recorded
   * as an error result first). Follows all of the attempt's messages and
   * pending log writes.
   */
  exit: [outcome: AttemptOutcome];
  /**
   * The harness itself could not do its job (a failed log write, a missing
   * replay source). Never a provider failure, never classified: always fatal.
   * Preceding messages are delivered before it fires.
   */
  error: [error: Error];
  [key: string]: unknown[]; // Index signature to satisfy constraint
}

/** Final prompt text prepared by the runner; the harness never reads prompt files. */
export interface SpawnOptions {
  prompt: string;
  systemPrompt: string | null;
  /** Append to the codon log and resume the supplied session directly. */
  isExtension?: boolean;
}

/**
 * The seam between CodonRunner and whatever executes a codon's session.
 *
 * This is exactly the surface CodonRunner uses — nothing in the runner may
 * name a concrete manager class except its factory (createProcessManager).
 * The codon-log schema (types/codon-log-schema.ts) defines both the recorded
 * JSONL at logPath and the message events the runner consumes. Implemented
 * by PiSdkManager (live) and ReplayProcessManager (recorded log); any future
 * harness implements this and nothing else. Pinned by
 * tests/integration/process-manager-contract.test.ts, which drives every
 * implementation through the same lifecycle.
 *
 * Lifecycle contract for the direct-delivery refactor:
 * - Subscribe before spawn(); messages may arrive before its promise resolves.
 * - Exit (including an error result) follows all validated messages and
 *   completed writes for that spawn. No further messages from that spawn may
 *   follow it; a later extension may append and deliver new records.
 * - A provider or SDK failure is recorded as an error result and ends with
 *   exit, carrying the harness's classification; `error` is reserved for the
 *   harness's own failures and is fatal.
 * - Completed writes mean readable file contents, not an fsync durability
 *   guarantee. Asynchronous work queued by listeners remains the caller's
 *   responsibility (for example, state transitions and file tracking).
 * - dispose() is terminal and idempotent. In-flight work and subsequent
 *   lifecycle/query calls must not deliver more messages after it resolves.
 *   Recording failures are logged rather than rejected so callers can finish cleanup.
 * - forceKill() is best effort: it stops execution without waiting indefinitely
 *   for recording. It may omit buffered records and need not emit exit.
 */
export interface ProcessManager {
  /**
   * Start (or resume, when `sessionToResume` is set and the codon continues
   * a previous session) the session for `codon`, writing the codon log to
   * the path the manager was constructed with and delivering validated
   * `message` events. `isExtension` re-enters an existing session in
   * append mode. Resolves to the log path.
   */
  spawn(codon: Codon, sessionToResume: string | null, options: SpawnOptions): Promise<string>;
  /**
   * Stop gracefully and finalize the attempt through exit. If recording cannot
   * be finalized, surface a fatal error instead. Concurrent forceKill/dispose
   * may suppress the terminal notification.
   */
  kill(): Promise<void>;
  /** Best-effort stop; does not guarantee a complete log or an exit event. */
  forceKill(): Promise<void>;
  isRunning(): boolean;
  /** Release recording/delivery resources; idempotent, logging recording failures without rejecting. */
  dispose(): Promise<void>;
  on<K extends keyof ProcessEvents>(event: K, listener: (...args: ProcessEvents[K]) => void): this;
  removeAllListeners(event?: keyof ProcessEvents): this;
}

/** The attempt's recorded result, as evidence for the exit verdict. */
type RecordedResult = { kind: "success" } | { kind: "error"; text: string };

/**
 * Base class for process managers: shared recording, delivery, context-exceeded
 * detection, and the failure verdict on exit. New subclasses use
 * openLog(), recordMessage() or recordReplayLine(), then await finishLog() before
 * exit/error notification.
 */
export abstract class BaseProcessManager extends TypedEventEmitter<ProcessEvents> {
  private recording?: Recording;
  private recordingDisposed = false;
  /** Sticky across append-mode extensions; a fresh log starts a new observation. */
  private contextExceeded = false;
  /** Per attempt: an extension's outcome must not inherit the previous attempt's result. */
  private recordedResult: RecordedResult | undefined;

  constructor(
    protected logger: Logger,
    protected readonly logPath: string,
  ) {
    super();
  }

  /** Open a fresh log, or append after a previous attempt has finished. */
  protected openLog(append = false): void {
    if (this.recordingDisposed) throw new Error("Recording has been disposed");
    if (this.recording && !this.recording.complete) {
      throw new Error("Previous recording has not finished");
    }
    const stream = this.createLogStream(append);
    if (!append) this.contextExceeded = false;
    this.recordedResult = undefined;
    const recording: Recording = {
      stream,
      pending: Promise.resolve(),
      closed: finished(stream, { cleanup: true }),
      accepting: true,
      complete: false,
      aborted: false,
    };
    this.recording = recording;
    // Observe open/stream errors even when no record has been submitted yet.
    // Keep the original rejected promise so finishLog() still reports failure.
    void recording.closed.catch((error: Error) => {
      if (!recording.aborted) recording.failure ??= error;
    });
  }

  /** Overridable for testing slow and failed writes without changing the public seam. */
  protected createLogStream(append: boolean): Writable {
    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    return fs.createWriteStream(this.logPath, { flags: append ? "a" : "w" });
  }

  /** Snapshot a live record now; delivery follows its successful write callback. */
  protected recordMessage(message: Record<string, unknown>): Promise<void> {
    let line: string;
    try {
      line = JSON.stringify({ ...message, timestamp: new Date().toISOString() });
    } catch (error) {
      // Serialization failure must also fail the completion barrier, even if
      // the producer cannot await a write from its synchronous SDK callback.
      return this.queueRecord(async () => {
        throw error;
      });
    }
    return this.recordReplayLine(line);
  }

  /** Preserve a source line (without its LF), including timestamps and invalid records. */
  protected recordReplayLine(line: string): Promise<void> {
    let message: LogMessage | undefined;
    try {
      const parsed = logMessageSchema.safeParse(JSON.parse(line));
      if (parsed.success) message = parsed.data;
    } catch {
      // Malformed JSON is retained in the log but never delivered.
    }
    return this.queueRecord(async (recording) => {
      await new Promise<void>((resolve, reject) => {
        const { stream } = recording;
        const onClose = () => settle(new Error("Log stream closed before the record was written"));
        const settle = (error?: Error | null) => {
          stream.off("error", settle);
          stream.off("close", onClose);
          if (error) reject(error);
          else resolve();
        };
        // A destroyed stream can close without invoking a stalled write callback.
        // Remove listeners after each write rather than retaining one promise
        // continuation per record until the whole log closes.
        stream.once("error", settle);
        stream.once("close", onClose);
        stream.write(`${line}\n`, settle);
      });
      if (message && !recording.aborted) {
        this.deliverMessage(message);
      }
    });
  }

  private deliverMessage(message: LogMessage): void {
    // Observe before calling listeners, which may query these facts immediately.
    // Disposal suppresses delivery but still drains accepted writes into the log.
    this.contextExceeded ||= recordsExhaustion(message);
    if (message.type === "result") this.recordedResult = resultEvidence(message);
    if (!this.recordingDisposed) this.emit("message", message);
  }

  private queueRecord(write: (recording: Recording) => Promise<void>): Promise<void> {
    const recording = this.recording;
    if (!recording?.accepting || this.recordingDisposed) {
      return Promise.reject(new Error("Recording is not open"));
    }
    const operation = recording.pending.then(async () => {
      if (recording.failure) throw recording.failure;
      if (!recording.aborted) await write(recording);
    });
    // Always observe rejection, including fire-and-forget SDK event writes.
    // Each caller still gets a rejecting promise; finishLog reports the first
    // failure and later queued records cannot be written or delivered.
    recording.pending = operation.catch((error: unknown) => {
      if (!recording.aborted) {
        recording.failure ??= error instanceof Error ? error : new Error(String(error));
      }
      recording.stream.destroy();
    });
    return operation;
  }

  /**
   * Stop accepting records and wait for all accepted writes, delivery, and
   * stream closure. Idempotent for one attempt; successful completion allows
   * openLog(true) for an extension. Call before emitting exit or an SDK error.
   */
  protected finishLog(): Promise<void> {
    const recording = this.recording;
    if (!recording) return Promise.resolve();
    recording.accepting = false;
    recording.completion ??= this.finishRecording(recording);
    return recording.completion;
  }

  private async finishRecording(recording: Recording): Promise<void> {
    await recording.pending;
    if (recording.failure || recording.aborted) recording.stream.destroy();
    else recording.stream.end();
    try {
      await recording.closed;
    } catch (error) {
      if (!recording.aborted) throw recording.failure ?? error;
    }
    if (recording.failure) throw recording.failure;
    recording.complete = !recording.aborted;
  }

  /** Best-effort terminal stop: discard queued delivery without waiting for writes. */
  protected abortLog(): void {
    this.recordingDisposed = true;
    if (!this.recording) return;
    this.recording.accepting = false;
    this.recording.aborted = true;
    this.recording.stream.destroy();
  }

  /** Stop delivery immediately, then drain accepted writes and release recording resources. */
  async dispose(): Promise<void> {
    this.recordingDisposed = true;
    try {
      await this.finishLog();
    } catch (error) {
      // Recording failures still reject normal attempt completion. Disposal is
      // terminal cleanup and must not prevent callers from releasing resources.
      this.logger.log(
        `Error finalizing codon log during disposal (${this.logPath}): ${toError(error).message}`,
        "error",
      );
    }
  }

  /**
   * Read the exhaustion flag accumulated from successfully recorded, validated
   * messages: stamped overflow results and automatic compaction boundaries.
   * Appending an extension preserves the flag; opening a fresh log resets it.
   * Not part of the seam: the verdict rides on `exit`.
   */
  protected detectContextExceeded(): boolean {
    return this.contextExceeded;
  }

  /**
   * Emit "exit" with the attempt's outcome derived from what was recorded:
   * context exhaustion and, when the attempt recorded an error result, the
   * classified failure. Every exit path goes through here so the verdict
   * cannot depend on which path ended the attempt.
   */
  protected emitExit(exitCode: number): void {
    const result = this.recordedResult;
    const failure =
      result?.kind === "error"
        ? result.text
          ? classifyApiErrorText(result.text)
          : {
              type: "api-error" as const,
              retriable: true,
              message: `Agent session ended with an error result carrying no message (exit code ${exitCode})`,
            }
        : undefined;
    this.emit("exit", {
      exitCode,
      contextExceeded: this.detectContextExceeded(),
      ...(failure ? { failure } : {}),
    });
  }
}

/**
 * Did this record say the context window ran out? Exhaustion is whatever the
 * harness wrote, never derived from provider prose: a result stamped
 * `context_overflow` (pi's own overflow verdict on the final assistant message,
 * honored regardless of is_error), or an automatic `compact_boundary` (pi
 * compacted because the window filled; a manual /compact is a user action).
 * Logs recorded before the stamp existed carry no overflow signal.
 */
function recordsExhaustion(message: LogMessage): boolean {
  if (message.type === "result") return message.context_overflow === true;
  return (
    message.type === "system" &&
    message.subtype === "compact_boundary" &&
    message.compact_metadata?.trigger !== "manual"
  );
}

/**
 * Error results are `subtype: "error"` or the disguised `subtype: "success"`
 * with `is_error` set. The text is the result body; some passthrough shapes
 * carry the real text in an `error` field beside an empty `result`, and a
 * permanent billing/auth error there must not fall to the retriable default.
 */
function resultEvidence(message: Extract<LogMessage, { type: "result" }>): RecordedResult {
  const isError =
    message.subtype === "error" || (message.subtype === "success" && message.is_error);
  if (!isError) return { kind: "success" };
  const passthroughError = (message as { error?: unknown }).error;
  const text =
    String(message.result || "") || (typeof passthroughError === "string" ? passthroughError : "");
  return { kind: "error", text };
}
