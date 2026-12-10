#!/usr/bin/env bun
/**
 * A scriptable ACP v1 agent for tests: `bun tests/utils/mock-acp-agent.ts`.
 * It speaks newline-delimited JSON-RPC over stdio and imitates
 * `@agentclientprotocol/claude-agent-acp@0.114.0` as the ACP vetting recorded
 * it (tests/fixtures/acp-transcripts/claude-bundled-cli.jsonl): the same
 * initialize answer, session/new config options,
 * auth pushes, session updates, and, for a session whose `_meta.claudeCode`
 * asks for them, raw Agent SDK messages as `_claude/sdkMessage`
 * notifications, filtered as the adapter filters them.
 *
 * `--cli --version` prints `<MOCK_ACP_CLI_VERSION> (Claude Code)`, as the
 * adapter does for the CLI it wraps.
 *
 * Environment knobs (all optional):
 *   MOCK_ACP_NAME           agentInfo.name (default the Claude adapter's)
 *   MOCK_ACP_VERSION        agentInfo.version (default 0.114.0)
 *   MOCK_ACP_PROTOCOL       protocolVersion answered (default 1)
 *   MOCK_ACP_SESSION_CAPS   comma list of sessionCapabilities (default the adapter's)
 *   MOCK_ACP_AUTH           authenticated | unauthenticated | unknown | silent
 *                           (silent: no auth/status_update pushes)
 *   MOCK_ACP_AUTH_REQUEST   0: don't advertise or answer `auth/status`
 *   MOCK_ACP_MODELS         comma list of offered model values
 *   MOCK_ACP_IGNORE_MODEL   1: every session comes up on `default`
 *   MOCK_ACP_INIT_MODEL     the model the raw system/init reports
 *   MOCK_ACP_CLI_VERSION    Claude Code version for `--cli --version` (default 2.1.333)
 *   MOCK_ACP_REPLY          the reply text (default "MOCK ACP OK")
 *   MOCK_ACP_HOME           where sessions are kept; default CLAUDE_CONFIG_DIR for a
 *                           raw-message session, else `<cwd>/.mock-acp`
 *
 * Prompt markers (substrings of the prompt text) pick the turn:
 *   TOOL        a Bash tool call (pending → input → completed), writing tool.txt
 *   PERMISSION  asks session/request_permission first and replies with the chosen kind
 *   COMPACT     an automatic compaction before the reply
 *   OVERFLOW    "Prompt is too long": raw error result and JSON-RPC -32603
 *   AUTH-FAIL   "Invalid API key": raw error result and JSON-RPC -32000
 *   STALL       opens a tool call and waits for session/cancel
 *   CRASH       writes to stderr and exits mid-turn
 *   (none)      the canned reply
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const env = process.env;

if (process.argv.includes("--cli")) {
  if (process.argv.includes("--version")) {
    console.log(`${env.MOCK_ACP_CLI_VERSION ?? "2.1.333"} (Claude Code)`);
    process.exit(0);
  }
  console.error("mock-acp-agent: only --cli --version is supported");
  process.exit(1);
}

const NAME = env.MOCK_ACP_NAME ?? "@agentclientprotocol/claude-agent-acp";
const VERSION = env.MOCK_ACP_VERSION ?? "0.114.0";
const PROTOCOL = Number(env.MOCK_ACP_PROTOCOL ?? 1);
const SESSION_CAPS = (
  env.MOCK_ACP_SESSION_CAPS ??
  "additionalDirectories,close,delete,fork,list,options,resume,status,systemPrompt,title"
)
  .split(",")
  .filter(Boolean);
const AUTH = env.MOCK_ACP_AUTH ?? "authenticated";
const AUTH_REQUEST = env.MOCK_ACP_AUTH_REQUEST !== "0";
const MODELS = (
  env.MOCK_ACP_MODELS ??
  "default,opus,sonnet,haiku,claude-haiku-4-5,claude-sonnet-4-6,claude-opus-5-5"
).split(",");
const REPLY = env.MOCK_ACP_REPLY ?? "MOCK ACP OK";
const CLI_VERSION = env.MOCK_ACP_CLI_VERSION ?? "2.1.333";

type RawFilter = boolean | Array<{ type: string; subtype?: string }>;

interface StoredSession {
  sessionId: string;
  cwd: string;
  model: string;
  turns: number;
  costUsd: number;
}

interface LiveSession extends StoredSession {
  raw: RawFilter;
  home: string;
  cancelled?: () => void;
}

const sessions = new Map<string, LiveSession>();

// ---------------------------------------------------------------- transport

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

const notify = (method: string, params: unknown) => send({ method, params });

let agentRequestId = 0;
const agentRequests = new Map<string, (result: unknown) => void>();

function requestClient(method: string, params: unknown): Promise<unknown> {
  const id = `agent-${++agentRequestId}`;
  const { promise, resolve } = Promise.withResolvers<unknown>();
  agentRequests.set(id, resolve);
  send({ id, method, params });
  return promise;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) onLine(line);
    newline = buffer.indexOf("\n");
  }
});
// An ACP agent ends when its client goes.
process.stdin.on("end", () => process.exit(0));

interface RpcMessage {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
}

function onLine(line: string): void {
  const message = JSON.parse(line) as RpcMessage;
  if (!message.method) {
    onResponse(message);
    return;
  }
  const params = message.params ?? {};
  if (message.id === undefined) {
    onNotification(message.method, params);
    return;
  }
  answer(message.id, handle(message.method, params));
}

/** The client's answer to one of `requestClient`'s requests. */
function onResponse(message: RpcMessage): void {
  if (message.id !== undefined) agentRequests.get(String(message.id))?.(message.result);
}

