import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { RuntimeLock } from "../../runtime-lock.js";
import type { Codon } from "../../types/types.js";
import { IdleTimeoutError, type Logger, toError } from "../../utils.js";
import { AttemptLedger, type TurnVerdict } from "../attempt-ledger.js";
import { applyEnvOverlay, buildEnvOverlay } from "../environment.js";
import { toPiTarget } from "../pi/provider-ids.js";
import { DEFAULT_PI_IDLE_TIMEOUT_SECONDS, settlesWithin } from "../pi/timing.js";
import { makeSystemInit, normalizeToolName, type PiAssistantMessage } from "../pi/translation.js";
import { BaseProcessManager, type ProcessManager, type SpawnOptions } from "../process-manager.js";
import { findOmpModel, ompCatalog } from "./catalog.js";
import { type OmpFrame, OmpFrameReader } from "./frames.js";

/** How long omp has to say `ready`, and each request to be answered. */
const STARTUP_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** Grace for each cancellation phase: omp's own abort, then the process's exit. */
const DEFAULT_KILL_GRACE_MS = 5_000;
/** How much of omp's stderr an unexpected exit's result carries. */
const STDERR_TAIL_CHARS = 4_000;

/** The extension UI requests that wait on an answer; the rest only inform. */
const ANSWERED_UI = new Set(["select", "confirm", "input", "editor", "ask"]);

/** How the prompt ended: omp's own verdict, or the process gone without one. */
type PromptOutcome =
  | { kind: "result"; status: string; error?: string }
  | { kind: "exited"; code: number | null; signal: string | null };

/** `Promise.withResolvers`'s result (ES2024's PromiseWithResolvers; this tsconfig targets ES2022). */
interface Resolvers<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

