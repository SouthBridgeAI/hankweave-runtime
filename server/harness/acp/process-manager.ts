import fs from "node:fs";
import path from "node:path";
import { RuntimeLock } from "../../runtime-lock.js";
import type { Codon } from "../../types/types.js";
import { IdleTimeoutError, type Logger, toError } from "../../utils.js";
import { applyEnvOverlay, buildEnvOverlay } from "../environment.js";
import {
  DEFAULT_PI_IDLE_TIMEOUT_SECONDS,
  PI_BUSY_TIMEOUT_MS,
  settlesWithin,
} from "../pi/timing.js";
import { BaseProcessManager, type ProcessManager, type SpawnOptions } from "../process-manager.js";
import {
  AcpConnection,
  AcpExitError,
  AcpRpcError,
  agentProblem,
  type InitializeResult,
  initializeParams,
  modelRefusedText,
  type SessionResult,
  sameModel,
  sessionModelVerdict,
  sessionRequest,
} from "./connection.js";
import { type AcpDoor, doorHome } from "./door.js";
import {
  AcpUpdateTranslator,
  type AcpUsage,
  isOverflowText,
  type LogRecord,
  RAW_MESSAGE_METHOD,
  RawSessionState,
  rawRecord,
  type SessionTotals,
  sessionTotals,
  syntheticInit,
} from "./translation.js";

/** How long the agent has to answer initialize and to open (or resume) the session. */
const SETUP_TIMEOUT_MS = 120_000;
/** Grace for each stop phase: the agent's own cancel, stdin closed, SIGTERM. */
const DEFAULT_KILL_GRACE_MS = 5_000;

export interface AcpManagerOptions {
  door: AcpDoor;
  /** The adapter command (resolve.ts), executable first. */
  command: string[];
  executionPath: string;
  agentRootPath: string;
  logger: Logger;
  logPath: string;
  /** Seconds of silence before the attempt is abandoned, when the codon sets none. */
  defaultIdleTimeout?: number;
  killGraceMs?: number;
}

/** How the prompt ended: the agent's answer, its JSON-RPC error, the process gone, or a stop. */
type TurnEnd =
  | { kind: "response"; stopReason: string; usage?: AcpUsage }
  | { kind: "error"; text: string }
  | { kind: "exited"; text: string }
  | { kind: "stopped" };

/** A session open on the agent: its id (the one resumed, or the new one) and the agent's answer. */
interface OpenedSession {
  id: string;
  session: SessionResult;
}

/**
 * Runs a codon on an ACP agent (a door, door.ts): one adapter process per
 * attempt, in the codon's agent root, its state in the door's home inside
 * the execution (`.hankweave/harnesses/<id>`), so a continuation or an
 * exhaustion extension resumes its session (`session/resume`).
 *
 * A raw-message door (Claude Code) has its Agent SDK messages recorded
 * nearly verbatim (translation.ts rawRecord); a plain door has its session
 * updates translated. Either way the attempt ends with one result record
 * and exit: the agent's stop reason, its JSON-RPC error (its message and
 * `data.details`), the process gone (its stderr tail), the idle watchdog,
 * or kill (session/cancel, then stdin closed, SIGTERM, SIGKILL).
 */
export class AcpProcessManager extends BaseProcessManager implements ProcessManager {
  private readonly door: AcpDoor;
  private readonly command: string[];
  private readonly executionPath: string;
  private readonly agentRootPath: string;
  private readonly defaultIdleTimeout: number | undefined;
  private readonly killGraceMs: number;
  private connection: AcpConnection | undefined;
  private unregisterShutdownHook: (() => void) | undefined;
  private runPromise: Promise<void> | undefined;
  private stopPrompt: (() => void) | undefined;
  private killed = false;
  private stopped = false;
  private sessionId: string | undefined;
  /** The model value the session was asked for (door.modelValue). */
  private model = "";
  private readonly translator = new AcpUpdateTranslator();
  private lastActivity = Date.now();
  /** Per attempt, for a raw-message door: what the agent's own messages already recorded. */
  private initRecorded = false;
  private initChecked = false;
  private rawResult: "none" | "success" | "error" = "none";
  /** Set when the agent's init named another model: the attempt fails with it. */
  private modelMismatch: string | undefined;
  /** What this codon's raw messages have said (extensions keep it): billed ids, the cost baseline. */
  private rawState = new RawSessionState();