function answer(id: string | number, pending: Promise<unknown>): void {
  void pending.then(
    (result) => send({ id, result: result ?? null }),
    (error: unknown) => send({ id, error: rpcError(error) }),
  );
}

function rpcError(error: unknown): Record<string, unknown> {
  if (!(error instanceof RpcError)) return { code: -32603, message: String(error) };
  return {
    code: error.code,
    message: error.message,
    ...(error.data ? { data: error.data } : {}),
  };
}

function onNotification(method: string, params: Record<string, unknown>): void {
  if (method === "session/cancel") sessions.get(String(params.sessionId))?.cancelled?.();
}

// ---------------------------------------------------------------- methods

function closeSession(params: Record<string, unknown>): Record<string, unknown> {
  sessions.delete(String(params.sessionId));
  return {};
}

/** The methods the agent answers; `auth/status` only when it advertises it. */
const METHODS = new Map<string, (params: Record<string, unknown>) => unknown>([
  ["initialize", initializeResult],
  ["session/new", newSession],
  ["session/resume", resumeSession],
  ["session/prompt", prompt],
  ["session/close", closeSession],
  ...(AUTH_REQUEST ? [["auth/status", authStatus] as const] : []),
]);

async function handle(method: string, params: Record<string, unknown>): Promise<unknown> {
  const answerOf = METHODS.get(method);
  if (!answerOf) throw new RpcError(-32601, `Method not found: ${method}`);
  return answerOf(params);
}

function initializeResult(): Record<string, unknown> {
  return {
    protocolVersion: PROTOCOL,
    agentCapabilities: {
      _meta: { claudeCode: { promptQueueing: true }, authStatus: {} },
      promptCapabilities: { image: true, embeddedContext: true },
      mcpCapabilities: { http: true, sse: true, acp: true },
      auth: AUTH_REQUEST ? { logout: {}, status: {} } : { logout: {} },
      providers: {},
      loadSession: true,
      sessionCapabilities: Object.fromEntries(
        SESSION_CAPS.map((name) => [
          name,
          name === "systemPrompt" ? { mode: { override: {} } } : {},
        ]),
      ),
    },
    agentInfo: { name: NAME, title: "Claude Agent", version: VERSION },
    authMethods: [],
    _meta: { sessionRead: { supported: true }, steering: { supported: true } },
  };
}

function authStatus(): Record<string, unknown> {
  if (AUTH !== "authenticated") return { state: AUTH === "silent" ? "unknown" : AUTH };
  return {
    state: "authenticated",
    accounts: [
      {
        label: "Anthropic API key",
        active: true,
        description: "ANTHROPIC_API_KEY",
        _meta: { claudeCode: { kind: "api_key", detail: "ANTHROPIC_API_KEY" } },
      },
    ],
  };
}

