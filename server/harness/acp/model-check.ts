import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  HarnessCheckOptions,
  HarnessCheckResult,
  HarnessCheckStep,
  HarnessModelCheck,
} from "../../llm/index.js";
import { CLAUDE_CODE_HARNESS } from "../../provider-ids.js";
import { toError } from "../../utils.js";
import {
  AcpConnection,
  agentProblem,
  hasSessionCapability,
  type InitializeResult,
  initializeParams,
  modelRefusedText,
  type SessionResult,
  sessionModelVerdict,
  sessionRequest,
} from "./connection.js";
import { type AcpDoor, signInSentence } from "./door.js";
import { missingDoorMessage, type ResolvedCommand, resolveDoorCommand } from "./resolve.js";
import { spawnCommand } from "./spawn-command.js";
import { testedDoor } from "./tested.js";

/** Bound on each question to the agent: starting it, opening a session, its auth status. */
const CHECK_TIMEOUT_MS = 60_000;
/** How long to wait for an `auth/status_update` push from an agent with no `auth/status`. */
const AUTH_PUSH_WAIT_MS = 2_000;
const SHUTDOWN_GRACE_MS = 2_000;

/** `auth/status` (and `auth/status_update`): ACP's auth state. */
type AuthState = "authenticated" | "unauthenticated" | "unknown" | (string & {});

interface AgentVersions {
  adapter?: { name: string; version: string };
  agent?: string;
}

type FailureKind = "unknown-model" | "no-credentials" | "unreachable" | "harness-unavailable";

/** The agent's auth state, as `auth/status` answers or an `auth/status_update` push says. */
class AuthWatch {
  state: AuthState | undefined;
  private readonly pushed = Promise.withResolvers<void>();

  readonly onNotification = (method: string, params: unknown): void => {
    if (method !== "auth/status_update") return;
    const state =
      params && typeof params === "object" && "state" in params ? params.state : undefined;
    if (typeof state === "string") {
      this.state = state;
      this.pushed.resolve();
    }
  };

  /** Wait up to `ms` for an `auth/status_update` push. */
  async waitForPush(ms: number): Promise<void> {
    const timer = setTimeout(this.pushed.resolve, ms);
    await this.pushed.promise;
    clearTimeout(timer);
  }
}

/** One check in flight: its agent, the steps so far, and what it asks about. */
interface CheckRun {
  connection: AcpConnection;
  steps: HarnessCheckStep[];
  auth: AuthWatch;
  command: readonly string[];
  agentEnv: NodeJS.ProcessEnv;
  cwd: string;
  provider: string;
  modelId: string;
}

/** Record a failed step and the check's failure. */
function fail(
  steps: HarnessCheckStep[],
  kind: FailureKind,
  name: string,
  message: string,
  candidates: string[] = [],
): HarnessCheckResult {
  steps.push({ name, passed: false, message });
  return { ok: false, kind, message, candidates, steps };
}

/**
 * A door's answer to "can you run provider/model here?" (spec 73, "Model
 * checks"), spending nothing: the adapter command resolves; `initialize`
 * names the right agent, ACP 1 and the session capabilities hankweave
 * needs; for Claude Code, `--cli --version` against the last-tested
 * version (a warning, not a failure); `session/new` takes the model; and the
 * agent's own auth status is `authenticated`. It never prompts, so it can't
 * prove a key valid, only present.
 */
export class AcpModelCheck implements HarnessModelCheck {
  readonly harness: string;
  readonly label: string;
  private readonly cache = new Map<string, Promise<HarnessCheckResult>>();
  private versions: AgentVersions = {};

  constructor(private readonly door: AcpDoor) {
    this.harness = door.id;
    this.label = door.label;
  }

  providers(): readonly string[] {
    return this.door.providers;
  }

  runs(provider: string): boolean {
    return this.door.providers.includes(provider);
  }

