/**
 * ACP → codon-log translation (codon-log-schema.ts), for the ACP client
 * (process-manager.ts). Two routes:
 *
 * - A raw-message door (Claude Code) sends every Agent SDK message as a
 *   `_claude/sdkMessage` notification, in the stream-json shape the codon log
 *   came from. `rawRecord` picks the ones the log keeps and records them
 *   nearly verbatim, with Claude's per-message usage.
 * - A plain door sends only ACP session updates. `AcpUpdateTranslator` turns
 *   them into the records pi/translation.ts writes for pi: assistant text,
 *   thinking and tool_use, user tool_result, compact_boundary, and the
 *   attempt's result with the turn's usage.
 */
import type { AssistantMessage as PiAiAssistantMessage } from "@earendil-works/pi-ai";
// pi's overflow detector alone, a module of its own: a build without pi carries only it.
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import {
  ensurePublicToolId,
  makeAssistantMessage,
  makeCompactBoundary,
  makeResult,
  makeSystemInit,
  makeUserMessageWithToolResults,
  normalizeToolName,
  type PiContentBlock,
} from "../pi/translation.js";

/** The notification a raw-message door sends each Agent SDK message in. */
export const RAW_MESSAGE_METHOD = "_claude/sdkMessage";

/** A codon-log record, as BaseProcessManager.recordMessage takes it. */
export type LogRecord = Record<string, unknown>;

/**
 * Whether an error's text says the context window ran out, in any provider's
 * wording pi knows (Anthropic's "Prompt is too long" among them).
 */