interface Pending {
  resolve(data: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Runs a codon on omp (oh-my-pi) through its RPC mode: one `omp --mode rpc`
 * process per attempt, in the codon's agent root, its session kept under the
 * execution's `.hankweave/logs/omp-sessions` so a continuation or an
 * exhaustion extension resumes it (`--resume`).
 *
 * omp is a pi: its RPC event stream is pi's AgentSession events, with pi's
 * message shapes (tool calls, usage and cost, stop reasons), so the codon log
 * is written by the same translation the embedded pi manager uses, and the
 * attempt ends the same ways (error result on a failed turn, idle watchdog,
 * kill). omp is run as its host configured it, with that host's models,
 * credentials and logins; for a codon it runs without skills, extensions or
 * rules, approves its own tools, and compacts only when the codon's
 * `autoCompact` asks.
 */
export class OmpRpcManager extends BaseProcessManager implements ProcessManager {
  private child: ChildProcessWithoutNullStreams | undefined;
  private reader = new OmpFrameReader();
  private readonly pending = new Map<string, Pending>();
  private requestCount = 0;
  private ready: Resolvers<void> | undefined;
  private outcome: Resolvers<PromptOutcome> | undefined;
  private exited: Promise<void> | undefined;
  private stderrTail = "";
  private unregisterShutdownHook: (() => void) | undefined;
  private killed = false;
  private stopped = false;
  private stopPrompt: (() => void) | undefined;
  private sessionId: string | undefined;
  private runPromise: Promise<void> | undefined;
  /** The attempt's events, verdict, usage and result, kept as the pi manager keeps them. */
  private readonly ledger = new AttemptLedger();
  private model = "";

  constructor(
    private readonly bin: string,
    private readonly executionPath: string,
    private readonly agentRootPath: string,
    logger: Logger,
    logPath: string,
    private readonly defaultShimIdleTimeout?: number,
    private readonly killGraceMs: number = DEFAULT_KILL_GRACE_MS,
  ) {
    super(logger, logPath);
  }

  async spawn(
    codon: Codon,
    sessionToResume: string | null,
    options: SpawnOptions,
  ): Promise<string> {
    if (this.child) throw new Error("Agent session already running");
    const { prompt, systemPrompt, isExtension = false } = options;
    this.openLog(isExtension);
    this.resetForSpawn();
    const resumeId =
      isExtension || codon.continuationMode === "continue-previous" ? sessionToResume : null;
    // A continuation without its history would "succeed" on a blank
    // conversation: a session asked for and not found fails the codon.
    const sessionDir = path.join(this.executionPath, ".hankweave/logs/omp-sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const resumeFile = resumeId ? findSessionFile(sessionDir, resumeId) : undefined;
    if (resumeId && !resumeFile) {
      throw new Error(
        `Agent session not found: ${resumeId} (searched ${sessionDir}). ` +
          "Refusing to start a fresh session for a continuation.",
      );
    }
    try {
      await this.start(codon, prompt, systemPrompt, sessionDir, resumeFile);
    } catch (error) {
      this.scheduleSetupFailure(toError(error));
    }
    return this.logPath;
  }

  private resetForSpawn(): void {
    this.killed = false;
    this.reader = new OmpFrameReader();
    this.stderrTail = "";
    this.ledger.begin();
  }

  /** Start omp for the codon, open its session, record init, send the prompt. */
  private async start(
    codon: Codon,
    prompt: string,
    systemPrompt: string | null,
    sessionDir: string,
    resumeFile: string | undefined,
  ): Promise<void> {
    const env: NodeJS.ProcessEnv = {
      ...applyEnvOverlay(process.env, buildEnvOverlay(codon.env)),
      PI_RPC_EMIT_TITLE: "0",
    };
    const target = toPiTarget(codon.model.providerId, codon.model.modelId).trim();
    const [provider, ...rest] = target.split("/");
    const found = findOmpModel(ompCatalog(this.bin, env), provider, rest.join("/"));
    if (!found) throw new Error(`omp has no model '${target}' here (omp models lists it not).`);
    this.model = found.row.selector;

    const args = ompArgs(found.row.selector, sessionDir, found.thinking, resumeFile);
    if (systemPrompt) {
      // A file, so text that happens to name a path is never read as one.
      const file = path.join(sessionDir, `${codon.id}-${Date.now()}-system.md`);
      fs.writeFileSync(file, systemPrompt);
      args.push("--append-system-prompt", file);
    }

    this.logger.log(`Starting omp for codon ${codon.id} (model: ${this.model}): ${this.bin}`);
    this.launch(args, env);
    await this.withTimeout(this.ready?.promise, STARTUP_TIMEOUT_MS, "omp never said ready");
    await this.request({ type: "negotiate_protocol", protocolVersion: 2 });
    await this.request({ type: "set_auto_compaction", enabled: codon.autoCompact === true });
    const tools = await this.readSession();
    if (this.stopped) return;

    this.unregisterShutdownHook = RuntimeLock.registerShutdownHook(() => this.signal("SIGKILL"));
    this.logger.log(`omp session ${this.sessionId} (resume: ${resumeFile ?? "none"})`);
    this.emitMessage(
      makeSystemInit({
        sessionId: this.sessionId ?? "unknown",
        cwd: this.agentRootPath,
        model: this.model,
        tools,
        apiKeySource: "omp",
      }),
    );
    const idleTimeout =
      codon.shimIdleTimeout ?? this.defaultShimIdleTimeout ?? DEFAULT_PI_IDLE_TIMEOUT_SECONDS;
    this.runPromise = this.runPrompt(prompt, idleTimeout).catch((error) =>
      this.handleRunFailure(error),
    );
  }

  /** Record the session omp opened; its tools, for the init record. */
  private async readSession(): Promise<string[]> {
    const state = (await this.request({ type: "get_state" })) as {
      sessionId?: unknown;
      dumpTools?: Array<{ name?: unknown }>;
    };
    this.sessionId = typeof state?.sessionId === "string" ? state.sessionId : undefined;
    return (state?.dumpTools ?? []).flatMap((tool) =>
      typeof tool.name === "string" ? [normalizeToolName(tool.name)] : [],
    );
  }

  /** Spawn the process and wire its streams; `ready` resolves on omp's ready frame. */
  private launch(args: string[], env: NodeJS.ProcessEnv): void {
    this.ready = Promise.withResolvers<void>();
    this.outcome = Promise.withResolvers<PromptOutcome>();
    const child = spawn(this.bin, args, {
      cwd: this.agentRootPath,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so a stop takes the tools' children with it.
      detached: process.platform !== "win32",
    });
    this.child = child;
    const { ready, outcome } = this;
    child.stdout.on("data", (bytes: Buffer) => {
      try {
        this.reader.push(bytes, (frame) => this.onFrame(frame));
      } catch (error) {
        this.logger.log(`omp's output couldn't be read: ${toError(error).message}`, "error");
        this.signal("SIGTERM");
      }
    });
    child.stderr.on("data", (bytes: Buffer) => {
      this.stderrTail = (this.stderrTail + bytes.toString("utf-8")).slice(-STDERR_TAIL_CHARS);
    });
    // A write after omp exits fails with EPIPE; its exit says what happened.
    child.stdin.on("error", () => {});
    const exited = Promise.withResolvers<void>();
    this.exited = exited.promise;
    // A binary that can't start fires `error` and no `exit`: either ends it.
    const gone = (why: Error, code: number | null, signal: string | null) => {
      ready.reject(why);
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(why);
        this.pending.delete(id);
      }
      outcome.resolve({ kind: "exited", code, signal });
      exited.resolve();
    };
    child.once("exit", (code, signal) =>
      gone(new Error(`omp exited (${signal ?? `code ${code}`})`), code, signal),
    );
    child.once("error", (error) => gone(error, null, null));
    void ready.promise.catch(() => {});
  }

  private onFrame(frame: OmpFrame): void {
    switch (frame.type) {
      case "ready":
        this.ready?.resolve();
        return;
      case "response":
        this.onResponse(frame);
        return;
      case "prompt_result":
        this.outcome?.resolve({
          kind: "result",
          status: typeof frame.status === "string" ? frame.status : "completed",
          error: errorText(frame.error),
        });
        return;
      case "extension_ui_request":
      case "host_tool_call":
        this.answerHostRequest(frame);
        return;
    }
    if (!this.stopped) this.record(frame);
  }

  /** An agent event: what the ledger makes of it, to the codon log. */
  private record(frame: OmpFrame): void {
    try {
      const records = this.ledger.observe(forCodonLog(frame), {
        model: this.model,
        sessionId: this.sessionId,
      });
      for (const record of records) this.emitMessage(record);
    } catch (error) {
      this.logger.log(`omp event translation failed: ${toError(error).message}`, "error");
    }
  }

  /** Nobody is there to answer: a question is declined and a host tool fails, never left waiting. */
  private answerHostRequest(frame: OmpFrame): void {
    if (typeof frame.id !== "string") return;
    if (frame.type === "host_tool_call") {
      this.send({
        type: "host_tool_result",
        id: frame.id,
        result: { content: [{ type: "text", text: "No host tools run here." }] },
        isError: true,
      });
    } else if (ANSWERED_UI.has(String(frame.method))) {
      this.send({ type: "extension_ui_response", id: frame.id, cancelled: true });
    }
  }

  private onResponse(frame: OmpFrame): void {
    const id = typeof frame.id === "string" ? frame.id : undefined;
    const pending = id ? this.pending.get(id) : undefined;
    if (!id || !pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (frame.success === false) {
      pending.reject(new Error(`omp refused ${String(frame.command)}: ${errorText(frame.error)}`));
    } else {
      pending.resolve(frame.data);
    }
  }

  /** Send the prompt and wait for omp's verdict, under the idle watchdog. */
  private async runPrompt(prompt: string, idleTimeoutSec: number): Promise<void> {
    const stopped = Promise.withResolvers<undefined>();
    this.stopPrompt = () => stopped.resolve(undefined);
    const stopPrompt = this.stopPrompt;
    const watchdog = this.ledger.watchdog(idleTimeoutSec);
    const outcome = this.outcome?.promise ?? Promise.reject(new Error("omp isn't running"));
    try {
      await this.request({ type: "prompt", message: prompt });
      const ended = await Promise.race([outcome, watchdog.expired, stopped.promise]);
      if (this.stopped) return;
      await this.endAttempt(ended);
    } catch (error) {
      if (this.stopped) return;
      if (error instanceof IdleTimeoutError) {
        this.logger.log(`[runPrompt] ${error.message}`, "error");
        this.signal("SIGTERM");
        await this.emitResult(true, error.message);
        await this.finishAttempt(1);
        return;
      }
      throw error;
    } finally {
      watchdog.stop();
      if (this.stopPrompt === stopPrompt) this.stopPrompt = undefined;
    }
  }

  /** Record the attempt's result from how the prompt ended (undefined: stopped by kill()). */
  private async endAttempt(ended: PromptOutcome | undefined): Promise<void> {
    if (ended?.kind === "exited" && !this.killed) {
      await this.emitResult(true, this.exitedText(ended));
      await this.finishAttempt(1);
      return;
    }
    const verdict: TurnVerdict | undefined = ended?.kind === "result" ? ended : undefined;
    const failure = this.ledger.failure(this.killed, verdict);
    if (failure) this.logger.log(`[runPrompt] omp turn failed: ${failure}`, "error");
    await this.emitResult(failure !== undefined, failure, { turnEnded: true });
    await this.finishAttempt(failure === undefined ? 0 : 1);
  }

  private exitedText(ended: { code: number | null; signal: string | null }): string {
    const said = this.stderrTail.trim().split("\n").slice(-10).join("\n");
    return `omp exited before the turn ended (${ended.signal ?? `code ${ended.code}`})${said ? `: ${said}` : ""}`;
  }

  /** A failure before the prompt ran (no model, omp not starting) ends the attempt as an error result. */
  private scheduleSetupFailure(error: Error): void {
    this.logger.log(`omp session setup failed: ${error.message}`, "error");
    this.signal("SIGKILL");
    this.runPromise = new Promise<void>((resolve) => setImmediate(resolve))
      .then(async () => {
        if (this.stopped) return;
        await this.emitResult(true, error.message);
        await this.finishAttempt(1);
      })
      .catch((failure) => this.handleRunFailure(failure));
  }

  private handleRunFailure(error: unknown): void {
    if (this.stopped) return;
    const failure = toError(error);
    this.logger.log(`omp attempt failed: ${failure.message}`, "error");
    this.cleanup();
    this.emit("error", failure);
  }

  private async finishAttempt(exitCode: number): Promise<void> {
    await this.stopProcess();
    await this.finishLog();
    if (this.stopped) return;
    this.cleanup();
    this.emitExit(exitCode);
  }

  private emitResult(
    isError: boolean,
    errorText?: string,
    opts?: { turnEnded?: boolean },
  ): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return this.recordMessage(
      this.ledger.result(this.sessionId, errorText, { isError, turnEnded: opts?.turnEnded }),
    );
  }

  private emitMessage(message: Record<string, unknown>): void {
    if (this.stopped) return;
    void this.recordMessage(message).catch(() => this.send({ type: "abort" }));
  }

  private send(command: Record<string, unknown>): void {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.write(`${JSON.stringify(command)}\n`);
  }

  private request(command: Record<string, unknown>): Promise<unknown> {
    const id = `hw-${++this.requestCount}`;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`omp didn't answer ${String(command.type)} in ${REQUEST_TIMEOUT_MS} ms`));
    }, REQUEST_TIMEOUT_MS);
    this.pending.set(id, { resolve, reject, timer });
    this.send({ ...command, id });
    return promise;
  }

  private async withTimeout(
    promise: Promise<void> | undefined,
    ms: number,
    message: string,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(message)), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Signal omp's whole process group (its tools' children too); best effort. */
  private signal(name: NodeJS.Signals): void {
    const child = this.child;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (process.platform === "win32") child.kill(name);
      else process.kill(-child.pid, name);
    } catch {
      // already gone
    }
  }

  /** End omp: its stdin closed, then SIGTERM, then SIGKILL, each after a grace. */
  private async stopProcess(): Promise<void> {
    const exited = this.exited;
    if (!this.child || !exited) return;
    this.child.stdin.end();
    if (await settlesWithin(exited, this.killGraceMs)) return;
    this.signal("SIGTERM");
    if (await settlesWithin(exited, this.killGraceMs)) return;
    this.signal("SIGKILL");
  }

  async kill(): Promise<void> {
    const attempt = this.runPromise;
    if (!attempt || this.killed || this.stopped) return;
    this.killed = true;
    this.send({ type: "abort" });
    if (await settlesWithin(attempt, this.killGraceMs)) return;
    if (this.stopped) return;
    // omp didn't end the turn: stop waiting on it; runPrompt records the killed result.
    this.signal("SIGTERM");
    this.stopPrompt?.();
    if (await settlesWithin(attempt, this.killGraceMs)) return;
    if (this.stopped) return;
    await this.forceKill();
    this.emit("error", new Error("Timed out finalizing the codon log after cancellation"));
  }

  async forceKill(): Promise<void> {
    this.stopped = true;
    this.killed = true;
    this.stopPrompt?.();
    this.abortLog();
    this.signal("SIGKILL");
    this.cleanup();
  }

  override async dispose(): Promise<void> {
    this.stopped = true;
    this.killed = true;
    this.stopPrompt?.();
    this.signal("SIGTERM");
    this.cleanup();
    await super.dispose();
  }

  private cleanup(): void {
    this.unregisterShutdownHook?.();
    this.unregisterShutdownHook = undefined;
    // Settle every request still waiting on omp: a forceKill before omp
    // answered `prompt` would otherwise strand runPrompt before its finally,
    // leaving the idle watchdog to fire an unhandled IdleTimeoutError later.
    const ended = new Error("omp attempt ended before it answered");
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(ended);
    }
    this.pending.clear();
    this.child = undefined;
    this.runPromise = undefined;
  }

  isRunning(): boolean {
    return this.child !== undefined && !this.killed;
  }
}