function pushAuth(): void {
  if (AUTH === "silent") return;
  notify(
    "_auth/status_update",
    AUTH === "authenticated"
      ? { authStatus: { kind: "api_key", label: "Anthropic API key", detail: "ANTHROPIC_API_KEY" } }
      : { authStatus: { kind: "none", label: "Not logged in" } },
  );
  notify("auth/status_update", authStatus());
}

function rawFilterOf(params: Record<string, unknown>): RawFilter {
  const meta = params._meta as { claudeCode?: { emitRawSDKMessages?: RawFilter } } | undefined;
  return meta?.claudeCode?.emitRawSDKMessages ?? false;
}

function homeFor(raw: RawFilter, cwd: string): string {
  return (
    env.MOCK_ACP_HOME ??
    (raw && env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR : path.join(cwd, ".mock-acp"))
  );
}

function sessionFile(home: string, sessionId: string): string {
  return path.join(home, "mock-acp-sessions", `${sessionId}.json`);
}

function save(session: LiveSession): void {
  const file = sessionFile(session.home, session.sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stored: StoredSession = {
    sessionId: session.sessionId,
    cwd: session.cwd,
    model: session.model,
    turns: session.turns,
    costUsd: session.costUsd,
  };
  fs.writeFileSync(file, JSON.stringify(stored));
}

/** The value session/new or session/resume asks for in its `model` config option. */
function requestedModel(params: Record<string, unknown>): string | undefined {
  const options = (params.configOptions ?? []) as Array<{ configId: string; value: string }>;
  return options.find((option) => option.configId === "model")?.value;
}

/** The model the session takes: the requested value when offered, else `default` (silently). */
function takenModel(params: Record<string, unknown>): string {
  const requested = requestedModel(params) ?? "default";
  if (env.MOCK_ACP_IGNORE_MODEL === "1") return "default";
  return MODELS.includes(requested) ? requested : "default";
}

/** Claude Code's `options.model`, when the client's `_meta` passes one. */
function optionsModel(params?: Record<string, unknown>): string | undefined {
  const meta = params?._meta as { claudeCode?: { options?: { model?: string } } } | undefined;
  return meta?.claudeCode?.options?.model;
}

/** The model the raw init reports: Claude Code's `options.model` when given, else the option's. */
function ranModel(session: LiveSession, params?: Record<string, unknown>): string {
  if (env.MOCK_ACP_INIT_MODEL) return env.MOCK_ACP_INIT_MODEL;
  return (
    optionsModel(params) ?? (session.model === "default" ? "claude-sonnet-4-6" : session.model)
  );
}

function configOptions(current: string): unknown[] {
  return [
    {
      id: "model",
      name: "Model",
      description: "AI model to use",
      category: "model",
      type: "select",
      currentValue: current,
      options: MODELS.map((value) => ({ value, name: value })),
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "bypassPermissions",
      options: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"].map((value) => ({
        value,
        name: value,
      })),
    },
  ];
}

function modes(): Record<string, unknown> {
  return {
    currentModeId: "bypassPermissions",
    availableModes: [
      {
        id: "bypassPermissions",
        name: "Bypass permissions",
        description: "Accepts all permissions",
      },
    ],
  };
}

/** The model a session's options name at the session's (possibly dated) id. */
const ranAt = new Map<string, string>();

function newSession(params: Record<string, unknown>): Record<string, unknown> {
  const raw = rawFilterOf(params);
  const cwd = String(params.cwd);
  const session: LiveSession = {
    sessionId: randomUUID(),
    cwd,
    model: takenModel(params),
    turns: 0,
    costUsd: 0,
    raw,
    home: homeFor(raw, cwd),
  };
  sessions.set(session.sessionId, session);
  ranAt.set(session.sessionId, ranModel(session, params));
  save(session);
  pushAuth();
  return {
    sessionId: session.sessionId,
    modes: modes(),
    configOptions: configOptions(session.model),
  };
}

/** A resumed Claude session reports its model at the dated id. */
function dated(model: string): string {
  return /^claude-[a-z]+-\d+-\d+$/.test(model) ? `${model}-20251001` : model;
}