export function isOverflowText(text: string): boolean {
  // isContextOverflow reads only stopReason and errorMessage of an error reply.
  const reply = { stopReason: "error", errorMessage: text } as unknown as PiAiAssistantMessage;
  return text.length > 0 && isContextOverflow(reply);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A session's cumulative totals, as a Claude Code result reports them. */
export interface SessionTotals {
  cost: number;
  modelUsage: Record<string, Record<string, unknown>>;
}

/**
 * What a codon's raw messages have said so far, for the rules that need
 * memory across messages (see rawRecord). One per codon: a spawn starts
 * one, its exhaustion extensions keep it.
 */
export class RawSessionState {
  /** API message ids whose usage the log already carries. */
  readonly billed = new Set<string>();
  /**
   * The session's totals before this codon's first turn. Claude Code's
   * `result.total_cost_usd` and `modelUsage` count the whole session, so a
   * continue-previous codon's result would bill the earlier codons again.
   * The adapter (0.114.0) says nothing of the earlier total on resume, so the
   * process manager sets this from the session's last result as hankweave
   * saw it (`lastTotals`, kept per session in the door's home).
   */
  baseline: SessionTotals = { cost: 0, modelUsage: {} };
  /** The last result's totals as Claude Code reported them, before the baseline came off. */
  lastTotals: SessionTotals | undefined;
}

/**
 * A raw Agent SDK message as the codon log records it, or undefined when the
 * log doesn't keep it. Kept: `system` `init` and `compact_boundary`,
 * `assistant`, `user` and `result`. Dropped: every other system subtype
 * (status, thinking_tokens, session_state_changed, …) and stream events;
 * the user message that only echoes hankweave's own prompt (`isReplay`);
 * and a `result` with `num_turns: 0`, a placeholder for a turn already
 * recorded.
 *
 * Three changes are made: `context_overflow: true` on an error result whose
 * text says the window ran out ("Prompt is too long"), the exhaustion
 * signal BaseProcessManager honours; on an error result with no `result`
 * text (`error_during_execution`), its `errors` as the text; and a failed
 * tool's `tool_result` (Claude marks it `is_error: true` beside its
 * content) carries the failure in its content as `{ is_error, error }`, the
 * shape pi's results take and the runtime reads a tool error from.
 *
 * With `state` (the process manager keeps one per codon, extensions included):
 * - Claude Code sends one `assistant` message per content block, each with
 *   the API message's whole `usage`. A later block of the same message is
 *   recorded without it, so the runtime counts each message's tokens once
 *   and a mid-codon budget sees the real running cost.
 * - A result's `total_cost_usd` and `modelUsage` are the session's
 *   cumulative totals. They are kept as `lastTotals` and recorded minus the
 *   baseline: the codon's own cumulative cost, extensions included, which
 *   is what the runtime expects of a result (CodonFinalCostSet takes the
 *   last one as the codon's cost, as with pi's AttemptLedger).
 */
export function rawRecord(message: unknown, state?: RawSessionState): LogRecord | undefined {
  if (!isObject(message)) return undefined;
  switch (message.type) {
    case "system":
      return message.subtype === "init" || message.subtype === "compact_boundary"
        ? { ...message }
        : undefined;
    case "assistant":
      return state ? onceBilled(message, state.billed) : { ...message };
    case "user":
      return message.isReplay === true ? undefined : withToolErrors(message);
    case "result":
      if (message.num_turns === 0) return undefined;
      if (!state) return rawResult(message);
      state.lastTotals = sessionTotals(message);
      return codonShare(rawResult(message), state.baseline);
    default:
      return undefined;
  }
}

/**
 * A user message whose failed tool results carry the failure in their
 * content (`{ is_error: true, error: text }`), the codon log's error shape,
 * instead of only beside it as Claude marks it. Anything else is unchanged.
 */
function withToolErrors(message: Record<string, unknown>): LogRecord {
  const inner = message.message;
  if (!isObject(inner) || !Array.isArray(inner.content)) return { ...message };
  const content = inner.content.map((block: unknown) => {
    if (!isObject(block) || block.type !== "tool_result" || block.is_error !== true) return block;
    if (isObject(block.content)) return block;
    return { ...block, content: { is_error: true, error: resultText(block.content) } };
  });
  return { ...message, message: { ...inner, content } };
}

/** A tool result's text: the string itself, or its text items joined. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => (isObject(item) && typeof item.text === "string" ? item.text : ""))
    .join("\n");
}

/** An assistant block, without `usage` when an earlier block of its API message carried it. */
function onceBilled(message: Record<string, unknown>, billed: Set<string>): LogRecord {
  const inner = message.message;
  if (!isObject(inner) || typeof inner.id !== "string" || !("usage" in inner))
    return { ...message };
  if (!billed.has(inner.id)) {
    billed.add(inner.id);
    return { ...message };
  }
  const { usage: _counted, ...rest } = inner;
  return { ...message, message: rest };
}

/**
 * The cumulative session totals in a result (`total_cost_usd`, `modelUsage`),
 * or in anything of that shape, such as the per-session record the process
 * manager keeps.
 */
export function sessionTotals(message: unknown): SessionTotals {
  if (!isObject(message)) return { cost: 0, modelUsage: {} };
  const modelUsage: Record<string, Record<string, unknown>> = {};
  if (isObject(message.modelUsage)) {
    for (const [model, entry] of Object.entries(message.modelUsage)) {
      if (isObject(entry)) modelUsage[model] = entry;
    }
  }
  return {
    cost: typeof message.total_cost_usd === "number" ? message.total_cost_usd : 0,
    modelUsage,
  };
}

/** modelUsage fields that are limits of the model, not amounts used: never subtracted. */
const MODEL_LIMIT_FIELDS: Record<string, true> = { contextWindow: true, maxOutputTokens: true };

/** A result with the codon's share of the session's totals: minus the baseline. */
function codonShare(record: LogRecord, baseline: SessionTotals): LogRecord {
  const now = sessionTotals(record);
  if (typeof record.total_cost_usd === "number") {
    record.total_cost_usd = Math.max(0, now.cost - baseline.cost);
  }
  if (isObject(record.modelUsage)) {
    record.modelUsage = modelUsageShare(now.modelUsage, baseline.modelUsage);
  }
  return record;
}

/** Each model's usage minus its baseline, keeping only the models that used something since. */
function modelUsageShare(
  now: SessionTotals["modelUsage"],
  baseline: SessionTotals["modelUsage"],
): SessionTotals["modelUsage"] {
  const share: Record<string, Record<string, unknown>> = {};
  for (const [model, entry] of Object.entries(now)) {
    const delta = usageDelta(entry, baseline[model] ?? {});
    if (delta) share[model] = delta;
  }
  return share;
}

/** One model's usage minus what it had used before, or undefined when it used nothing since. */
function usageDelta(
  entry: Record<string, unknown>,
  earlier: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const delta: Record<string, unknown> = {};
  let used = false;
  for (const [field, value] of Object.entries(entry)) {
    if (typeof value !== "number" || MODEL_LIMIT_FIELDS[field]) {
      delta[field] = value;
      continue;
    }
    const prior = earlier[field];
    const amount = Math.max(0, value - (typeof prior === "number" ? prior : 0));
    delta[field] = amount;
    used ||= amount > 0;
  }
  return used ? delta : undefined;
}

function rawResult(message: Record<string, unknown>): LogRecord {
  const record: LogRecord = { ...message };
  const isError = message.subtype !== "success" || message.is_error === true;
  if (typeof record.result !== "string") {
    const errors = Array.isArray(message.errors)
      ? message.errors.filter((error): error is string => typeof error === "string")
      : [];
    record.result = errors.join("\n");
  }
  if (isError && isOverflowText(String(record.result))) record.context_overflow = true;
  return record;
}

/**
 * The tool names the plain translation emits (an ACP agent doesn't list its
 * tools): what a synthesized `system/init` names, so the schema's non-empty
 * tool list holds.
 */
const PLAIN_TOOL_NAMES = ["Bash", "Read", "Edit", "Grep", "WebFetch"];

/** The init record hankweave writes when the agent sends none (every plain door). */
export function syntheticInit(args: {
  sessionId: string;
  cwd: string;
  model: string;
  apiKeySource: string;
}): LogRecord {
  return makeSystemInit({ ...args, tools: PLAIN_TOOL_NAMES });
}

/** ACP tool kinds → the tool names the codon log (and its file tracking) reads. */
const KIND_TOOL_NAMES: Record<string, string> = {
  read: "Read",
  edit: "Edit",
  execute: "Bash",
  search: "Grep",
  fetch: "WebFetch",
};

/** Claude's own tool names: an agent that reports one by `name` keeps it. */
const CLAUDE_TOOL_NAMES: Record<string, true> = {
  Bash: true,
  Edit: true,
  Glob: true,
  Grep: true,
  LS: true,
  MultiEdit: true,
  NotebookEdit: true,
  Read: true,
  Task: true,
  TodoWrite: true,
  WebFetch: true,
  WebSearch: true,
  Write: true,
};

/** `PromptResponse.usage` (ACP v1). */
export interface AcpUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
}