  constructor(options: AcpManagerOptions) {
    super(options.logger, options.logPath);
    this.door = options.door;
    this.command = options.command;
    this.executionPath = options.executionPath;
    this.agentRootPath = options.agentRootPath;
    this.defaultIdleTimeout = options.defaultIdleTimeout;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  }

  async spawn(
    codon: Codon,
    sessionToResume: string | null,
    options: SpawnOptions,
  ): Promise<string> {
    if (this.connection) throw new Error("Agent session already running");
    const { prompt, systemPrompt, isExtension = false } = options;
    this.openLog(isExtension);
    this.resetForSpawn(isExtension);
    const resumeId =
      isExtension || codon.continuationMode === "continue-previous" ? sessionToResume : null;
    // A codon that takes up an earlier session pays from where hankweave last saw it.
    if (resumeId && !isExtension) {
      this.rawState.baseline = this.storedTotals(resumeId);
      this.translator.startFrom(resumeId, this.rawState.baseline.cost);
    }
    try {
      await this.start(codon, prompt, systemPrompt, resumeId);
    } catch (error) {
      this.scheduleSetupFailure(toError(error));
    }
    return this.logPath;
  }

  private resetForSpawn(isExtension: boolean): void {
    this.killed = false;
    this.sessionId = undefined;
    this.initRecorded = false;
    this.initChecked = false;
    this.rawResult = "none";
    this.modelMismatch = undefined;
    if (!isExtension) this.rawState = new RawSessionState();
  }

  /** Start the agent, check it, open (or resume) the session, send the prompt. */
  private async start(
    codon: Codon,
    prompt: string,
    systemPrompt: string | null,
    resumeId: string | null,
  ): Promise<void> {
    const { providerId, modelId } = codon.model;
    const env = this.agentEnv(codon);
    this.model = this.door.modelValue(providerId, modelId);

    const connection = this.connect(codon, env);
    await this.initialize(connection);

    const params = sessionRequest(this.door, {
      cwd: this.agentRootPath,
      providerId,
      modelId,
      systemPrompt,
      sessionId: resumeId ?? undefined,
    });
    const { id, session } = await this.openSession(connection, params, resumeId);
    this.sessionId = id;
    this.checkSessionModel(session);
    // A plain door's session is confirmed here; a raw door's init confirms it (or a deferred value).
    this.initChecked = !this.door.rawMessages;
    if (this.stopped) return;
    this.beginRun(connection, codon, prompt, { id, resumeId });
  }

  /** The agent's environment: the codon's overlay and the door's own, its home directories made. */
  private agentEnv(codon: Codon): NodeJS.ProcessEnv {
    const home = doorHome(this.executionPath, this.door.id);
    const doorEnv = this.door.env({
      home,
      providerId: codon.model.providerId,
      autoCompact: codon.autoCompact === true,
    });
    fs.mkdirSync(home, { recursive: true });
    // The door's directories inside its home (its config, its temp) exist before the agent looks.
    for (const value of Object.values(doorEnv)) {
      if (value.startsWith(`${home}${path.sep}`)) fs.mkdirSync(value, { recursive: true });
    }
    return {
      ...applyEnvOverlay(process.env, buildEnvOverlay(codon.env)),
      ...doorEnv,
    };
  }

