/**
 * One ACP agent process and the JSON-RPC 2.0 conversation with it (ACP v1:
 * newline-delimited JSON over the process's stdio), shared by the codon
 * manager (process-manager.ts) and the model check (model-check.ts).
 *
 * The connection answers the agent's requests through the handler it is
 * given, and refuses everything else with -32601; notifications go to the
 * notification handler. When the process goes away every request still
 * waiting is rejected with AcpExitError, carrying the tail of its stderr.
 *
 * Also here: what both callers check about an agent (initialize's answer,
 * whether a session took the model) and the session/new parameters a door
 * builds, so the check and the codon never disagree.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { settlesWithin } from "../pi/timing.js";
import type { AcpDoor } from "./door.js";
import { spawnCommand } from "./spawn-command.js";

/** The ACP version this client speaks. */
const ACP_PROTOCOL_VERSION = 1;

/**
 * What hankweave offers an agent: no client file system or terminal (the
 * agent uses its own tools), and compaction reports (codex-acp sends
 * `compaction_update` only to clients that declare them).
 */
const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  session: { compaction: {} },
} as const;

/** How much of the agent's stderr an exit error carries. */
const STDERR_TAIL_CHARS = 4_000;

/** A JSON-RPC error the agent answered with. */
export class AcpRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    readonly rpcMessage: string,
    readonly data: unknown,
  ) {
    super(rpcErrorText(rpcMessage, data));
    this.name = "AcpRpcError";
  }
}

/** The agent process ended (or never started) before it answered. */
export class AcpExitError extends Error {
  constructor(
    readonly code: number | null,
    readonly signal: string | null,
    readonly stderrTail: string,
    cause?: Error,
  ) {
    const said = stderrTail.trim().split("\n").slice(-10).join("\n");
    const how = cause ? cause.message : `exited (${signal ?? `code ${code}`})`;
    super(`The agent process ${how}${said ? `: ${said}` : ""}`);
    this.name = "AcpExitError";
  }
}

/**
 * A JSON-RPC error's text: its message, and `data.details` when the agent
 * put the provider's own words there.
 */
function rpcErrorText(message: string, data: unknown): string {
  const details = data && typeof data === "object" && "details" in data ? data.details : undefined;
  return typeof details === "string" && details && !message.includes(details)
    ? `${message}: ${details}`
    : message;
}

/** An agent's request, answered by the handler's return value (or an AcpRpcError it throws). */
export type AgentRequestHandler = (method: string, params: unknown) => unknown;
export type NotificationHandler = (method: string, params: unknown) => void;

/** One JSON-RPC line from the agent, as far as hankweave reads it. */
interface RpcMessage {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown; data?: unknown };
}

/** A stdout line as a JSON-RPC message; undefined when it isn't one. */
function parseRpcMessage(line: string): RpcMessage | undefined {
  let message: RpcMessage;
  try {
    message = JSON.parse(line);
  } catch {
    // Not protocol: an agent that prints to stdout. Ignored, as ACP clients do.
    return undefined;
  }
  if (!message || typeof message !== "object") return undefined;
  return message;
}

/** The AcpRpcError for a JSON-RPC error answer to `method`. */
function answerError(method: string, error: NonNullable<RpcMessage["error"]>): AcpRpcError {
  const { code, message: text, data } = error;
  return new AcpRpcError(
    method,
    typeof code === "number" ? code : -32603,
    typeof text === "string" ? text : "Unknown error",
    data,
  );
}