interface ToolState {
  nativeId: string;
  name?: string;
  kind?: string;
  title?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  locations?: unknown;
  /** `_meta.terminal_output_delta` data, in order (codex-acp's command output). */
  terminalOutput: string;
  recorded: boolean;
}

/** The statuses that close a tool call. */
const TOOL_DONE: Record<string, true> = { completed: true, failed: true };

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Plain ACP session updates → codon-log records. One instance per manager:
 * usage, turns and cost are cumulative across a codon's attempts (an
 * exhaustion extension resumes the same session on the same manager, and
 * the runtime overwrites the codon's cost with the terminal result's), while
 * `begin` resets what belongs to one attempt.
 */
export class AcpUpdateTranslator {
  /** ACP tool-call id → schema-valid public id, so a tool_use and its tool_result agree. */
  private readonly toolIdMap = new Map<string, string>();
  private readonly tools = new Map<string, ToolState>();
  /** Text and thinking since the last recorded assistant message. */
  private blocks: PiContentBlock[] = [];
  private lastText = "";
  private readonly usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  /** The last USD cost each session reported (`usage_update.cost`, session-cumulative). */
  private readonly costBySession = new Map<string, number>();
  /** What a resumed session had cost before this codon, as hankweave last saw it. */
  private readonly baselineBySession = new Map<string, number>();
  private turns = 0;
  private startedAt = Date.now();
  private sessionId = "unknown";
  private model = "unknown";

  /** A new attempt on `sessionId`. */
  begin(sessionId: string, model: string): void {
    this.sessionId = sessionId;
    this.model = model;
    this.blocks = [];
    this.lastText = "";
    this.tools.clear();
    this.startedAt = Date.now();
  }