  /** Spawn the agent process, its notifications and requests routed here. */
  private connect(codon: Codon, env: NodeJS.ProcessEnv): AcpConnection {
    this.logger.log(
      `Starting ${this.door.label} for codon ${codon.id} (model: ${this.model}): ${this.command.join(" ")}`,
    );
    const connection = AcpConnection.spawn({
      command: this.command,
      cwd: this.agentRootPath,
      env,
      onNotification: (method, params) => this.onNotification(method, params),
      onRequest: (method, params) => this.onAgentRequest(method, params),
    });
    this.connection = connection;
    return connection;
  }

  /** Initialize the agent; throws when hankweave can't run it. */
  private async initialize(connection: AcpConnection): Promise<void> {
    const init = await connection.request<InitializeResult>(
      "initialize",
      initializeParams(),
      SETUP_TIMEOUT_MS,
    );
    const problem = agentProblem(this.door, init);
    if (problem) throw new Error(problem);
  }

  /** Resume the session asked for, or open a new one: its id and the agent's answer. */
  private async openSession(
    connection: AcpConnection,
    params: Record<string, unknown>,
    resumeId: string | null,
  ): Promise<OpenedSession> {
    if (resumeId) return this.resumeSession(connection, params, resumeId);
    const session = await connection.request<SessionResult>(
      "session/new",
      params,
      SETUP_TIMEOUT_MS,
    );
    if (typeof session?.sessionId !== "string") {
      throw new Error(`${this.door.label} opened a session without an id`);
    }
    return { id: session.sessionId, session };
  }

  private async resumeSession(
    connection: AcpConnection,
    params: Record<string, unknown>,
    resumeId: string,
  ): Promise<OpenedSession> {
    try {
      const session = await connection.request<SessionResult>(
        "session/resume",
        params,
        SETUP_TIMEOUT_MS,
      );
      return { id: resumeId, session };
    } catch (error) {
      // A continuation without its history would "succeed" on a blank
      // conversation: a session asked for and not resumed fails the codon.
      throw new Error(
        `Agent session ${resumeId} couldn't be resumed (${toError(error).message}). ` +
          "Refusing to start a fresh session for a continuation.",
      );
    }
  }

  /** Throws when the session refused the model asked for. */
  private checkSessionModel(session: SessionResult): void {
    const verdict = sessionModelVerdict(this.door, this.model, session);
    if (verdict.kind === "refused") {
      throw new Error(modelRefusedText(this.door, this.model, verdict.current, verdict.offered));
    }
  }

  /** The session is open: guard the process on shutdown and run the prompt. */
  private beginRun(
    connection: AcpConnection,
    codon: Codon,
    prompt: string,
    session: { id: string; resumeId: string | null },
  ): void {
    this.unregisterShutdownHook = RuntimeLock.registerShutdownHook(() =>
      connection.signal("SIGKILL"),
    );
    this.logger.log(
      `${this.door.label} session ${session.id} (resume: ${session.resumeId ?? "none"})`,
    );
    this.translator.begin(session.id, this.model);
    if (!this.door.rawMessages) this.recordInit();
    const idleTimeout =
      codon.shimIdleTimeout ?? this.defaultIdleTimeout ?? DEFAULT_PI_IDLE_TIMEOUT_SECONDS;
    this.runPromise = this.runPrompt(prompt, idleTimeout).catch((error) =>
      this.handleRunFailure(error),
    );
  }

  private recordInit(): void {
    this.initRecorded = true;
    this.emitMessage(
      syntheticInit({
        sessionId: this.sessionId ?? "unknown",
        cwd: this.agentRootPath,
        model: this.model,
        apiKeySource: this.door.id,
      }),
    );
  }

  /** Any notification is activity; session updates and raw messages go to the log. */
  private onNotification(method: string, params: unknown): void {
    this.lastActivity = Date.now();
    if (this.stopped || !params || typeof params !== "object") return;
    if (method === "session/update") {
      this.onSessionUpdate(params);
    } else if (method === RAW_MESSAGE_METHOD && this.door.rawMessages && this.sessionId) {
      this.onRawMessage("message" in params ? params.message : undefined);
    }
  }