  check(
    provider: string,
    modelId: string,
    env: NodeJS.ProcessEnv,
    _opts: HarnessCheckOptions,
  ): Promise<HarnessCheckResult> {
    const resolved = resolveDoorCommand(this.door, env);
    if (!resolved) {
      return Promise.resolve({
        ok: false,
        kind: "harness-unavailable",
        message: missingDoorMessage(this.door),
        candidates: [],
        steps: [{ name: "adapter_command", passed: false, message: missingDoorMessage(this.door) }],
      });
    }
    const key = cacheKey(resolved.command, provider, modelId, env);
    let result = this.cache.get(key);
    if (!result) {
      result = this.run(resolved, provider, modelId, env);
      this.cache.set(key, result);
    }
    return result;
  }

  info() {
    return {
      shim: this.versions.adapter ?? {
        name: this.door.adapterPackage ?? this.door.id,
        version: "unknown",
      },
      agent: { name: this.door.label, version: this.versions.agent ?? "unknown" },
    };
  }

  private async run(
    resolved: ResolvedCommand,
    provider: string,
    modelId: string,
    env: NodeJS.ProcessEnv,
  ): Promise<HarnessCheckResult> {
    const steps: HarnessCheckStep[] = [
      {
        name: "adapter_command",
        passed: true,
        message: `${resolved.command.join(" ")} (from ${resolved.source})${this.installedNote(resolved)}`,
      },
    ];

    // A throwaway home: the agent's state stays out of the user's own (~/.claude).
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), `hankweave-${this.door.id}-check-`));
    const home = path.join(scratch, "home");
    const cwd = path.join(scratch, "agentRoot");
    fs.mkdirSync(cwd, { recursive: true });
    const agentEnv = this.agentEnv(env, home, provider);

    const auth = new AuthWatch();
    const connection = AcpConnection.spawn({
      command: resolved.command,
      cwd,
      env: agentEnv,
      onNotification: auth.onNotification,
    });
    try {
      return await this.probe({
        connection,
        steps,
        auth,
        command: resolved.command,
        agentEnv,
        cwd,
        provider,
        modelId,
      });
    } finally {
      await connection.shutdown(SHUTDOWN_GRACE_MS);
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** The caller's environment plus the door's, its home directories created. */
  private agentEnv(env: NodeJS.ProcessEnv, home: string, provider: string): NodeJS.ProcessEnv {
    const doorEnv = this.door.env({ home, providerId: provider, autoCompact: false });
    for (const value of Object.values(doorEnv)) {
      if (value.startsWith(`${home}${path.sep}`)) fs.mkdirSync(value, { recursive: true });
    }
    return { ...env, ...doorEnv };
  }

  /** The questions in order: initialize, agent version, session/new and its model, auth. */
  private async probe(check: CheckRun): Promise<HarnessCheckResult> {
    const { connection, steps, provider } = check;
    const init = await this.initialize(connection);
    if (typeof init === "string") return fail(steps, "harness-unavailable", "initialize", init);
    steps.push({ name: "initialize", passed: true, message: this.adapterNote(init) });

    if (this.door.id === CLAUDE_CODE_HARNESS) {
      steps.push(await this.agentVersionStep(check.command, check.agentEnv));
    }

    const model = this.door.modelValue(provider, check.modelId);
    const session = await this.openSession(check, model);
    if (typeof session === "string") return fail(steps, "harness-unavailable", "session", session);
    const verdict = sessionModelVerdict(this.door, model, session);
    if (verdict.kind === "refused") return this.refusedModel(check, init, model, verdict);
    steps.push({ name: "model", passed: true, message: modelNote(verdict.kind, model) });

    const authFailure = await this.authStep(check, init);
    if (authFailure) return authFailure;

    if (hasSessionCapability(init, "close") && typeof session.sessionId === "string") {
      await connection
        .request("session/close", { sessionId: session.sessionId }, CHECK_TIMEOUT_MS)
        .catch(() => {});
    }
    return { ok: true, evidence: `${this.door.label} session/new`, steps };
  }

  /**
   * A session that didn't take an offered model. With a rejected key or
   * token Claude Code can't list its models and keeps the session on
   * 'default': then it is a sign-in problem, not a name one, and the auth
   * state says which kind. Otherwise the model is unknown, with the offered
   * ones as suggestions.
   */
  private async refusedModel(
    check: CheckRun,
    init: InitializeResult,
    model: string,
    verdict: { current: string; offered: string[] },
  ): Promise<HarnessCheckResult> {
    const keptDefault = verdict.current === "default" && verdict.offered.includes(model);
    if (this.door.id === CLAUDE_CODE_HARNESS && keptDefault) {
      const notSignedIn = await this.authStep(check, init);
      return (
        notSignedIn ??
        fail(check.steps, "no-credentials", "credentials", this.refusedCredentialsMessage(model))
      );
    }
    return fail(
      check.steps,
      "unknown-model",
      "model",
      modelRefusedText(this.door, model, verdict.current, verdict.offered),
      verdict.offered
        .filter((value) => value !== "default")
        .map((value) => `${check.provider}/${value}`),
    );
  }

  /** The agent's `initialize` answer, or why it isn't the agent hankweave needs. */
  private async initialize(connection: AcpConnection): Promise<InitializeResult | string> {
    let init: InitializeResult;
    try {
      init = await connection.request<InitializeResult>(
        "initialize",
        initializeParams(),
        CHECK_TIMEOUT_MS,
      );
    } catch (error) {
      return `${this.door.label} didn't start: ${toError(error).message}`;
    }
    return agentProblem(this.door, init) || init;
  }

  /** A `session/new` for the model, or why the agent refused one. */
  private async openSession(check: CheckRun, model: string): Promise<SessionResult | string> {
    try {
      return await check.connection.request<SessionResult>(
        "session/new",
        sessionRequest(this.door, {
          cwd: check.cwd,
          providerId: check.provider,
          modelId: check.modelId,
        }),
        CHECK_TIMEOUT_MS,
      );
    } catch (error) {
      return `${this.door.label} refused a session for '${model}': ${toError(error).message}`;
    }
  }

  /** The auth step: the agent's own auth state, when it reports one, must be `authenticated`. */
  private async authStep(
    check: CheckRun,
    init: InitializeResult,
  ): Promise<HarnessCheckResult | undefined> {
    const answersStatus = Boolean(init.agentCapabilities?.auth?.status);
    const unreachable = await this.settleAuthState(check, answersStatus);
    if (unreachable) return fail(check.steps, "unreachable", "auth", unreachable);
    const state = check.auth.state;
    const reportsAuth = answersStatus || state !== undefined;
    if (reportsAuth && state !== "authenticated") {
      return fail(
        check.steps,
        "no-credentials",
        "auth",
        this.noCredentialsMessage(check.provider, state),
      );
    }
    check.steps.push({
      name: "auth",
      passed: true,
      message: reportsAuth
        ? `${this.door.label} is signed in`
        : `${this.door.label} reports no auth status; credentials are checked on the first prompt`,
    });
    return undefined;
  }

  /**
   * Ask `auth/status` when the agent answers it, else wait briefly for a
   * push; returns why the agent couldn't say, if it couldn't.
   */
  private async settleAuthState(
    check: CheckRun,
    answersStatus: boolean,
  ): Promise<string | undefined> {
    if (!answersStatus) {
      if (check.auth.state === undefined) await check.auth.waitForPush(AUTH_PUSH_WAIT_MS);
      return undefined;
    }
    try {
      const status = await check.connection.request<{ state?: unknown }>(
        "auth/status",
        {},
        CHECK_TIMEOUT_MS,
      );
      if (typeof status?.state === "string") check.auth.state = status.state;
      return undefined;
    } catch (error) {
      return `${this.door.label} didn't say whether it is signed in: ${toError(error).message}`;
    }
  }

  private installedNote(resolved: ResolvedCommand): string {
    const tested = testedDoor(this.door.id)?.adapter.version;
    if (!resolved.installedVersion) return "";
    return resolved.installedVersion === tested || !tested
      ? `, version ${resolved.installedVersion}`
      : `, version ${resolved.installedVersion} (last tested: ${tested})`;
  }

  /** The adapter's name and version, against the last-tested one. */
  private adapterNote(init: InitializeResult): string {
    const name = typeof init.agentInfo?.name === "string" ? init.agentInfo.name : this.door.id;
    const version =
      typeof init.agentInfo?.version === "string" ? init.agentInfo.version : "unknown";
    this.versions.adapter = { name, version };
    const tested = testedDoor(this.door.id)?.adapter.version;
    const drift = tested && version !== tested ? `; warning: hankweave last tested ${tested}` : "";
    return `${name} ${version}, ACP ${String(init.protocolVersion)}${drift}`;
  }

  /**
   * Claude Code's version (`<adapter> --cli --version`, which runs the CLI
   * the adapter would: CLAUDE_CODE_EXECUTABLE, else its bundled one)
   * against the last-tested version. Never a failure: a differing version
   * is worth knowing, not refusing.
   */
  private async agentVersionStep(
    command: readonly string[],
    env: NodeJS.ProcessEnv,
  ): Promise<HarnessCheckStep> {
    const tested = testedDoor(this.door.id)?.agent.version;
    const [bin, ...args] = command;
    const stdout = await runVersionProbe(bin ?? "", [...args, "--cli", "--version"], env);
    const version = /(\d+\.\d+\.\d+)\s*\(Claude Code\)/.exec(stdout)?.[1];
    if (!version) {
      return {
        name: "agent_version",
        passed: true,
        message: `warning: couldn't read Claude Code's version from '${command.join(" ")} --cli --version'`,
      };
    }
    this.versions.agent = version;
    return {
      name: "agent_version",
      passed: true,
      message:
        tested && version !== tested
          ? `Claude Code ${version}; warning: hankweave last tested ${tested}`
          : `Claude Code ${version}`,
    };
  }

  /** Where credentials come from, without reading any. */
  private noCredentialsMessage(provider: string, state: AuthState | undefined): string {
    const said = `${this.door.label} reports it is not signed in (auth status: ${state ?? "none"})`;
    const help = signInSentence(this.door);
    return help ? `${said}. ${help}` : `${said}, so it can't run '${provider}' models.`;
  }

  /** A session that kept 'default' although the agent offers the model and says it is signed in. */
  private refusedCredentialsMessage(model: string): string {
    const help = signInSentence(this.door);
    return (
      `${this.door.label} has credentials but kept its 'default' model instead of taking ` +
      `'${model}', which it offers: it does that when its API key or token is rejected (or the ` +
      `account can't use '${model}'). Check the key or token.${help ? ` ${help}` : ""}`
    );
  }
}

