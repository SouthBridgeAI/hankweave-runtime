import fs from "node:fs";
import type { Codon } from "../types/types.js";
import { type Logger, toError } from "../utils.js";
import { BaseProcessManager, type ProcessManager, type SpawnOptions } from "./process-manager.js";

/**
 * Maximum inter-message delay during replay (ms), capping gaps that came from
 * long tool executions in the original run.
 *
 * Replay paces itself off the recorded timestamps so a replayed run *feels*
 * like the original, which is useful when watching one. It is pure cost when
 * something is only reading the output: a single recorded codon log carries
 * 80–450 seconds of gaps even after this cap, and none of it affects what the
 * runtime produces. `HANKWEAVE_REPLAY_MAX_DELAY_MS` collapses the pacing for
 * callers that want replay's other promise — fast, deterministic reproduction —
 * without the wait. The test suite sets it; the default is unchanged.
 */
const MAX_REPLAY_DELAY_MS = (() => {
  const raw = Number.parseInt(process.env.HANKWEAVE_REPLAY_MAX_DELAY_MS ?? "", 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : 5000;
})();

/** Invalid or unknown records remain in the log but need no special scheduling. */
function replayMetadata(line: string | undefined): { isResult: boolean; timestamp: string | null } {
  try {
    const parsed = JSON.parse(line ?? "");
    return {
      isResult: parsed?.type === "result",
      timestamp: typeof parsed?.timestamp === "string" ? parsed.timestamp : null,
    };
  } catch {
    return { isResult: false, timestamp: null };
  }
}

/**
 * ReplayProcessManager replays a previously recorded JSONL log file
 * instead of making real LLM API calls.
 *
 * It implements the same ProcessManager contract as PiSdkManager, writing
 * source JSONL lines progressively through the base class's recording and
 * direct message delivery methods.
 *
 * For extensions (context exhaustion), tracks position across multiple spawn() calls,
 * writing lines from after the previous result message to the next result message.
 */
export class ReplayProcessManager extends BaseProcessManager implements ProcessManager {
  private running = false;
  private completion: Promise<void> | undefined;
  private stopped = false;
  private replayTimer: ReturnType<typeof setTimeout> | undefined;
  private sourceLines: string[] = [];
  private currentLineIndex = 0;

  constructor(
    private executionPath: string,
    logger: Logger,
    logPath: string,
    private sourceLogPath: string,
    private replaySpeed: number = 5,
  ) {
    super(logger, logPath);
  }

  /**
   * Spawn a replay session for the given codon.
   * Reads from the source JSONL log and writes lines progressively to the target log file.
   *
   * Matches the ProcessManager.spawn() signature.
   */
  async spawn(
    codon: Codon,
    _sessionToResume: string | null,
    options: SpawnOptions,
  ): Promise<string> {
    if (this.running) {
      throw new Error("Replay session already running");
    }
    if (this.stopped) throw new Error("Replay manager has been disposed");

    // Load before opening the target: a missing source must not leave a
    // running manager or a partially opened recording behind.
    if (this.sourceLines.length === 0) {
      if (!fs.existsSync(this.sourceLogPath)) {
        throw new Error(`Replay source log not found: ${this.sourceLogPath}`);
      }
      const content = fs.readFileSync(this.sourceLogPath, "utf-8");
      this.sourceLines = content.split("\n").filter((line) => line.trim().length > 0);

      this.logger.log(
        `[ReplayProcessManager] Loaded ${this.sourceLines.length} lines from ${this.sourceLogPath}`,
        "info",
      );
    }

    this.openLog(options.isExtension === true);
    this.running = true;
    this.completion = undefined;

    this.logger.log(
      `[ReplayProcessManager] Starting replay for codon ${codon.id} (line ${this.currentLineIndex}/${this.sourceLines.length}, speed=${this.replaySpeed}ms)`,
      "info",
    );

    // Start progressive writing
    this.advanceReplay();

    return this.logPath;
  }

  /**
   * Write lines one at a time with delays between them.
   * Uses timestamps from log entries for realistic timing when available,
   * falling back to fixed replaySpeed for old logs without timestamps.
   * Stops at result messages and emits exit.
   */
  private async writeNextLine(): Promise<void> {
    if (!this.running || this.stopped) return;

    if (this.currentLineIndex >= this.sourceLines.length) {
      // All lines written — no result message found, emit exit
      this.logger.log(
        `[ReplayProcessManager] All lines written without result message, emitting exit`,
        "info",
      );
      await this.finishReplay(0);
      return;
    }

    const line = this.sourceLines[this.currentLineIndex];
    this.currentLineIndex++;

    // Preserve the source bytes and await recording + delivery before advancing.
    await this.recordReplayLine(line);
    if (!this.running || this.stopped) return;

    const current = replayMetadata(line);
    if (current.isResult) {
      // Result message written — finish this replay session
      this.logger.log(
        `[ReplayProcessManager] Result message found at line ${this.currentLineIndex}`,
        "info",
      );
      await this.finishReplay(0);
    } else {
      // Calculate delay from current line's timestamp to the next line's timestamp
      const next = replayMetadata(this.sourceLines[this.currentLineIndex]);
      const delay = this.calculateDelay(current.timestamp, next.timestamp);
      this.replayTimer = setTimeout(() => this.advanceReplay(), delay);
    }
  }

  /** Observe every asynchronous write/finalization failure, including timer callbacks. */
  private advanceReplay(): void {
    this.replayTimer = undefined;
    void this.writeNextLine().catch((error) => this.finishReplay(1, toError(error)));
  }

  /**
   * Calculate the delay before writing the next line.
   * Uses timestamps for realistic timing when available,
   * falls back to fixed replaySpeed for old logs without timestamps.
   * Caps maximum delay to avoid long waits from tool executions.
   */
  private calculateDelay(currentTimestamp: string | null, nextTimestamp: string | null): number {
    if (!currentTimestamp || !nextTimestamp) {
      return this.replaySpeed;
    }

    const currTime = new Date(currentTimestamp).getTime();
    const nextTime = new Date(nextTimestamp).getTime();
    const delta = nextTime - currTime;

    // Guard against invalid dates or negative deltas
    if (Number.isNaN(delta) || delta < 0) {
      return this.replaySpeed;
    }

    return Math.min(delta, MAX_REPLAY_DELAY_MS);
  }

  /**
   * Stop scheduling and share one completion barrier between EOF, result, and kill.
   */
  private finishReplay(exitCode: number, error?: Error): Promise<void> {
    this.running = false;
    this.clearReplayTimer();
    this.completion ??= this.completeReplay(exitCode, error);
    return this.completion;
  }

  private async completeReplay(exitCode: number, error?: Error): Promise<void> {
    let failure = error;
    try {
      await this.finishLog();
    } catch (recordingError) {
      failure = toError(recordingError);
    }
    if (this.stopped) return;
    if (failure) {
      this.emit("error", failure);
      return;
    }
    this.logger.log(`[ReplayProcessManager] Replay finished, exitCode=${exitCode}`, "info");
    this.emitExit(exitCode);
  }

  /**
   * Kill the replay session.
   */
  async kill(): Promise<void> {
    if (this.stopped || (!this.running && !this.completion)) return;

    this.logger.log(`[ReplayProcessManager] Kill requested, stopping replay`, "info");

    await this.finishReplay(0);
  }

  /**
   * Force-kill the replay session.
   */
  async forceKill(): Promise<void> {
    this.stopped = true;
    this.running = false;
    this.clearReplayTimer();
    this.abortLog();
  }

  override async dispose(): Promise<void> {
    this.stopped = true;
    this.running = false;
    this.clearReplayTimer();
    await super.dispose();
  }

  private clearReplayTimer(): void {
    if (this.replayTimer) {
      clearTimeout(this.replayTimer);
      this.replayTimer = undefined;
    }
  }

  /**
   * Check if replay is in progress.
   */
  isRunning(): boolean {
    return this.running;
  }
}