  /** A session/update notification, translated; a plain door's records go to the log. */
  private onSessionUpdate(params: object): void {
    try {
      const records = this.translator.observe("update" in params ? params.update : undefined);
      if (!this.door.rawMessages) for (const record of records) this.emitMessage(record);
    } catch (error) {
      this.logger.log(`ACP update translation failed: ${toError(error).message}`, "error");
    }
  }

  /** A raw Agent SDK message: recorded as the log keeps it, init checked for the model. */
  private onRawMessage(message: unknown): void {
    const record = rawRecord(message, this.rawState);
    if (!record) return;
    if (record.type === "system" && record.subtype === "init") {
      this.initRecorded = true;
      this.checkInitModel(record);
    } else if (!this.initRecorded) {
      // The agent sent no init before its first message: say whose session this is.
      this.recordInit();
    }
    if (record.type === "result") {
      this.rawResult =
        record.subtype === "success" && record.is_error !== true ? "success" : "error";
      if (this.rawState.lastTotals) this.storeTotals(this.rawState.lastTotals);
    }
    this.emitMessage(record);
  }

  /**
   * Claude Code's results count the whole session, and on resume it doesn't
   * say what the session had cost: hankweave keeps each session's last
   * reported totals in the door's home, the baseline of the next codon that
   * resumes it (RawSessionState).
   */
  private totalsFile(sessionId: string): string | undefined {
    if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return undefined;
    return path.join(doorHome(this.executionPath, this.door.id), "sessions", `${sessionId}.json`);
  }

  private storedTotals(sessionId: string): SessionTotals {
    const file = this.totalsFile(sessionId);
    try {
      if (file && fs.existsSync(file))
        return sessionTotals(JSON.parse(fs.readFileSync(file, "utf-8")));
    } catch (error) {
      this.logger.log(
        `Couldn't read session ${sessionId}'s cost record: ${toError(error).message}`,
        "error",
      );
    }
    return sessionTotals(undefined);
  }