function resumeSession(params: Record<string, unknown>): Record<string, unknown> {
  const raw = rawFilterOf(params);
  const cwd = String(params.cwd);
  const sessionId = String(params.sessionId);
  const home = homeFor(raw, cwd);
  const file = sessionFile(home, sessionId);
  if (!fs.existsSync(file)) {
    throw new RpcError(
      -32603,
      `Internal error: No conversation found with session ID: ${sessionId}`,
    );
  }
  const stored = JSON.parse(fs.readFileSync(file, "utf-8")) as StoredSession;
  const session: LiveSession = { ...stored, model: dated(takenModel(params)), raw, home };
  sessions.set(sessionId, session);
  ranAt.set(sessionId, dated(ranModel(session, params)));
  pushAuth();
  if (stored.turns > 0) {
    // A num_turns-0 result for the previous turn, which the log drops (the vetting saw
    // one on resume; adapter 0.114.0 live sends none). Its cost is the session's total.
    emitRaw(session, resultMessage(session, { numTurns: 0, text: "" }));
  }
  return { modes: modes(), configOptions: configOptions(session.model) };
}

// ---------------------------------------------------------------- one turn

const id = (prefix: string) => `${prefix}${randomUUID().replaceAll("-", "").slice(0, 24)}`;

function shouldEmit(filter: RawFilter, message: { type: string; subtype?: string }): boolean {
  if (filter === true) return true;
  if (filter === false) return false;
  return filter.some(
    (entry) =>
      entry.type === message.type &&
      (entry.subtype === undefined || entry.subtype === message.subtype),
  );
}

function emitRaw(
  session: LiveSession,
  message: Record<string, unknown> & { type: string; subtype?: string },
): void {
  if (!shouldEmit(session.raw, message)) return;
  notify("_claude/sdkMessage", { sessionId: session.sessionId, message });
}

function update(session: LiveSession, sessionUpdate: Record<string, unknown>): void {
  notify("session/update", { sessionId: session.sessionId, update: sessionUpdate });
}

const USAGE = {
  input_tokens: 10,
  cache_creation_input_tokens: 7418,
  cache_read_input_tokens: 14286,
  output_tokens: 12,
  service_tier: "standard",
};
const TURN_COST = 0.0123;

function assistant(
  session: LiveSession,
  messageId: string,
  content: unknown[],
): Record<string, unknown> & { type: string } {
  return {
    type: "assistant",
    message: {
      model: "claude-haiku-4-5-20251001",
      id: messageId,
      type: "message",
      role: "assistant",
      content,
      container: null,
      stop_reason: null,
      stop_sequence: null,
      stop_details: null,
      usage: {
        ...USAGE,
        cache_creation: { ephemeral_5m_input_tokens: 7418, ephemeral_1h_input_tokens: 0 },
      },
    },
    parent_tool_use_id: null,
    session_id: session.sessionId,
    uuid: randomUUID(),
  };
}

function resultMessage(
  session: LiveSession,
  args: {
    numTurns: number;
    text?: string;
    isError?: boolean;
    subtype?: string;
    terminal?: string;
    errors?: string[];
  },
): Record<string, unknown> & { type: string; subtype: string } {
  const { subtype = "success", isError = false, terminal = "completed" } = args;
  return {
    type: "result",
    subtype,
    is_error: isError,
    duration_ms: 1200,
    duration_api_ms: 1100,
    num_turns: args.numTurns,
    ...(args.text !== undefined ? { result: args.text } : {}),
    ...(args.errors ? { errors: args.errors } : {}),
    stop_reason: isError ? "stop_sequence" : "end_turn",
    session_id: session.sessionId,
    total_cost_usd: session.costUsd,
    usage: {
      input_tokens: USAGE.input_tokens,
      cache_creation_input_tokens: USAGE.cache_creation_input_tokens,
      cache_read_input_tokens: USAGE.cache_read_input_tokens,
      output_tokens: USAGE.output_tokens,
      server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    },
    modelUsage: {},
    permission_denials: [],
    terminal_reason: terminal,
    uuid: randomUUID(),
  };
}

const promptUsage = () => ({
  inputTokens: USAGE.input_tokens,
  outputTokens: USAGE.output_tokens,
  cachedReadTokens: USAGE.cache_read_input_tokens,
  cachedWriteTokens: USAGE.cache_creation_input_tokens,
  totalTokens:
    USAGE.input_tokens +
    USAGE.output_tokens +
    USAGE.cache_read_input_tokens +
    USAGE.cache_creation_input_tokens,
});

