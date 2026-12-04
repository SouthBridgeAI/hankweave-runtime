import fs from "node:fs";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { setBedrockProviderModule } from "@earendil-works/pi-ai/api/bedrock-converse-stream.lazy";
import { bedrockProviderModule } from "@earendil-works/pi-ai/bedrock-provider";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import {
  type AgentSession,
  type BashSpawnContext,
  createAgentSession,
  createBashToolDefinition,
  DEFAULT_COMPACTION_SETTINGS,
  DefaultResourceLoader,
  type ModelRuntime,
  VERSION as PI_SDK_VERSION,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { effortBase, type HarnessCheckResult, type HarnessCheckStep } from "../../llm/index.js";
import { isModelCatalogOffline } from "../../model-catalog-settings.js";
import { pricingProviderId } from "../../provider-ids.js";
import { RuntimeLock } from "../../runtime-lock.js";
import type { Codon, RunnerSelfTestResult } from "../../types/types.js";
import { IdleTimeoutError, type Logger, toError } from "../../utils.js";
import { AttemptLedger } from "../attempt-ledger.js";
import { applyEnvOverlay, buildEnvOverlay, type EnvOverlay } from "../environment.js";
import { BaseProcessManager, type ProcessManager, type SpawnOptions } from "../process-manager.js";
import { configureModelRuntime, piNoCredentialsMessage } from "./auth.js";
import { freezePiModelsStore, injectPiModel, refreshPiProvider } from "./model-catalog.js";
import { toPiTarget } from "./provider-ids.js";
import { DEFAULT_PI_IDLE_TIMEOUT_SECONDS, settlesWithin } from "./timing.js";
import { makeSystemInit, normalizeToolName } from "./translation.js";

// Register pi's OAuth flows statically. pi-ai's lazyOAuth loaders import each
// flow module through a VARIABLE dynamic-import specifier — deliberately
// opaque to bundlers — so inside the compiled single-file binary
// (`bun build --compile`) the specifier resolves next to the bundle, the flow
// module doesn't exist, and every OAuth-authenticated provider request (e.g.
// openai-codex on a ChatGPT subscription) dies with "OAuth auth derivation
// failed". Static registration embeds the flows in every build shape; with
// node_modules present it is a no-op difference (same modules, loaded eagerly).
registerBunOAuthFlows();

// Same trap, Bedrock edition: pi-ai loads its amazon-bedrock implementation
// through the identical variable-specifier lazy import (to keep the Node-only
// AWS SDK out of browser bundles), so in the compiled binary every
// amazon-bedrock/* request would fail to load its provider while source runs
// work. pi-ai ships the "./bedrock-provider" subpath exactly for this —
// register the statically imported module; with node_modules present the
// override is the same module the lazy path would load.
setBedrockProviderModule(bedrockProviderModule);

/**
 * Shared version for the startup banner and self-test. Pi reads its
 * version from package.json, which is absent in compiled binaries, so builds
 * stamp the installed version in instead.
 */
export const PI_VERSION =
  typeof BUILD_PI_VERSION !== "undefined" ? BUILD_PI_VERSION : PI_SDK_VERSION;

/** Pi tools the in-process session is allowed to use. */
const PI_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

/** Grace period for each cancellation phase: cooperative abort, then recording finalization. */
const DEFAULT_KILL_GRACE_MS = 5_000;

/**
 * Split a pi target ("<provider>/<model>", as produced by toPiTarget) into
 * its parts. The model part may itself contain slashes (openrouter routes).
 */
function splitPiTarget(target: string): { provider: string; modelId: string } {
  const [provider, ...rest] = target.split("/");
  return { provider, modelId: rest.join("/") };
}

/**
 * The exact catalog gate spawn applies to a pi route: direct lookup, then the
 * reasoning-effort fallback. "<id>-high"/"-xhigh" are registry constructs, not
 * catalog ids — resolve the base model and carry the effort as pi's
 * thinkingLevel (the removed codex shim did the same via
 * model_reasoning_effort). Unsuffixed OpenAI models default to high reasoning:
 * pi's default is medium, and migrated hanks expect the shim's high.
 */
export function lookupPiModel(
  runtime: ModelRuntime,
  provider: string,
  modelId: string,
): { model: Model<Api> | undefined; thinkingLevel?: "high" | "xhigh" } {
  let model = runtime.getModel(provider, modelId);
  let thinkingLevel: "high" | "xhigh" | undefined;
  if (!model) {
    const effortMatch = /^(.*)-(xhigh|high)$/.exec(modelId);
    if (effortMatch) {
      const base = runtime.getModel(provider, effortMatch[1]);
      // Only a reasoning model has effort levels: "gpt-4o-xhigh" is not gpt-4o.
      if (base?.reasoning) {
        model = base;
        thinkingLevel = effortMatch[2] as "high" | "xhigh";
      }
    }
  }
  if (!thinkingLevel && provider === "openai") thinkingLevel = "high";
  return { model, thinkingLevel };
}

interface PiModelResolution {
  runtime: ModelRuntime;
  model: Model<Api> | undefined;
  thinkingLevel?: "high" | "xhigh";
  /** Found only after refreshing the provider from pi.dev. */
  refreshed: boolean;
  /** Why pi.dev could not be asked, when the refresh failed. */
  refreshError?: string;
  /** Where pi found the provider's credentials, when requireAuth asked. */
  authSource?: string;
}

/**
 * Configure a runtime and find the route's model: direct lookup, then a
 * bounded pi.dev refresh of the provider on a miss (when online model checks
 * are on). Shared by spawn and checkPiModel so the two can never disagree. A
 * model pi lacks but hankweave's catalog knows was added to this process's
 * pi catalog when it was checked at startup (Models adoption → injectPiModel).
 */
async function resolvePiRuntimeModel(
  env: NodeJS.ProcessEnv,
  provider: string,
  modelId: string,
  options: { network: boolean; timeoutMs?: number; logger?: Logger; requireAuth?: boolean },
): Promise<PiModelResolution> {
  const runtime = await configureModelRuntime(env);
  // Credentials first, as checkPiModel asks them: a provider with none must
  // not wait on a pi.dev refresh before failing.
  let authSource: string | undefined;
  if (options.requireAuth) {
    const auth = await runtime.checkAuth(provider).catch(() => undefined);
    if (!auth) throw new Error(piNoCredentialsMessage(provider));
    authSource = auth.source ?? auth.type;
  }
  const found = lookupPiModel(runtime, provider, modelId);
  if (found.model) return { runtime, ...found, refreshed: false, authSource };
  let refreshError: string | undefined;
  await refreshPiProvider(runtime, provider, modelId, {
    ...options,
    onError: (error) => {
      refreshError = toError(error).message;
    },
  });
  const after = lookupPiModel(runtime, provider, modelId);
  return { runtime, ...after, refreshed: after.model !== undefined, refreshError, authSource };
}

/** Cap a catalog id list for an error message: sorted, first 12, "+N more". */
function formatCatalogSample(ids: readonly string[]): string {
  const sorted = [...ids].sort();
  const shown = sorted.slice(0, 12);
  const rest = sorted.length - shown.length;
  return shown.join(", ") + (rest > 0 ? ` (+${rest} more)` : "");
}

/** Bound a lifecycle wait without retaining its timer after the attempt settles. */

/** Pi's catalog row as harness evidence for pricing and limits. */
function piRow(model: Model<Api>): NonNullable<Extract<HarnessCheckResult, { ok: true }>["row"]> {
  return {
    id: model.id,
    name: model.name,
    cost: {
      input: model.cost.input,
      output: model.cost.output,
      cache_read: model.cost.cacheRead,
      cache_write: model.cost.cacheWrite,
    },
    limit: { context: model.contextWindow, output: model.maxTokens },
    reasoning: model.reasoning,
    input: [...model.input],
  };
}

/**
 * Can Pi run provider/model here, with this environment (spec 72, stage 2)?
 * In order: Pi's runtime starts (class G otherwise); pi has credentials for
 * the provider — env, codon env, or its own auth store (class E); pi's
 * catalog lists the model, after a bounded pi.dev refresh of the provider
 * when online (class C). Used by PiModelCheck at startup and by
 * PiSdkManager.runSelfTest.
 */
export async function checkPiModel(
  provider: string,
  modelId: string,
  env: NodeJS.ProcessEnv,
  options: { network: boolean; timeoutMs?: number; logger?: Logger },
): Promise<HarnessCheckResult> {
  const steps: HarnessCheckStep[] = [
    {
      name: "sdk_installed",
      passed: true,
      message: `Pi coding-agent SDK found (version ${PI_VERSION})`,
    },
  ];
  // This run reads its own copy of pi's hosted catalog from here on.
  freezePiModelsStore(options.logger);
  let runtime: ModelRuntime;
  try {
    runtime = await configureModelRuntime(env);
  } catch (error) {
    const message = `Pi's runtime failed to initialize: ${toError(error).message}`;
    steps.push({ name: "model_runtime", passed: false, message });
    return { ok: false, kind: "harness-unavailable", message, candidates: [], steps };
  }
  steps.push({ name: "model_runtime", passed: true, message: "Pi ModelRuntime initialized" });

  if (!runtime.getProvider(provider)) {
    const known = runtime.getProviders().map((p) => p.id);
    const message = `Pi has no provider '${provider}'. Pi's providers: ${formatCatalogSample(known)}.`;
    steps.push({ name: "authentication", passed: false, message });
    return { ok: false, kind: "unknown-model", message, candidates: [], steps };
  }
  const auth = await runtime.checkAuth(provider).catch(() => undefined);
  if (!auth) {
    const message = piNoCredentialsMessage(provider);
    steps.push({ name: "authentication", passed: false, message });
    return { ok: false, kind: "no-credentials", message, candidates: [], steps };
  }
  steps.push({
    name: "authentication",
    passed: true,
    message: `Credentials for provider '${provider}' via ${auth.source ?? "pi's auth store"}`,
  });

  const target = `${provider}/${modelId}`;
  const resolution = await resolvePiRuntimeModel(env, provider, modelId, options);
  if (!resolution.model && resolution.refreshError) {
    // Class F: Pi's own catalog lacks it and pi.dev could not be asked.
    const message =
      `Could not check '${target}' with Pi: pi.dev did not answer (${resolution.refreshError}). ` +
      "Fix the network, or run with noOnlineModelChecks to validate from cached catalogs only.";
    steps.push({ name: "model_catalog", passed: false, message });
    return { ok: false, kind: "unreachable", message, candidates: [], steps };
  }
  if (!resolution.model) {
    const known = resolution.runtime.getModels(provider).map((m) => m.id);
    const checked =
      options.network && !isModelCatalogOffline()
        ? "its catalog and pi.dev"
        : "its catalog; online model checks are off";
    // Pi's ids go out as candidates; Models ranks the closest into the message.
    const message =
      `Pi has no model '${target}' (checked ${checked}).` +
      " A model newer than Pi's catalog that hankweave's catalog lists (models.dev, or a 'models' block entry for a provider the catalog has) is added to Pi's catalog from its newest sibling.";
    steps.push({ name: "model_catalog", passed: false, message });
    return {
      ok: false,
      kind: "unknown-model",
      message,
      candidates: known.map((id) => `${provider}/${id}`),
      steps,
    };
  }
  const evidence = resolution.refreshed ? "pi.dev" : "pi catalog";
  steps.push({
    name: "model_catalog",
    passed: true,
    message: `Model '${target}' found in pi's catalog${resolution.refreshed ? " after refreshing it from pi.dev" : ""}`,
  });
  return { ok: true, evidence, row: piRow(resolution.model), steps };
}

/** What spawn resolved for a codon before building its pi session. */
interface PiSpawnContext {
  codon: Codon;
  provider: string;
  modelId: string;
  /** The pi routing string, "<provider>/<model>". */
  target: string;
  /** Prepared by the codon runner; appended to pi's own system prompt. */
  systemPrompt: string | null;
  envOverlay: EnvOverlay;
  effectiveEnv: NodeJS.ProcessEnv;
}

/**
 * Whether spawn may re-adopt a model record pi's catalog lacks: only a record
 * the registries or the user vouch for, as at startup. Never for a provider
 * priced under another (openai-codex as openai): startup never adopts those
 * either.
 */
function isAdoptableRecord(model: Codon["model"], provider: string): boolean {
  const confidence = model.provenance?.confidence;
  return (
    (confidence === "registry" || confidence === "user") && pricingProviderId(provider) === provider
  );
}

/**
 * Custom tools registered via customTools replace same-named built-ins in
 * pi's tool registry, so this bash tool (with the codon's effective env
 * overlaid onto pi's shell env — preserving pi's PATH additions) supplants
 * the built-in one. Without it, agent commands run with the server's
 * unmodified process env and never see codon.env / HANKWEAVE_ pass-through.
 * The schema-typed definition doesn't assign to the untyped ToolDefinition
 * customTools expects (render-callback contravariance); the registry only
 * consumes it through the untyped interface.
 */
function createCodonBashTool(cwd: string, envOverlay: EnvOverlay): ToolDefinition {
  return createBashToolDefinition(cwd, {
    spawnHook: (context: BashSpawnContext) => ({
      ...context,
      env: applyEnvOverlay(context.env, envOverlay),
    }),
  }) as unknown as ToolDefinition;
}

/**
 * In-process Pi coding-agent manager — the one built-in runtime. The Pi SDK is
 * a Bun-compatible JS module, so we run it inside the hankweave process
 * instead of spawning a shim child and talking JSONL over pipes. Pi session
 * events are translated to codon-log-schema records (translation.ts), then
 * recorded and delivered directly by BaseProcessManager.
 */
export class PiSdkManager extends BaseProcessManager implements ProcessManager {
  private session: AgentSession | undefined;
  private unsubscribeSession: (() => void) | undefined;
  private unregisterShutdownHook: (() => void) | undefined;
  private killed = false;
  private sessionCleanedUp = false;
  private stopped = false;
  private stopPrompt: (() => void) | undefined;
  private sessionId: string | undefined;
  private runPromise: Promise<void> | undefined;

  /** The attempt's events, verdict, usage and result, kept as the omp manager keeps them. */
  private readonly ledger = new AttemptLedger();

  constructor(
    private executionPath: string,
    private agentRootPath: string,
    logger: Logger,
    logPath: string,
    private defaultShimIdleTimeout?: number,
    private readonly killGraceMs: number = DEFAULT_KILL_GRACE_MS,
  ) {
    super(logger, logPath);
  }

  async spawn(
    codon: Codon,
    sessionToResume: string | null,
    options: SpawnOptions,
  ): Promise<string> {
    if (this.session) {
      throw new Error("Agent session already running");
    }
    const { prompt, systemPrompt, isExtension = false } = options;

    this.openLog(isExtension);
    this.resetForSpawn();

    const resumeId = isExtension ? sessionToResume : this.resumeIdFor(codon, sessionToResume);

    // Effective environment for this codon: HANKWEAVE_ pass-through + codon.env,
    // matching what the removed shim child process inherited.
    const envOverlay = buildEnvOverlay(codon.env);
    const effectiveEnv = applyEnvOverlay(process.env, envOverlay);

    // The resume-session lookup stays a hard throw (unlike the setup failures
    // below): a missing continuation session must fail the codon outright —
    // see makeSessionManager.
    const sessionDir = path.join(this.executionPath, ".hankweave/logs/pi-sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const sessionManager = await this.makeSessionManager(this.agentRootPath, resumeId, sessionDir);

    // Resolve model + credentials for the embedded SDK. Failures from here
    // through session construction are routed through scheduleSetupFailure —
    // the error-result/exit(1) path — instead of thrown, so the codon's
    // onFailure policy applies (a throw from spawn() escalates as a runner
    // initialization exception that bypasses resolveFailurePolicy).
    // The pi routing string ("<provider>/<model>", the identity as written)
    // is derived HERE from the model's real identity —
    // late-bound, never persisted — so routing-rule changes apply to resumed
    // plans too.
    const target = toPiTarget(codon.model.providerId, codon.model.modelId).trim();
    const { provider, modelId } = splitPiTarget(target);
    const context: PiSpawnContext = {
      codon,
      provider,
      modelId,
      target,
      systemPrompt,
      envOverlay,
      effectiveEnv,
    };
    let created: { session: AgentSession; authSource: string };
    try {
      created = await this.createSession(context, sessionManager);
    } catch (error) {
      this.scheduleSetupFailure(toError(error));
      return this.logPath;
    }
    // Disposal may have raced asynchronous session construction.
    if (this.stopped) {
      created.session.dispose();
      return this.logPath;
    }
    this.startSession(created, context, resumeId, prompt);
    return this.logPath;
  }

  /** Reset per-attempt state before a spawn. */
  private resetForSpawn(): void {
    this.killed = false;
    this.sessionCleanedUp = false;
    this.ledger.begin();
  }

  /**
   * Resolve the codon's model and build its pi session. Throws on any setup
   * failure; spawn routes those through scheduleSetupFailure. `authSource`
   * is where pi found the provider's credentials (the init message's
   * apiKeySource).
   */
  private async createSession(
    context: PiSpawnContext,
    sessionManager: SessionManager,
  ): Promise<{ session: AgentSession; authSource: string }> {
    const { codon } = context;
    const {
      runtime: modelRuntime,
      model: resolvedModel,
      thinkingLevel,
      authSource,
    } = await this.resolveSpawnModel(context);
    const resourceLoader = await this.createResourceLoader(context.systemPrompt);
    const bashTool = createCodonBashTool(this.agentRootPath, context.envOverlay);

    // Hermetic per-session settings: pi must NOT read the developer's
    // ~/.pi/agent/settings.json (compaction, retry, steering...) — two
    // machines running the same hank would otherwise behave differently.
    // SettingsManager.inMemory never touches disk. Compaction is gated by
    // the codon's autoCompact field and is OFF by default: the provider's
    // context-overflow error must surface as a stamped error result
    // instead of pi silently rewriting the session mid-run. NEVER use
    // session.setAutoCompactionEnabled() — it persists to the settings
    // file of the pi config dir (the user's real one in production).
    const settingsManager = SettingsManager.inMemory({
      compaction: { ...DEFAULT_COMPACTION_SETTINGS, enabled: codon.autoCompact === true },
    });

    const { session } = await createAgentSession({
      cwd: this.agentRootPath,
      model: resolvedModel,
      tools: PI_TOOLS,
      customTools: [bashTool],
      sessionManager,
      settingsManager,
      modelRuntime,
      resourceLoader,
      ...(thinkingLevel ? { thinkingLevel } : {}),
    });
    return { session, authSource: authSource ?? "none" };
  }

  /**
   * Find the codon's model in a configured runtime, re-adopting a record pi's
   * catalog lacks. Throws "Model not found in runtime catalog" when neither yields it.
   */
  private async resolveSpawnModel(
    context: PiSpawnContext,
  ): Promise<PiModelResolution & { model: Model<Api> }> {
    const { codon, provider, modelId, effectiveEnv } = context;
    const resolveOptions = {
      network: !isModelCatalogOffline(),
      logger: this.logger,
      // Startup confirmed credentials (checkPiModel); asking again here
      // catches a resumed plan whose provider has none in this env.
      requireAuth: true,
    };
    let resolution = await resolvePiRuntimeModel(effectiveEnv, provider, modelId, resolveOptions);
    // A resumed plan's model that was adopted into pi's catalog when its
    // run started lives only in that process's models.json: adopt it again
    // from the persisted record — the base's, unscaled, for an effort
    // variant — with a sibling chosen from pi's own models.
    if (!resolution.model && isAdoptableRecord(codon.model, provider)) {
      const base = effortBase(codon.model);
      const injected = injectPiModel(
        resolution.runtime,
        provider,
        base.modelId,
        base,
        [],
        this.logger,
      );
      if (injected.ok) {
        resolution = await resolvePiRuntimeModel(effectiveEnv, provider, modelId, resolveOptions);
      }
    }
    const { model } = resolution;
    if (!model) {
      throw new Error(
        `Model not found in runtime catalog: ${codon.model.modelId} (provider=${provider}, model=${modelId})`,
      );
    }
    return { ...resolution, model };
  }

  /** A resource loader with every filesystem-discovered resource disabled. */
  private async createResourceLoader(systemPrompt: string | null): Promise<DefaultResourceLoader> {
    // Pi's resource loader needs an agent dir for agent-level config. We disable
    // all filesystem-discovered resources (extensions/skills/prompts/themes), so
    // this just needs to be a valid, isolated directory.
    const agentDir = path.join(this.executionPath, ".hankweave/logs/pi-agent");
    fs.mkdirSync(agentDir, { recursive: true });

    const resourceLoader = new DefaultResourceLoader({
      cwd: this.agentRootPath,
      agentDir,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      ...(systemPrompt ? { appendSystemPrompt: [systemPrompt] } : {}),
    });
    await resourceLoader.reload();
    return resourceLoader;
  }

  /** Adopt a built session: shutdown hook, init message, event stream, prompt run. */
  private startSession(
    { session, authSource }: { session: AgentSession; authSource: string },
    context: PiSpawnContext,
    resumeId: string | null,
    prompt: string,
  ): void {
    const { codon, target } = context;
    this.session = session;
    this.unregisterShutdownHook = RuntimeLock.registerShutdownHook(() => {
      // Pi aborts its active tool signal before its first await. Bash handles
      // that signal by killing the detached process group synchronously on POSIX.
      // Do not call kill()/cleanup(): lease-loss shutdown must not drain protected files.
      this.abortSession();
    });
    this.sessionId = session.sessionId;

    this.logger.log(`Starting in-process agent session for codon ${codon.id} (model: ${target})`);
    this.logger.log(`Working directory: ${this.agentRootPath}`);
    this.logger.log(`Session id: ${this.sessionId} (resume: ${resumeId ?? "none"})`);

    // Record init first so session identity precedes every assistant/result event.
    this.emitMessage(
      makeSystemInit({
        sessionId: this.sessionId ?? "unknown",
        cwd: this.agentRootPath,
        model: target,
        tools: PI_TOOLS.map(normalizeToolName),
        apiKeySource: authSource,
      }),
    );

    this.subscribe(session, target);

    const idleTimeout =
      codon.shimIdleTimeout ?? this.defaultShimIdleTimeout ?? DEFAULT_PI_IDLE_TIMEOUT_SECONDS;
    this.runPromise = this.runPrompt(session, prompt, idleTimeout).catch((error) =>
      this.handleRunFailure(error),
    );
  }

  /**
   * Route a spawn-time setup failure (missing credential, unresolvable model,
   * session construction error) through the same error-result + exit(1) path
   * as in-band pi failures. Throwing out of spawn() instead would surface as a
   * CodonRunner initialization exception, which the runtime records as
   * non-retriable and rethrows without consulting resolveFailurePolicy — so a
   * configured onFailure: "ignore"/"retry" would never apply. Deferred to a
   * macrotask so CodonRunner.run() and the runtime's post-spawn transitions
   * finish before the exit fires (matching how runPrompt failures arrive).
   * The error text is classified from the result record on exit, so e.g. a
   * missing API key still classifies as a permanent auth failure.
   */
  private scheduleSetupFailure(error: Error): void {
    this.logger.log(`Agent session setup failed: ${error.message}`, "error");
    this.runPromise = new Promise<void>((resolve) => setImmediate(resolve))
      .then(async () => {
        if (this.stopped) return;
        await this.emitResult(true, error.message);
        await this.finishAttempt(1);
      })
      .catch((failure) => this.handleRunFailure(failure));
  }

  private async finishAttempt(exitCode: number): Promise<void> {
    this.unsubscribeSession?.();
    this.unsubscribeSession = undefined;
    await this.finishLog();
    if (this.stopped) return;
    this.cleanup();
    this.emitExit(exitCode);
  }

  /**
   * A rejected `session.prompt()` (or a failure while finishing an attempt) is
   * an attempt failure like any other pi surfaces in-band: record it as an
   * error result and end with exit(1), so the exit verdict classifies it and
   * the runtime applies the codon's onFailure policy. Only when the result
   * itself cannot be recorded is the failure the harness's own, reported
   * through `error`.
   */
  private async handleRunFailure(error: unknown): Promise<void> {
    if (this.stopped) return;
    this.unsubscribeSession?.();
    this.unsubscribeSession = undefined;
    this.abortSession();
    const failure = toError(error);
    this.logger.log(`Agent session error: ${failure.message}`, "error");
    try {
      await this.emitResult(true, failure.message);
      await this.finishAttempt(1);
    } catch (recordingError) {
      await this.failAttempt(toError(recordingError));
    }
  }

  /** Harness failure: deliver what was recorded, then report it as fatal. */
  private async failAttempt(error: Error): Promise<void> {
    let failure = error;
    try {
      await this.finishLog();
    } catch (recordingError) {
      failure = toError(recordingError);
    }
    if (this.stopped) return;
    this.cleanup();
    this.logger.log(`Agent session recording failed: ${failure.message}`, "error");
    this.emit("error", failure);
  }

  /** Subscribe to pi session events and translate them to claude-schema JSONL. */
  private subscribe(session: AgentSession, model: string): void {
    this.unsubscribeSession = session.subscribe((event) => {
      if (this.stopped || this.session !== session) return;
      try {
        for (const record of this.ledger.observe(event, { model, sessionId: this.sessionId })) {
          this.emitMessage(record);
        }
      } catch (error) {
        this.logger.log(`Agent event translation failed: ${toError(error).message}`, "error");
      }
    });
  }

  /** Drive the prompt to completion with an idle-timeout watchdog. */
  private async runPrompt(
    session: AgentSession,
    prompt: string,
    idleTimeoutSec?: number,
  ): Promise<void> {
    let stopPrompt: (() => void) | undefined;
    const stopped = new Promise<void>((resolve) => {
      stopPrompt = resolve;
      this.stopPrompt = resolve;
    });
    const watchdog = this.ledger.watchdog(idleTimeoutSec);

    try {
      await Promise.race([session.prompt(prompt), watchdog.expired, stopped]);
      if (this.stopped) return;
      // prompt() resolves even when the turn failed: retry exhaustion and
      // aborts surface as the final assistant message's stopReason.
      const failure = this.ledger.failure(this.killed);
      if (failure) this.logger.log(`[runPrompt] Agent turn failed in-band: ${failure}`, "error");
      await this.emitResult(failure !== undefined, failure, { turnEnded: true });
      await this.finishAttempt(failure === undefined ? 0 : 1);
    } catch (error) {
      if (this.stopped) return;
      if (error instanceof IdleTimeoutError) {
        this.logger.log(`[runPrompt] ${error.message}`, "error");
        this.abortSession();
        // Carry the timeout text into the result so the exit verdict is a
        // "timeout" failure (type + duration) instead of a generic API error.
        await this.emitResult(true, error.message);
        await this.finishAttempt(1);
        return;
      }
      this.logger.log(`[runPrompt] CAUGHT ERROR: ${toError(error).message}`, "error");
      throw error;
    } finally {
      watchdog.stop();
      // An exit listener may already have started an extension on this manager.
      if (this.stopPrompt === stopPrompt) this.stopPrompt = undefined;
    }
  }

  /**
   * Record and deliver the terminal result before finalizing the attempt.
   * Extension and failure decisions must see it before the exit notification.
   */
  private emitResult(
    isError: boolean,
    errorText?: string,
    opts?: { turnEnded?: boolean },
  ): Promise<void> {
    // The error text is what emitExit classifies — pass the real upstream
    // message so retriability (429 vs auth/billing) classifies right.
    if (this.stopped) return Promise.resolve();
    return this.recordMessage(
      this.ledger.result(this.sessionId, errorText, { isError, turnEnded: opts?.turnEnded }),
    );
  }

  /** Write a claude-schema message to the log. */
  private emitMessage(message: Record<string, unknown>): void {
    if (this.stopped) return;
    // The base retains write failures for finishLog; abort the SDK promptly too.
    void this.recordMessage(message).catch(() => this.abortSession());
  }

  private resumeIdFor(codon: Codon, sessionToResume: string | null): string | null {
    return codon.continuationMode === "continue-previous" ? sessionToResume : null;
  }

  /**
   * A requested resume session MUST be found — a continuation or exhaustion
   * prompt without its history would silently "succeed" with a blank
   * conversation. The removed pi shim hard-failed here (StartupError:
   * "Session not found"); a throw from spawn() restores that, failing the
   * codon instead. Sessions written by the pre-reorg shim live under
   * .hankweave/logs/shim-debug/sessions, so that directory is searched as a
   * fallback (the shim ran with cwd=agentRootPath, so pi's cwd filter still
   * matches); a legacy match is opened against the current sessionDir.
   */
  private async makeSessionManager(
    cwd: string,
    resumeId: string | null,
    sessionDir: string,
  ): Promise<SessionManager> {
    if (!resumeId) return SessionManager.create(cwd, sessionDir);
    const legacySessionDir = path.join(this.executionPath, ".hankweave/logs/shim-debug/sessions");
    for (const dir of [sessionDir, legacySessionDir]) {
      const sessions = await SessionManager.list(cwd, dir);
      const info = sessions.find((s) => s.id === resumeId);
      if (info) {
        if (dir === legacySessionDir) {
          this.logger.log(`Resuming pre-reorg session from ${info.path}`);
        }
        return SessionManager.open(info.path, sessionDir);
      }
    }
    throw new Error(
      `Agent session not found: ${resumeId} (searched ${sessionDir} and ${legacySessionDir}). ` +
        `Refusing to start a fresh session for a continuation.`,
    );
  }

  private abortSession(): void {
    try {
      void this.session?.abort?.()?.catch(() => {});
    } catch {
      // best-effort
    }
  }

  async kill(): Promise<void> {
    // Setup failures have a pending attempt even though no session was created.
    // cleanup clears runPromise, so retain this attempt across both waits.
    const attempt = this.runPromise;
    if (!attempt || this.killed || this.stopped) return;
    this.killed = true;
    this.abortSession();
    if (await settlesWithin(attempt, this.killGraceMs)) return;
    if (this.stopped) return;

    await this.finalizeCancellation(attempt);
  }

  /** End an uncooperative prompt while bounding recording finalization separately. */
  private async finalizeCancellation(attempt: Promise<void>): Promise<void> {
    // Stop late SDK events before ending the prompt race. With killed=true
    // and stopped=false, runPrompt records the killed result and emits exit.
    this.unsubscribeSession?.();
    this.unsubscribeSession = undefined;
    this.stopPrompt?.();

    if (await settlesWithin(attempt, this.killGraceMs)) return;
    if (this.stopped) return;

    // Recording itself stalled: bounded teardown must still notify the runtime.
    await this.forceKill();
    this.emit("error", new Error("Timed out finalizing the codon log after cancellation"));
  }

  async forceKill(): Promise<void> {
    this.stopped = true;
    this.killed = true;
    this.stopPrompt?.();
    this.abortLog();
    this.abortSession();
    this.cleanup();
  }

  override async dispose(): Promise<void> {
    this.stopped = true;
    this.killed = true;
    this.stopPrompt?.();
    this.abortSession();
    this.cleanup();
    await super.dispose();
  }

  private cleanup(): void {
    if (this.sessionCleanedUp) return;
    this.sessionCleanedUp = true;
    this.unsubscribeSession?.();
    this.unsubscribeSession = undefined;
    this.unregisterShutdownHook?.();
    this.unregisterShutdownHook = undefined;
    try {
      this.session?.dispose?.();
    } catch {
      // best-effort
    }
    this.session = undefined;
    this.runPromise = undefined;
  }

  isRunning(): boolean {
    return this.session !== undefined && !this.killed;
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  /**
   * Verify the embedded Pi SDK environment: SDK importable, the runtime
   * starts, and, when a target is given, credentials for its provider and
   * the model in pi's catalog — the same checks startup model validation runs
   * (checkPiModel).
   */
  async runSelfTest(target?: string): Promise<RunnerSelfTestResult> {
    this.logger.log("Running agent runtime self-test", "info");
    // Self-test has no codon, but the HANKWEAVE_ pass-through still applies —
    // a key supplied only as HANKWEAVE_OPENAI_API_KEY must not fail the check.
    const effectiveEnv = applyEnvOverlay(process.env, buildEnvOverlay());
    let checks: RunnerSelfTestResult["checks"];
    if (target) {
      const { provider, modelId: targetModelId } = splitPiTarget(target.trim());
      const result = await checkPiModel(provider, targetModelId, effectiveEnv, {
        network: !isModelCatalogOffline(),
        logger: this.logger,
      });
      checks = result.steps ?? [];
    } else {
      checks = [
        {
          name: "sdk_installed",
          passed: true,
          message: `Pi coding-agent SDK found (version ${PI_VERSION})`,
        },
      ];
      try {
        await configureModelRuntime(effectiveEnv);
        checks.push({
          name: "model_runtime",
          passed: true,
          message: "Pi ModelRuntime initialized",
        });
      } catch (error) {
        checks.push({
          name: "model_runtime",
          passed: false,
          message: `Pi ModelRuntime failed to initialize: ${toError(error).message}`,
        });
      }
    }

    const allPassed = checks.every((check) => check.passed);
    const result: RunnerSelfTestResult = {
      shim: { name: "pi-sdk-manager", version: PI_VERSION },
      agent: { name: "pi-coding-agent", version: PI_VERSION, found: true },
      checks,
      overall: {
        passed: allPassed,
        message: allPassed ? "All checks passed" : "Some checks failed",
      },
    };

    this.logger.log(
      `Self-test completed: ${result.overall.passed ? "PASSED" : "FAILED"}`,
      result.overall.passed ? "info" : "error",
    );
    return result;
  }
}

export { DEFAULT_PI_IDLE_TIMEOUT_SECONDS, PI_BUSY_TIMEOUT_MS } from "./timing.js";