interface Pending {
  method: string;
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface AcpSpawnOptions {
  command: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  onNotification?: NotificationHandler;
  onRequest?: AgentRequestHandler;
}

export class AcpConnection {
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private buffer = "";
  private readonly decoder = new StringDecoder("utf8");
  private stderr = "";
  private gone: AcpExitError | undefined;
  /** Settles (never rejects) when the process has exited or failed to start. */
  readonly exited: Promise<AcpExitError>;

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly onNotification: NotificationHandler,
    private readonly onRequest: AgentRequestHandler,
  ) {
    const { promise, resolve } = Promise.withResolvers<AcpExitError>();
    this.exited = promise;
    child.stdout.on("data", (bytes: Buffer) => this.onData(this.decoder.write(bytes)));
    child.stderr.on("data", (bytes: Buffer) => {
      this.stderr = (this.stderr + bytes.toString("utf-8")).slice(-STDERR_TAIL_CHARS);
    });
    // A write after the agent exits fails with EPIPE; its exit says what happened.
    child.stdin.on("error", () => {});
    // A command that can't start fires `error` and no `exit`: either ends it.
    const end = (code: number | null, signal: string | null, cause?: Error) => {
      if (this.gone) return;
      const error = new AcpExitError(code, signal, this.stderr, cause);
      this.gone = error;
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(error);
      }
      resolve(error);
    };
    child.once("exit", (code, signal) => end(code, signal));
    child.once("error", (error) => end(null, null, error));
  }

  /**
   * Start the agent in its own process group (so a stop takes its tools'
   * children with it), with stdio piped for the protocol.
   */
  static spawn(options: AcpSpawnOptions): AcpConnection {
    const [bin, ...args] = options.command;
    if (!bin) throw new Error("The ACP agent command is empty");
    const command = spawnCommand(bin, args, process.platform, process.env.ComSpec, options.env);
    const child = spawn(command.file, command.args, {
      cwd: options.cwd,
      env: command.env ?? options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsVerbatimArguments: command.windowsVerbatimArguments,
    });
    return new AcpConnection(
      child,
      options.onNotification ?? (() => {}),
      options.onRequest ??
        ((method) => {
          throw new AcpRpcError(method, -32601, `Method not found: ${method}`, undefined);
        }),
    );
  }

  isAlive(): boolean {
    return !this.gone && this.child.exitCode === null && this.child.signalCode === null;
  }

  /** Send a request; the answer's `result`, or an AcpRpcError / AcpExitError. No timeout when omitted. */
  request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.gone) return Promise.reject(this.gone);
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const pending: Pending = { method, resolve: resolve as (r: unknown) => void, reject };
    if (timeoutMs !== undefined) {
      pending.timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The agent didn't answer ${method} in ${timeoutMs} ms`));
      }, timeoutMs);
    }
    this.pending.set(id, pending);
    this.write({ jsonrpc: "2.0", id, method, params });
    return promise;
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  /** Reject every request still waiting (the caller is done with the agent). */
  abandon(reason: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(reason);
    }
  }

  /** Close the agent's stdin: an ACP agent ends when its client goes. */
  closeStdin(): void {
    if (!this.child.stdin.writableEnded) this.child.stdin.end();
  }

  /** Signal the agent's whole process tree (its tools' children too); best effort. */
  signal(name: NodeJS.Signals): void {
    const pid = this.child.pid;
    if (!pid || !this.isAlive()) return;
    try {
      if (process.platform === "win32") {
        // .cmd shims run through cmd.exe; child.kill() alone only stops cmd.exe
        // and can leave the underlying node/agent tree orphaned, so taskkill
        // takes the tree (/T). Always /F: a console process has no graceful
        // stop, and taskkill without /F refuses one ("can only be terminated
        // forcefully"), which left the agent running. Node's own kill() on
        // Windows is forceful whatever the signal, so nothing is lost.
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        const fallback = () => {
          try {
            if (this.isAlive()) this.child.kill(name);
          } catch {
            // already gone
          }
        };
        killer.on("error", fallback);
        killer.on("exit", (code) => {
          if (code !== 0) fallback();
        });
      } else {
        process.kill(-pid, name);
      }
    } catch {
      // already gone
    }
  }

  /** End the agent: stdin closed, then SIGTERM, then SIGKILL, each after a grace. */
  async shutdown(graceMs: number): Promise<void> {
    if (!this.isAlive()) return;
    this.closeStdin();
    if (await settlesWithin(this.exited, graceMs)) return;
    this.signal("SIGTERM");
    if (await settlesWithin(this.exited, graceMs)) return;
    this.signal("SIGKILL");
  }

  private write(message: Record<string, unknown>): void {
    if (!this.isAlive() || this.child.stdin.writableEnded) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private onData(text: string): void {
    this.buffer += text;
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.onLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    const message = parseRpcMessage(line);
    if (!message) return;
    const { id, method } = message;
    if (typeof method === "string") {
      if (id === undefined || id === null) this.onNotification(method, message.params);
      else this.answer(id, method, message.params);
      return;
    }
    this.settle(id, message);
  }

  /** Settle the request an answer is for (an answer to nothing pending is ignored). */
  private settle(id: unknown, message: RpcMessage): void {
    if (typeof id !== "number") return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(answerError(pending.method, message.error));
    else pending.resolve(message.result);
  }

  private answer(id: unknown, method: string, params: unknown): void {
    void (async () => {
      try {
        const result = await this.onRequest(method, params);
        this.write({ jsonrpc: "2.0", id, result: result ?? null });
      } catch (error) {
        const rpc =
          error instanceof AcpRpcError
            ? { code: error.code, message: error.rpcMessage }
            : { code: -32603, message: error instanceof Error ? error.message : String(error) };
        this.write({ jsonrpc: "2.0", id, error: rpc });
      }
    })();
  }
}

/** What `initialize` answers, as far as hankweave reads it. */
export interface InitializeResult {
  protocolVersion?: unknown;
  agentCapabilities?: {
    auth?: { status?: unknown };
    sessionCapabilities?: Record<string, unknown>;
  };
  agentInfo?: { name?: unknown; title?: unknown; version?: unknown };
}

export function initializeParams(): Record<string, unknown> {
  return { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: CLIENT_CAPABILITIES };
}