/** The prompt's text blocks, joined. */
function promptText(params: Record<string, unknown>): string {
  const blocks = (params.prompt ?? []) as Array<{ type: string; text?: string }>;
  return blocks.map((block) => block.text ?? "").join("\n");
}

/** The raw messages and usage a turn opens with. */
function openTurn(session: LiveSession, text: string): void {
  emitRaw(session, {
    type: "system",
    subtype: "status",
    status: "requesting",
    session_id: session.sessionId,
  });
  emitRaw(session, {
    type: "system",
    subtype: "init",
    cwd: session.cwd,
    session_id: session.sessionId,
    tools: ["Task", "Bash", "Edit", "Read", "Write", "WebFetch", "WebSearch"],
    mcp_servers: [],
    model: ranAt.get(session.sessionId) ?? session.model,
    permissionMode: "bypassPermissions",
    apiKeySource: "ANTHROPIC_API_KEY",
    claude_code_version: CLI_VERSION,
    output_style: "default",
    uuid: randomUUID(),
  });
  emitRaw(session, {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
    session_id: session.sessionId,
    parent_tool_use_id: null,
    uuid: randomUUID(),
    isReplay: true,
    origin: { kind: "human" },
  });
  update(session, { sessionUpdate: "usage_update", used: 21717, size: 200000 });
}

function crash(): never {
  process.stderr.write("mock-acp-agent: MOCK-CRASH, exiting mid-turn\n");
  process.exit(3);
}

function overflow(session: LiveSession): never {
  session.turns += 1;
  save(session);
  emitRaw(
    session,
    resultMessage(session, {
      numTurns: 1,
      text: "Prompt is too long",
      isError: true,
      terminal: "blocking_limit",
    }),
  );
  throw new RpcError(-32603, "Internal error: Prompt is too long", {
    errorKind: "invalid_request",
  });
}

function authFail(session: LiveSession): never {
  emitRaw(
    session,
    resultMessage(session, {
      numTurns: 1,
      text: "Invalid API key · Fix external API key",
      isError: true,
      terminal: "api_error",
    }),
  );
  throw new RpcError(-32000, "Authentication required");
}

/** Markers whose turn ends without the reply, in the order they are checked. */
const UNREPLIED: Array<[marker: string, turn: (session: LiveSession) => unknown]> = [
  ["CRASH", crash],
  ["STALL", stall],
  ["OVERFLOW", overflow],
  ["AUTH-FAIL", authFail],
];

async function prompt(params: Record<string, unknown>): Promise<unknown> {
  const session = sessions.get(String(params.sessionId));
  if (!session) throw new RpcError(-32603, "Internal error: Session not found");
  const text = promptText(params);
  openTurn(session, text);
  const unreplied = UNREPLIED.find(([marker]) => text.includes(marker));
  if (unreplied) return unreplied[1](session);
  return replyTurn(session, (marker) => text.includes(marker));
}

async function permissionReply(session: LiveSession): Promise<string> {
  const answer = (await requestClient("session/request_permission", {
    sessionId: session.sessionId,
    toolCall: { toolCallId: id("toolu_01"), title: "Write notes.txt", kind: "edit" },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  })) as { outcome?: { outcome?: string; optionId?: string } } | null;
  const outcome = { ...answer?.outcome };
  return `${REPLY} (permission: ${outcome.optionId ?? outcome.outcome ?? "none"})`;
}

function compact(session: LiveSession): void {
  const compactionId = randomUUID();
  update(session, { sessionUpdate: "compaction_update", compactionId, status: "in_progress" });
  emitRaw(session, {
    type: "system",
    subtype: "compact_boundary",
    uuid: randomUUID(),
    session_id: session.sessionId,
    compact_metadata: { trigger: "auto", pre_tokens: 68508, post_tokens: 18956 },
  });
  update(session, { sessionUpdate: "compaction_update", compactionId, status: "completed" });
}

/** A turn that replies, after the PERMISSION, TOOL and COMPACT steps its markers ask for. */
async function replyTurn(session: LiveSession, has: (marker: string) => boolean): Promise<unknown> {
  const reply = has("PERMISSION") ? await permissionReply(session) : REPLY;
  if (has("TOOL")) toolCall(session);
  if (has("COMPACT")) compact(session);
  sendReply(session, reply, has);
  return { stopReason: "end_turn", usage: promptUsage() };
}

