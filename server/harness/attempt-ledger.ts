/**
 * What a codon attempt on a pi session has said, kept the same way for every
 * runtime that speaks pi's AgentSession events: the embedded pi
 * (pi/sdk-manager.ts) and omp over RPC (omp/rpc-manager.ts), which is a pi.
 * The managers own their runtime (a session object, a child process); this
 * owns the rules they share: the codon-log records an event translates to,
 * the busy/idle activity the idle watchdog reads, the last reply's verdict,
 * cumulative usage and turns, and the terminal result. Pure apart from
 * pi-ai's overflow detector, so a build without pi (scripts/build-bundle.ts)
 * keeps it.
 */
import type { AssistantMessage as PiAiAssistantMessage } from "@earendil-works/pi-ai";
// pi's overflow detector alone, a module of its own: a build without pi carries only it.
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { IdleTimeoutError } from "../utils.js";
import { PI_BUSY_TIMEOUT_MS } from "./pi/timing.js";
import {
  ensurePublicToolId,
  makeAssistantMessage,
  makeCompactBoundary,
  makeResult,
  makeUserMessageWithToolResults,
  type PiAssistantMessage,
  type PiToolResultMessage,
  type PiUsage,
  serializeToolResultContent,
} from "./pi/translation.js";

/** One AgentSession event, as pi's SDK delivers it or omp's RPC stream writes it. */
export interface PiSessionEvent {
  type: string;
  [key: string]: unknown;
}

/** A codon-log record, as BaseProcessManager.recordMessage takes it. */
type LogRecord = Record<string, unknown>;

/** How the turn ended in the runtime's own words, when it says (omp's prompt_result). */
export interface TurnVerdict {
  status: string;
  error?: string;
}

/** The idle watchdog of one prompt: `expired` rejects with IdleTimeoutError. */
export interface IdleWatchdog {
  expired: Promise<never>;
  stop(): void;
}

/** Events that mean a step is in flight (the turn, a tool, a retry, a compaction). */
function isBusyEvent(type: string): boolean {
  return (
    type === "turn_start" ||
    type.startsWith("message_") ||
    type.startsWith("tool_execution_") ||
    type.startsWith("auto_retry_") ||
    type.includes("compaction_")
  );
}

export class AttemptLedger {
  /**
   * native tool-call id → schema-valid public id, shared by every translated
   * record so a tool_use and its tool_result agree.
   */
  private readonly toolIdMap = new Map<string, string>();
  /**
   * Cumulative across the attempts on one manager: exhaustion extensions
   * respawn on the same instance, and CodonFinalCostSet OVERWRITES the
   * codon's currentCost with the terminal result's absolute value. Usage is
   * emitted on that result because CostTracker.handleResultUsage() discards
   * a usage-less result, including its total_cost_usd.
   */
  private costUsd = 0;
  private readonly usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private turns = 0;
  private startedAt = 0;
  private lastActivity = 0;
  /**
   * Whether the runtime last reported a busy step or a settled state: the
   * watchdog allows max(idle limit, PI_BUSY_TIMEOUT_MS) of silence while busy.
   */
  private activity: "idle" | "busy" = "idle";
  /**
   * The last assistant reply's outcome. Pi surfaces LLM failures in-band:
   * when its retries exhaust (or the session is aborted) the prompt resolves,
   * and the failure shows only as this stopReason/errorMessage.
   */
  private stopReason: string | undefined;
  private errorMessage: string | undefined;
  /**
   * pi's context-overflow verdict for the last reply: the provider's rejection
   * wording, stamped on the result so the runtime keeps no wording list of its
   * own. Deliberately NOT pi's usage-vs-window ("silent overflow") rule: the
   * catalog window may not be what the provider enforces.
   */
  private overflow = false;

  /** A new attempt (a spawn or an extension): the verdict resets, usage and turns don't. */
  begin(): void {
    this.stopReason = undefined;
    this.errorMessage = undefined;
    this.overflow = false;
    this.activity = "idle";
    this.startedAt = Date.now();
    this.lastActivity = this.startedAt;
  }

  /**
   * One session event: it counts as activity for the watchdog, updates the
   * verdict, usage and turns, and returns the codon-log records it translates
   * to (none for most events).
   */
  observe(event: PiSessionEvent, context: { model: string; sessionId?: string }): LogRecord[] {
    this.lastActivity = Date.now();
    if (event.type === "turn_end" || event.type === "agent_end") this.activity = "idle";
    else if (isBusyEvent(event.type)) this.activity = "busy";
    switch (event.type) {
      case "message_end":
        return this.onMessageEnd(event, context.model);
      case "turn_end":
        return this.onTurnEnd(event);
      case "compaction_end":
      case "auto_compaction_end":
        return [compactBoundary(event, context.sessionId)];
      default:
        return [];
    }
  }