  /** The codon takes up `sessionId`, which had cost `cost` before it: that part isn't billed. */
  startFrom(sessionId: string, cost: number): void {
    this.baselineBySession.set(sessionId, cost);
  }

  /** The session's cumulative cost as the agent last reported it. */
  sessionCost(sessionId: string): number | undefined {
    return this.costBySession.get(sessionId);
  }

  /** Tool calls the agent opened and hasn't finished: the attempt is busy while there are any. */
  openTools(): number {
    let open = 0;
    for (const tool of this.tools.values()) if (!TOOL_DONE[tool.status ?? ""]) open++;
    return open;
  }

  /** One `session/update` notification's `update`; returns the records it completes. */
  observe(update: unknown): LogRecord[] {
    if (!isObject(update)) return [];
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        this.append("text", update.content);
        return [];
      case "agent_thought_chunk":
        this.append("thinking", update.content);
        return [];
      case "tool_call":
      case "tool_call_update":
        return this.onTool(update);
      case "compaction_update":
        if (update.status !== "completed") return [];
        return [
          ...this.flush(),
          makeCompactBoundary({ sessionId: this.sessionId, trigger: "auto" }),
        ];
      case "usage_update":
        this.onCost(update.cost);
        return [];
      default:
        return [];
    }
  }

  /** What the agent said since its last tool call, as the turn's closing assistant message. */
  flush(): LogRecord[] {
    if (this.blocks.length === 0) return [];
    return [this.assistant(this.blocks, "stop")];
  }

  /** The turn ended: count it and add its usage (`PromptResponse.usage`). */
  endTurn(usage: AcpUsage | undefined): void {
    this.turns += 1;
    if (!usage) return;
    this.usage.input += usage.inputTokens ?? 0;
    this.usage.output += usage.outputTokens ?? 0;
    this.usage.cacheRead += usage.cachedReadTokens ?? 0;
    this.usage.cacheWrite += usage.cachedWriteTokens ?? 0;
  }

  /** The attempt's terminal result record. */
  result(args: { isError: boolean; errorText?: string; contextOverflow?: boolean }): LogRecord {
    const elapsed = Date.now() - this.startedAt;
    let cost = 0;
    for (const [session, amount] of this.costBySession) {
      cost += Math.max(0, amount - (this.baselineBySession.get(session) ?? 0));
    }
    return makeResult({
      isError: args.isError,
      sessionId: this.sessionId,
      numTurns: this.turns,
      durationMs: elapsed,
      durationApiMs: elapsed,
      totalCostUsd: cost,
      result: args.isError ? args.errorText || "Agent session ended with error" : this.lastText,
      usage: this.usage,
      contextOverflow: args.contextOverflow,
    });
  }

  private append(type: "text" | "thinking", content: unknown): void {
    const chunk = isObject(content) && content.type === "text" ? text(content.text) : undefined;
    if (!chunk) return;
    const last = this.blocks.at(-1);
    if (last?.type === type) extendBlock(last, chunk);
    else this.blocks.push(type === "text" ? { type, text: chunk } : { type, thinking: chunk });
  }

  private onCost(cost: unknown): void {
    if (!isObject(cost) || cost.currency !== "USD" || typeof cost.amount !== "number") return;
    this.costBySession.set(this.sessionId, cost.amount);
  }

  private onTool(update: Record<string, unknown>): LogRecord[] {
    const id = text(update.toolCallId);
    if (!id) return [];
    const tool = this.toolState(id);
    mergeToolUpdate(tool, update);
    if (tool.recorded || !TOOL_DONE[tool.status ?? ""]) return [];
    tool.recorded = true;
    return this.toolRecords(id, tool);
  }

  /** The state of tool call `id`, opened on first sight. */
  private toolState(id: string): ToolState {
    let tool = this.tools.get(id);
    if (!tool) {
      tool = { nativeId: id, terminalOutput: "", recorded: false };
      this.tools.set(id, tool);
    }
    return tool;
  }

  /** A finished tool call's records: the assistant message calling it, and its result. */
  private toolRecords(id: string, tool: ToolState): LogRecord[] {
    return [
      this.assistant(
        [
          ...this.blocks,
          {
            type: "toolCall",
            id,
            name: toolName(tool),
            arguments: toolInput(tool),
          },
        ],
        "toolUse",
      ),
      makeUserMessageWithToolResults([
        {
          toolUseId: ensurePublicToolId(id, this.toolIdMap),
          content: toolOutput(tool),
          isError: tool.status === "failed",
        },
      ]),
    ];
  }

  private assistant(content: PiContentBlock[], stopReason: "stop" | "toolUse"): LogRecord {
    for (const block of content)
      if (block.type === "text" && block.text) this.lastText = block.text;
    this.blocks = [];
    return makeAssistantMessage({ content, stopReason }, this.model, this.toolIdMap);
  }
}