/** The reply in two chunks, its raw message, the turn's cost and its result. */
function sendReply(session: LiveSession, reply: string, has: (marker: string) => boolean): void {
  const messageId = id("msg_01");
  for (const piece of [reply.slice(0, 4), reply.slice(4)]) {
    if (piece)
      update(session, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: piece },
        messageId,
      });
  }
  emitRaw(session, assistant(session, messageId, [{ type: "text", text: reply }]));
  session.turns += 1;
  session.costUsd += TURN_COST;
  save(session);
  update(session, {
    sessionUpdate: "usage_update",
    used: 22629,
    size: 200000,
    cost: { amount: session.costUsd, currency: "USD" },
  });
  emitRaw(session, resultMessage(session, { numTurns: has("TOOL") ? 2 : 1, text: reply }));
}

function toolCall(session: LiveSession): void {
  const thinkingId = id("msg_01");
  update(session, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "Run the command." },
  });
  emitRaw(
    session,
    assistant(session, thinkingId, [
      { type: "thinking", thinking: "Run the command.", signature: "sig" },
    ]),
  );
  update(session, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "I'll run it." },
    messageId: thinkingId,
  });
  emitRaw(session, assistant(session, thinkingId, [{ type: "text", text: "I'll run it." }]));

  const toolCallId = id("toolu_01");
  const command = "echo MOCK-TOOL > tool.txt";
  const meta = { claudeCode: { toolName: "Bash" } };
  update(session, {
    _meta: meta,
    toolCallId,
    sessionUpdate: "tool_call",
    name: "Bash",
    rawInput: {},
    status: "pending",
    title: "Terminal",
    kind: "execute",
    content: [],
  });
  update(session, {
    _meta: meta,
    toolCallId,
    sessionUpdate: "tool_call_update",
    rawInput: { command },
    title: command,
  });
  emitRaw(
    session,
    assistant(session, thinkingId, [
      {
        type: "tool_use",
        id: toolCallId,
        name: "Bash",
        input: { command },
        caller: { type: "direct" },
      },
    ]),
  );
  fs.writeFileSync(path.join(session.cwd, "tool.txt"), "MOCK-TOOL\n");
  update(session, {
    _meta: meta,
    toolCallId,
    sessionUpdate: "tool_call_update",
    status: "completed",
    rawOutput: "(Bash completed with no output)",
  });
  emitRaw(session, {
    type: "user",
    message: {
      role: "user",
      content: [
        {
          tool_use_id: toolCallId,
          type: "tool_result",
          content: "(Bash completed with no output)",
          is_error: false,
        },
      ],
    },
    parent_tool_use_id: null,
    session_id: session.sessionId,
    uuid: randomUUID(),
    tool_use_result: {
      stdout: "",
      stderr: "",
      interrupted: false,
      isImage: false,
      noOutputExpected: false,
    },
  });
}

/** A tool call that runs until session/cancel, as the adapter's cancel of a long command. */
async function stall(session: LiveSession): Promise<unknown> {
  const toolCallId = id("toolu_01");
  const command = "sleep 600";
  update(session, {
    toolCallId,
    sessionUpdate: "tool_call",
    name: "Bash",
    rawInput: { command },
    status: "pending",
    title: command,
    kind: "execute",
    content: [],
  });
  emitRaw(
    session,
    assistant(session, id("msg_01"), [
      { type: "tool_use", id: toolCallId, name: "Bash", input: { command } },
    ]),
  );
  const { promise, resolve } = Promise.withResolvers<void>();
  session.cancelled = resolve;
  await promise;
  session.cancelled = undefined;
  update(session, {
    toolCallId,
    sessionUpdate: "tool_call_update",
    status: "failed",
    rawOutput: "Interrupted",
  });
  emitRaw(session, {
    type: "user",
    message: {
      role: "user",
      content: [
        { tool_use_id: toolCallId, type: "tool_result", content: "Interrupted", is_error: true },
      ],
    },
    parent_tool_use_id: null,
    session_id: session.sessionId,
    uuid: randomUUID(),
  });
  session.turns += 1;
  save(session);
  emitRaw(
    session,
    resultMessage(session, {
      numTurns: 1,
      isError: true,
      subtype: "error_during_execution",
      terminal: "aborted_tools",
      errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"],
    }),
  );
  return { stopReason: "cancelled", usage: promptUsage() };
}