  private onMessageEnd(event: PiSessionEvent, model: string): LogRecord[] {
    const message = event.message as PiAssistantMessage | undefined;
    if (message?.role !== "assistant") return [];
    this.stopReason = message.stopReason;
    this.errorMessage = message.errorMessage;
    this.overflow = isContextOverflow(message as unknown as PiAiAssistantMessage);
    if (message.usage) this.addUsage(message.usage);
    return [makeAssistantMessage(message, model, this.toolIdMap)];
  }

  private addUsage(usage: PiUsage): void {
    if (usage.cost?.total) this.costUsd += usage.cost.total;
    this.usage.input += usage.input ?? 0;
    this.usage.output += usage.output ?? 0;
    this.usage.cacheRead += usage.cacheRead ?? 0;
    this.usage.cacheWrite += usage.cacheWrite ?? 0;
  }

  private onTurnEnd(event: PiSessionEvent): LogRecord[] {
    this.turns += 1;
    const toolResults = (event.toolResults ?? []) as PiToolResultMessage[];
    if (toolResults.length === 0) return [];
    return [
      makeUserMessageWithToolResults(
        toolResults.map((result) => {
          const text = serializeToolResultContent(result.content);
          return {
            toolUseId: ensurePublicToolId(result.toolCallId, this.toolIdMap),
            content:
              text.length > 0 ? text : `(${result.toolName} ${result.isError ? "failed" : "ok"})`,
            isError: result.isError,
          };
        }),
      ),
    ];
  }

  /**
   * Why the turn failed, or undefined when it didn't: the last reply's stop
   * reason, else the runtime's own verdict. An abort during kill() is
   * intentional teardown, not a failure (`killed`: exit 0).
   */
  failure(killed: boolean, verdict?: TurnVerdict): string | undefined {
    const failed =
      this.stopReason === "error" ||
      (this.stopReason === "aborted" && !killed) ||
      verdict?.status === "error";
    if (!failed) return undefined;
    return (
      this.errorMessage ||
      verdict?.error ||
      `Agent session ended with stopReason '${this.stopReason}'`
    );
  }

  /** The attempt's terminal result record; the overflow verdict only where the turn ran to its end. */
  result(
    sessionId: string | undefined,
    errorText: string | undefined,
    options: { isError: boolean; turnEnded?: boolean },
  ): LogRecord {
    const elapsed = Date.now() - this.startedAt;
    return makeResult({
      isError: options.isError,
      sessionId: sessionId ?? "unknown",
      numTurns: this.turns,
      durationMs: elapsed,
      durationApiMs: elapsed,
      totalCostUsd: this.costUsd,
      result: options.isError ? errorText || "Agent session ended with error" : "",
      usage: this.usage,
      contextOverflow: options.turnEnded ? this.overflow : undefined,
    });
  }

  /**
   * Watch a prompt for silence: past the idle limit (or, while a step is in
   * flight, max(limit, PI_BUSY_TIMEOUT_MS)) `expired` rejects. No limit (0 or
   * unset) never expires. The interval is deliberately not unref'd: during
   * pure silence it is the only live timer, and Bun's Windows event loop
   * never wakes to fire an unref'd one; callers always stop() it. Silence
   * counts from here: setting the session up before the prompt isn't idleness.
   */
  watchdog(idleTimeoutSec: number | undefined): IdleWatchdog {
    this.lastActivity = Date.now();
    let timer: ReturnType<typeof setInterval> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      if (!idleTimeoutSec) return;
      const idleMs = idleTimeoutSec * 1000;
      timer = setInterval(() => {
        const limitMs = this.activity === "busy" ? Math.max(idleMs, PI_BUSY_TIMEOUT_MS) : idleMs;
        if (Date.now() - this.lastActivity > limitMs) reject(new IdleTimeoutError(limitMs));
      }, 1000);
    });
    return { expired, stop: () => clearInterval(timer) };
  }
}

/**
 * A compaction's compact_boundary marker: an auto boundary is the exhaustion
 * signal `terminateOn: {type: "contextExceeded"}` waits for. Its token
 * counts live on the event's CompactionResult; the marker is valid without
 * them.
 */
function compactBoundary(event: PiSessionEvent, sessionId: string | undefined): LogRecord {
  const result = event.result as
    | { tokensBefore?: unknown; estimatedTokensAfter?: unknown }
    | undefined;
  return makeCompactBoundary({
    sessionId: sessionId ?? "unknown",
    trigger: event.reason === "manual" ? "manual" : "auto",
    preTokens: typeof result?.tokensBefore === "number" ? result.tokensBefore : undefined,
    postTokens:
      typeof result?.estimatedTokensAfter === "number" ? result.estimatedTokensAfter : undefined,
  });
}