function modelNote(kind: "taken" | "deferred" | "absent", model: string): string {
  switch (kind) {
    case "taken":
      return `the session took '${model}'`;
    case "deferred":
      return `'${model}' isn't among the offered models; it is passed in _meta and confirmed by the session's init`;
    case "absent":
      return `the agent offers no model option; '${model}' can't be confirmed before the first prompt`;
  }
}

/**
 * One entry per command, model and environment. The environment is hashed
 * in memory (never stored or logged), so a changed key or login source
 * asks again.
 */
function cacheKey(
  command: readonly string[],
  provider: string,
  modelId: string,
  env: NodeJS.ProcessEnv,
): string {
  const hash = createHash("sha256");
  for (const name of Object.keys(env).sort()) hash.update(`${name}=${env[name] ?? ""}\0`);
  return JSON.stringify([command, provider, modelId, hash.digest("hex")]);
}

/** Run `<adapter> --cli --version` via `spawnCommand` so Windows `.cmd` shims and Bun fallbacks work. */
function runVersionProbe(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>();
  const cmd = spawnCommand(bin, args, process.platform, process.env.ComSpec, env);
  let stdout = "";
  let settled = false;
  const finish = (output: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(output);
  };
  const child = spawn(cmd.file, cmd.args, {
    env: cmd.env ?? env,
    stdio: ["ignore", "pipe", "ignore"],
    windowsVerbatimArguments: cmd.windowsVerbatimArguments,
    windowsHide: true,
  });
  const timer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
    finish("");
  }, CHECK_TIMEOUT_MS);
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf-8");
  });
  child.on("error", () => finish(""));
  child.on("close", (code) => finish(code === 0 ? stdout : ""));
  return promise;
}