/** `omp --mode rpc` for a codon: no skills, extensions or rules, its own tools approved. */
function ompArgs(
  selector: string,
  sessionDir: string,
  thinking: string | undefined,
  resumeFile: string | undefined,
): string[] {
  const args = [
    "--mode",
    "rpc",
    "--model",
    selector,
    "--session-dir",
    sessionDir,
    "--no-title",
    "--no-skills",
    "--no-extensions",
    "--no-rules",
    "--approval-mode",
    "yolo",
  ];
  if (thinking) args.push("--thinking", thinking);
  if (resumeFile) args.push("--resume", resumeFile);
  return args;
}

/** omp's session file for a session id: its name ends `_<id>.jsonl`. */
function findSessionFile(sessionDir: string, sessionId: string): string | undefined {
  const name = fs.readdirSync(sessionDir).find((file) => file.endsWith(`_${sessionId}.jsonl`));
  return name ? path.join(sessionDir, name) : undefined;
}

/** omp's error, as a string, whatever shape it came in. */
function errorText(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return undefined;
}

/**
 * A hashline patch's file headers: `[PATH#TAG]` (or `[PATH]`) alone on a
 * line. Body rows start with `+` and ops with a verb, so a header is never
 * mistaken for either.
 */
const HASHLINE_HEADER = /^\[([^\]\n]+?)(?:#[0-9A-Fa-f]{4})?\]\s*$/gm;

/** Every file an omp hashline `edit` names, in order, each once. */
export function hashlinePaths(input: string): string[] {
  return [...new Set(Array.from(input.matchAll(HASHLINE_HEADER), (match) => match[1].trim()))];
}

/**
 * An omp tool call as the codon log records it. omp adds an intent (`i`) to
 * every call's arguments; the log keeps the call's own. omp's `edit` is one
 * hashline patch (`input`) naming its files in headers, with no path
 * argument: the files it names go in as `file_paths`, which the file tracker
 * reads as it reads an Edit's `file_path`. Other frames pass through as they are.
 */
function forCodonLog(frame: OmpFrame): OmpFrame {
  const message = frame.message as PiAssistantMessage | undefined;
  if (frame.type !== "message_end" || !Array.isArray(message?.content)) return frame;
  const content = message.content.map((block) => {
    if (block.type !== "toolCall" || !block.arguments) return block;
    const { i: _intent, ...args } = block.arguments;
    if (block.name === "edit" && typeof args.input === "string" && !("path" in args)) {
      args.file_paths = hashlinePaths(args.input);
    }
    return { ...block, arguments: args };
  });
  return { ...frame, message: { ...message, content } };
}