  private storeTotals(totals: SessionTotals): void {
    const file = this.sessionId ? this.totalsFile(this.sessionId) : undefined;
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({ total_cost_usd: totals.cost, modelUsage: totals.modelUsage }),
      );
    } catch (error) {
      this.logger.log(
        `Couldn't keep session ${this.sessionId}'s cost record: ${toError(error).message}`,
        "error",
      );
    }
  }

  /** The first raw init names the model Claude Code runs: another one fails the attempt. */
  private checkInitModel(init: LogRecord): void {
    if (this.initChecked) return;
    this.initChecked = true;
    const ran = typeof init.model === "string" ? init.model : "";
    if (sameModel(this.model, ran)) return;
    this.modelMismatch = modelRefusedText(this.door, this.model, ran);
    this.logger.log(`[runPrompt] ${this.modelMismatch}`, "error");
    this.connection?.notify("session/cancel", { sessionId: this.sessionId });
  }

  /** Nobody is there to answer: every permission is granted, anything else is refused. */
  private onAgentRequest(method: string, params: unknown): unknown {
    if (method === "session/request_permission") return permissionAnswer(params);
    throw new AcpRpcError(method, -32601, `hankweave does not implement ${method}`, undefined);
  }

  /** Send the prompt and wait for the turn to end, under the idle watchdog. */
  private async runPrompt(prompt: string, idleTimeoutSec: number): Promise<void> {
    const stopped = Promise.withResolvers<TurnEnd>();
    this.stopPrompt = () => stopped.resolve({ kind: "stopped" });
    const stopPrompt = this.stopPrompt;
    const watchdog = this.watchdog(idleTimeoutSec);
    try {
      const ended = await Promise.race([this.prompt(prompt), watchdog.expired, stopped.promise]);
      if (this.stopped) return;
      await this.endAttempt(ended);
    } catch (error) {
      if (this.stopped) return;
      if (error instanceof IdleTimeoutError) {
        this.logger.log(`[runPrompt] ${error.message}`, "error");
        this.connection?.notify("session/cancel", { sessionId: this.sessionId });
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

  private async prompt(text: string): Promise<TurnEnd> {
    const connection = this.connection;
    if (!connection) return { kind: "exited", text: "The agent isn't running" };
    try {
      const response = await connection.request<{ stopReason?: unknown; usage?: AcpUsage }>(
        "session/prompt",
        { sessionId: this.sessionId, prompt: [{ type: "text", text }] },
      );
      return {
        kind: "response",
        stopReason: typeof response?.stopReason === "string" ? response.stopReason : "end_turn",
        usage: response?.usage,
      };
    } catch (error) {
      if (error instanceof AcpRpcError) return { kind: "error", text: error.message };
      if (error instanceof AcpExitError) return { kind: "exited", text: error.message };
      throw error;
    }
  }

  /**
   * Watch the turn for silence: past the idle limit, or while a tool call is
   * open max(limit, pi's busy floor), `expired` rejects. Agents send nothing
   * while a quiet tool runs, so an open tool call counts as busy.
   */
  private watchdog(idleTimeoutSec: number): { expired: Promise<never>; stop(): void } {
    this.lastActivity = Date.now();
    const { promise: expired, reject } = Promise.withResolvers<never>();
    if (!idleTimeoutSec) return { expired, stop: () => {} };
    const idleMs = idleTimeoutSec * 1000;
    // Not unref'd: during pure silence it is the only live timer (see AttemptLedger.watchdog).
    const timer = setInterval(() => {
      const limitMs =
        this.translator.openTools() > 0 ? Math.max(idleMs, PI_BUSY_TIMEOUT_MS) : idleMs;
      if (Date.now() - this.lastActivity > limitMs) reject(new IdleTimeoutError(limitMs));
    }, 1000);
    return { expired, stop: () => clearInterval(timer) };
  }

  /** Record the attempt's result from how the turn ended, then end the attempt. */
  private async endAttempt(ended: TurnEnd): Promise<void> {
    this.closeTurn(ended);
    const failure = this.failureText(ended);
    if (failure !== undefined) {
      this.logger.log(`[runPrompt] ${this.door.label} turn failed: ${failure}`, "error");
    }
    // The agent recorded its own result (a raw door): it is the attempt's,
    // unless the agent ran another model, which only hankweave's result says.
    if (this.rawResult !== "none" && this.modelMismatch === undefined) {
      await this.finishAttempt(this.rawResult === "success" && failure === undefined ? 0 : 1);
      return;
    }
    await this.emitResult(failure !== undefined, failure);
    await this.finishAttempt(failure === undefined ? 0 : 1);
  }

  /** Flush a plain door's pending records and close the turn's usage. */
  private closeTurn(ended: TurnEnd): void {
    if (!this.door.rawMessages) {
      for (const record of this.translator.flush()) this.emitMessage(record);
    }
    if (ended.kind === "response") this.translator.endTurn(ended.usage);
  }

  /** Why the turn failed, or undefined when it ended normally. */
  private failureText(ended: TurnEnd): string | undefined {
    if (this.modelMismatch) return this.modelMismatch;
    switch (ended.kind) {
      case "response":
        return this.stopReasonFailure(ended.stopReason);
      case "error":
        return ended.text || `${this.door.label} answered the prompt with an error`;
      case "exited":
        return this.killed
          ? "Cancelled: the codon was stopped"
          : `${this.door.label} stopped before the turn ended. ${ended.text}`;
      case "stopped":
        return "Cancelled: the codon was stopped";
    }
  }

  /** Why a turn the agent answered failed, from its stop reason; undefined when it didn't. */
  private stopReasonFailure(stopReason: string): string | undefined {
    if (stopReason === "end_turn" || stopReason === "max_tokens") return undefined;
    if (stopReason === "cancelled") {
      return this.killed ? "Cancelled: the codon was stopped" : "The agent cancelled the turn";
    }
    return `${this.door.label} ended the turn: ${stopReason}`;
  }

  /** A failure before the prompt ran (no agent, a refused session) ends the attempt as an error result. */
  private scheduleSetupFailure(error: Error): void {
    this.logger.log(`${this.door.label} session setup failed: ${error.message}`, "error");
    this.connection?.signal("SIGKILL");
    // After spawn resolves: the caller subscribes and sees the failure as an attempt's end.
    const { promise: later, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    this.runPromise = later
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
    this.logger.log(`${this.door.label} attempt failed: ${failure.message}`, "error");
    this.connection?.signal("SIGKILL");
    this.cleanup();
    this.emit("error", failure);
  }

  private async finishAttempt(exitCode: number): Promise<void> {
    await this.connection?.shutdown(this.killGraceMs);
    await this.finishLog();
    if (this.stopped) return;
    this.cleanup();
    this.emitExit(exitCode);
  }

  private emitResult(isError: boolean, errorText?: string): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.door.rawMessages && !this.initRecorded && this.sessionId) this.recordInit();
    this.storeReportedCost();
    return this.recordMessage(
      this.translator.result({
        isError,
        errorText,
        contextOverflow: isError && errorText ? isOverflowText(errorText) : undefined,
      }),
    );
  }

  /** A plain door's session cost, as the agent reported it, kept for the next codon that resumes it. */
  private storeReportedCost(): void {
    const reported = this.sessionId ? this.translator.sessionCost(this.sessionId) : undefined;
    if (!this.door.rawMessages && reported !== undefined) {
      this.storeTotals({ cost: reported, modelUsage: {} });
    }
  }

  private emitMessage(message: LogRecord): void {
    if (this.stopped) return;
    void this.recordMessage(message).catch(() =>
      this.connection?.notify("session/cancel", { sessionId: this.sessionId }),
    );
  }

  async kill(): Promise<void> {
    const attempt = this.runPromise;
    if (!attempt || this.killed || this.stopped) return;
    this.killed = true;
    this.connection?.notify("session/cancel", { sessionId: this.sessionId });
    if (await settlesWithin(attempt, this.killGraceMs)) return;
    if (this.stopped) return;
    // The agent didn't end the turn: stop waiting on it; runPrompt records the killed result.
    this.connection?.closeStdin();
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
    this.connection?.signal("SIGKILL");
    this.cleanup();
  }

  override async dispose(): Promise<void> {
    this.stopped = true;
    this.killed = true;
    this.stopPrompt?.();
    this.connection?.signal("SIGTERM");
    this.cleanup();
    await super.dispose();
  }

  private cleanup(): void {
    this.unregisterShutdownHook?.();
    this.unregisterShutdownHook = undefined;
    // Settle every request still waiting on the agent: a forceKill before it
    // answered the prompt would otherwise strand runPrompt before its finally.
    this.connection?.abandon(new Error("The ACP attempt ended before the agent answered"));
    this.connection = undefined;
    this.runPromise = undefined;
  }

  isRunning(): boolean {
    return this.connection !== undefined && !this.killed;
  }
}

/** The answer to a permission request: an "allow" option (always, when offered), else cancelled. */
function permissionAnswer(params: unknown): unknown {
  const options =
    params && typeof params === "object" && "options" in params && Array.isArray(params.options)
      ? params.options
      : [];
  const chosen: unknown =
    options.find((option) => optionKind(option) === "allow_always") ??
    options.find((option) => optionKind(option).startsWith("allow_"));
  if (chosen && typeof chosen === "object" && "optionId" in chosen) {
    return { outcome: { outcome: "selected", optionId: chosen.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

function optionKind(option: unknown): string {
  return option && typeof option === "object" && "kind" in option ? String(option.kind) : "";
}