/** Why hankweave can't run this door's agent, from its `initialize` answer; undefined when it can. */
export function agentProblem(
  door: AcpDoor,
  init: InitializeResult | undefined,
): string | undefined {
  const name = typeof init?.agentInfo?.name === "string" ? init.agentInfo.name : undefined;
  if (door.agentName && name !== door.agentName) {
    return (
      `${door.label}'s command answered as '${name ?? "an unnamed agent"}', not ` +
      `'${door.agentName}': it isn't ${door.label}'s ACP adapter.`
    );
  }
  if (init?.protocolVersion !== ACP_PROTOCOL_VERSION) {
    return (
      `${door.label} speaks ACP ${String(init?.protocolVersion)}; hankweave speaks ACP ` +
      `${ACP_PROTOCOL_VERSION}.`
    );
  }
  const capabilities = init.agentCapabilities?.sessionCapabilities ?? {};
  const missing = door.requiredSessionCapabilities.filter(
    (capability) => !capabilities[capability],
  );
  if (missing.length > 0) {
    return `${door.label} lacks the session capabilities hankweave needs: ${missing.join(", ")}.`;
  }
  return undefined;
}

/** Whether the agent advertises a session capability (`session/close`, …). */
export function hasSessionCapability(init: InitializeResult | undefined, name: string): boolean {
  return Boolean(init?.agentCapabilities?.sessionCapabilities?.[name]);
}

/** session/new (or, with `sessionId`, session/resume) parameters for a codon or a check. */
export function sessionRequest(
  door: AcpDoor,
  args: {
    cwd: string;
    providerId: string;
    modelId: string;
    systemPrompt?: string | null;
    sessionId?: string;
  },
): Record<string, unknown> {
  const { configOptions, _meta } = door.sessionParams({
    providerId: args.providerId,
    modelId: args.modelId,
  });
  return {
    ...(args.sessionId ? { sessionId: args.sessionId } : {}),
    cwd: args.cwd,
    mcpServers: [],
    ...(args.systemPrompt
      ? { systemPrompt: { mode: "append", content: [{ type: "text", text: args.systemPrompt }] } }
      : {}),
    configOptions,
    ...(_meta ? { _meta } : {}),
  };
}

/** A session/new or session/resume answer, as far as hankweave reads it. */
export interface SessionResult {
  sessionId?: unknown;
  configOptions?: Array<{
    id?: unknown;
    category?: unknown;
    currentValue?: unknown;
    options?: SelectOption[];
  }>;
}

/** One entry of a select config option: a value, or a group of them. */
export interface SelectOption {
  value?: unknown;
  options?: SelectOption[];
}

/**
 * Whether the agent ran the model asked for. A dated id stands for its
 * alias: a resumed Claude session reports `claude-haiku-4-5-20251001` for
 * `claude-haiku-4-5`.
 */
export function sameModel(requested: string, actual: string): boolean {
  return actual === requested || new RegExp(`^${escapeRegExp(requested)}-\\d{8}$`).test(actual);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * What the session's `model` config option says about the model asked for:
 * - `taken`: its current value is the model;
 * - `deferred`: a raw-message door asked for a value the agent doesn't offer
 *   (a Bedrock id), which takes effect through `_meta` and is confirmed by
 *   the raw `system/init` (Claude Code's `options.model`);
 * - `absent`: the agent has no model option to read;
 * - `refused`: the agent ignored the model (ACP agents do so silently).
 */
export type ModelVerdict =
  | { kind: "taken" | "deferred" | "absent"; offered: string[] }
  | { kind: "refused"; current: string; offered: string[] };

export function sessionModelVerdict(
  door: AcpDoor,
  requested: string,
  session: SessionResult | undefined,
): ModelVerdict {
  const option = session?.configOptions?.find(
    (entry) => entry?.id === "model" || entry?.category === "model",
  );
  if (!option) return { kind: "absent", offered: [] };
  const offered = optionValues(option.options ?? []);
  const current = typeof option.currentValue === "string" ? option.currentValue : "";
  if (sameModel(requested, current)) return { kind: "taken", offered };
  if (door.rawMessages && !offered.includes(requested)) return { kind: "deferred", offered };
  return { kind: "refused", current, offered };
}

/** A select option's values; grouped options (`{group, options}`) are flattened. */
function optionValues(options: readonly SelectOption[]): string[] {
  return options.flatMap((entry) =>
    Array.isArray(entry.options)
      ? optionValues(entry.options)
      : typeof entry.value === "string"
        ? [entry.value]
        : [],
  );
}

/**
 * The message for a session that didn't run its model (permanent: "invalid
 * request"). `offered`: the values the session offered, when it refused one
 * (an ACP agent ignores a model it doesn't offer, silently).
 */
export function modelRefusedText(
  door: AcpDoor,
  requested: string,
  actual: string,
  offered?: readonly string[],
): string {
  const choices = offered?.length ? ` It offers: ${offered.join(", ")}.` : "";
  // Measured (adapter 0.114.0): with a rejected key Claude Code can't list its
  // models and keeps the session on 'default', so a refusal names no model.
  const credentials =
    actual === "default"
      ? " A session stuck on 'default' usually means its credentials were refused: check the API key or token."
      : "";
  return (
    `Invalid request: ${door.label} runs '${actual || "its default model"}', not the requested ` +
    `'${requested}'.${choices}${credentials}`
  );
}