/** Adds `chunk` to a text or thinking block's text. */
function extendBlock(block: PiContentBlock, chunk: string): void {
  if (block.type === "text") block.text = (block.text ?? "") + chunk;
  else block.thinking = (block.thinking ?? "") + chunk;
}

/** Folds a `tool_call`/`tool_call_update` into the tool's state: set fields win, output accrues. */
function mergeToolUpdate(tool: ToolState, update: Record<string, unknown>): void {
  for (const key of ["name", "kind", "title", "status"] as const) {
    const value = text(update[key]);
    if (value !== undefined) tool[key] = value;
  }
  for (const key of ["rawInput", "rawOutput", "content", "locations"] as const) {
    if (update[key] !== undefined && update[key] !== null) tool[key] = update[key];
  }
  tool.terminalOutput += terminalDelta(update);
}

/** The command output an update's `_meta.terminal_output_delta` carries, else "". */
function terminalDelta(update: Record<string, unknown>): string {
  const meta = isObject(update._meta) ? update._meta : undefined;
  const delta = isObject(meta?.terminal_output_delta) ? meta.terminal_output_delta : undefined;
  return typeof delta?.data === "string" ? delta.data : "";
}

/** The name the log gives a tool: Claude's own name when the agent reports one, else by kind. */
function toolName(tool: ToolState): string {
  const named = tool.name ? normalizeToolName(tool.name) : undefined;
  if (named && CLAUDE_TOOL_NAMES[named]) return named;
  return (tool.kind && KIND_TOOL_NAMES[tool.kind]) || named || tool.title || "Tool";
}

/** The tool's final input; without `rawInput`, the path it names (for file tracking). */
function toolInput(tool: ToolState): Record<string, unknown> {
  if (isObject(tool.rawInput) && Object.keys(tool.rawInput).length > 0) return tool.rawInput;
  const input: Record<string, unknown> = {};
  const file = toolFile(tool);
  if (file) input.file_path = file;
  if (tool.kind === "execute" && tool.title) input.command = tool.title;
  return input;
}

/** The path a tool names: its first location's, else its first diff's. */
function toolFile(tool: ToolState): string | undefined {
  const location = Array.isArray(tool.locations) ? tool.locations.find(isObject) : undefined;
  const diff = Array.isArray(tool.content)
    ? tool.content.find((block) => isObject(block) && block.type === "diff")
    : undefined;
  return text(location?.path) ?? (isObject(diff) ? text(diff.path) : undefined);
}

/** The tool's output: the terminal's, else `rawOutput`, else its content's text. */
function toolOutput(tool: ToolState): string {
  if (tool.terminalOutput.trim()) return tool.terminalOutput.trim();
  if (typeof tool.rawOutput === "string" && tool.rawOutput.trim()) return tool.rawOutput.trim();
  const fromContent = (Array.isArray(tool.content) ? tool.content : [])
    .flatMap((block) => {
      if (!isObject(block)) return [];
      if (block.type === "content" && isObject(block.content)) {
        return text(block.content.text) ?? [];
      }
      if (block.type === "diff") return text(block.path) ? `Edited ${block.path}` : [];
      return [];
    })
    .join("\n")
    .trim();
  if (fromContent) return fromContent;
  if (tool.rawOutput !== undefined) return JSON.stringify(tool.rawOutput);
  return `(${toolName(tool)} ${tool.status === "failed" ? "failed" : "ok"})`;
}
