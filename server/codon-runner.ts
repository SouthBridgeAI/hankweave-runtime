import fs from "node:fs";
import { z } from "zod";
import type { Budget } from "./budget.js";
import {
  CodonFileTracker,
  type RecentFileAccess,
  type WatchedFileUpdate,
} from "./codon-file-tracker.js";
import { CostTracker } from "./cost-tracker.js";
import { ExecutionLayout } from "./execution-layout.js";
import {
  type AttemptOutcome,
  createProcessManager as createHarnessProcessManager,
  type ProcessManager,
  type ReplayConfig,
  type SpawnOptions,
  selectHarness,
} from "./harness/index.js";
import type { ModelInfo, Models } from "./llm/index.js";
import type { FileNode } from "./schemas/event-schemas.js";
import type { StateManager } from "./state-manager.js";
import { TypedEventEmitter } from "./typed-event-emitter.js";
import type { CodonId, RunId, SessionId } from "./types/branded-types.js";
import type { BudgetExceededInfo } from "./types/budget-types.js";
import type {
  AssistantMessage,
  ResultMessage,
  SystemMessage,
  UserMessage,
} from "./types/codon-log-schema.js";
import type { Codon, CodonLogMessage, TokenUsage } from "./types/types.js";
import { type Logger, toError } from "./utils.js";
import type { WorkspaceFiles } from "./workspace/files.js";

/**
 * Information about an extension, passed to the onExtension callback
 */
export interface ExtensionInfo {
  extensionNumber: number;
  sessionId: SessionId;
  previousExitCode: number;
  wasContextExceeded: boolean;
  /** The prompt being used for this extension */
  exhaustWithPrompt: string;
}

/**
 * Events emitted by CodonRunner during execution
 */
export interface CodonRunnerEvents extends Record<string, unknown[]> {
  // Process lifecycle - extensionCount is the final count when codon truly completes
  exit: [code: number, contextExceeded: boolean, extensionCount: number];
  error: [error: Error];

  // Live-display only: emitted when an attempt exits with a harness-classified
  // failure. The runtime forwards it as a non-fatal error event and stores
  // nothing — the authoritative record is getOutcome().
  codonFailure: [data: { reason: FailureReason }];

  // Harness messages (forwarded with specific types)
  systemMessage: [msg: SystemMessage];
  assistantMessage: [msg: AssistantMessage];
  userMessage: [msg: UserMessage];
  resultMessage: [msg: ResultMessage];

  // Per-codon watched-file events. These are protocol-neutral payloads; the
  // runtime wraps them in public ServerEvents and owns routing/persistence.
  fileUpdated: [data: WatchedFileUpdate];
  fileTreeUpdated: [data: { tree: FileNode[] }];
  fileTrackingError: [error: Error, context: string];

  // Cost events (enriched, ready for server forwarding)
  costIncremented: [
    data: {
      codonId: string;
      tokens: TokenUsage;
      totalCost: number;
      modelId?: string;
    },
  ];
  finalCostSet: [
    data: {
      codonId: string;
      tokens: TokenUsage;
      totalCost: number;
      modelUsage?: unknown;
      modelId?: string;
    },
  ];
}

/**
 * Extension configuration for codons that support context exhaustion
 */
export interface ExtensionConfig {
  /** Prompt to send for each extension */
  exhaustWithPrompt: string;
  /** Maximum number of extensions before forcing completion (default: 100) */
  maxExtensions: number;
}

/**
 * Base configuration shared by all CodonRunner instances
 */
interface BaseCodonRunnerConfig {
  codon: Codon;
  codonId: CodonId;
  runId: RunId;
  stateManager: StateManager;
  executionPath: string;
  agentRootPath: string; // Agent workspace directory (where agents work)
  /** Workspace files; the tracker selects this codon's watched scope. */
  files: WorkspaceFiles;
  logger: Logger;
  /** Model records, for pricing usage the codon's own record does not cover. */
  models: Pick<Models, "get">;
  logPath: string;
  globalSystemPrompt?: string | null;
  shimIdleTimeout?: number;
  budget: Budget;
  /** If provided, the recorded log is replayed instead of a live session. */
  replayConfig?: ReplayConfig;
}

/**
 * Configuration for a CodonRunner without extension support
 */
interface CodonRunnerConfigWithoutExtension extends BaseCodonRunnerConfig {
  extensionConfig?: undefined;
  shouldInterrupt?: undefined;
  onExtension?: undefined;
}

/**
 * Configuration for a CodonRunner with extension support.
 * When extensions are enabled, interrupt check and event callbacks are required.
 */
interface CodonRunnerConfigWithExtension extends BaseCodonRunnerConfig {
  /** Extension configuration - enables automatic re-running until context exhaustion */
  extensionConfig: ExtensionConfig;
  /** Required: Check if user requested skip/force-stop */
  shouldInterrupt: () => boolean;
  /** Required: Called on each extension to emit events and update state */
  onExtension: (info: ExtensionInfo) => void;
}

/**
 * Configuration for creating a CodonRunner.
 *
 * Uses discriminated union: when extensionConfig is provided,
 * shouldInterrupt and onExtension become required.
 */
export type CodonRunnerConfig = CodonRunnerConfigWithoutExtension | CodonRunnerConfigWithExtension;

/**
 * CodonRunner encapsulates all logic needed to execute a single codon.
 *
 * Responsibilities:
 * - Prepare hank prompts and retain frontmatter metadata for runtime events
 * - Obtain the process manager (Pi SDK / replay) for this codon from the harness
 * - Interpret the codon log records the manager delivers (session, cost,
 *   result, failure evidence) and forward them as typed runner events
 * - Provide clean lifecycle: construct → run → cleanup
 *
 * The manager records the codon log and delivers `message` events; the runner
 * consumes those events without reading the file.
 */
/**
 * Failure reasons that prevent extension.
 * Shared with the runtime's failure-policy machinery (see event-schemas.ts).
 */
type FailureReason = import("./types/types.js").FailureReason;

/**
 * The per-attempt outcome of a codon execution, read once by the runtime in
 * handleCodonComplete. CodonRunner owns "what happened"; the runtime owns
 * "what to do" (final status, failure policy, state transitions). All fields
 * are final by the time the runner emits `exit`.
 */
export interface CodonOutcome {
  /** A terminal result message was delivered for the current attempt */
  resultReceived: boolean;
  /** The result was a genuine success (subtype:"success" with is_error:false) */
  success: boolean;
  /**
   * The result was an error (subtype:"error" or disguised success+is_error).
   * Tracked separately from failureReason because the SDK's empty error
   * placeholder (result:"") contributes no classifiable text, so it derives to
   * no failureReason — yet must still count as an error result.
   */
  errorResultReceived: boolean;
  /** The harness's verdict on the attempt's error result */
  failureReason?: FailureReason;
  /**
   * Whether a system record (init or compact_boundary) was delivered during
   * this run, including its extensions. Used to decide whether an otherwise
   * unexplained exit is worth retrying.
   */
  sessionEstablished: boolean;
}

/**
 * Determines whether a codon should extend based on exit conditions.
 * Pure function for unit testing.
 *
 * Extension triggers when ALL conditions are met:
 * - Extension config provided
 * - Not interrupted (skip/force-stop)
 * - Under max extensions
 * - Exit code 0
 * - Result message received
 * - No failure reason
 * - Context not yet exceeded
 */
export function shouldExtendCodon(params: {
  exitCode: number;
  resultMessageReceived: boolean;
  isContextExceeded: boolean;
  extensionConfig: ExtensionConfig | undefined;
  extensionCount: number;
  isInterrupted: boolean;
  failureReason: FailureReason | undefined;
  isBudgetExceeded?: boolean;
  errorResultReceived?: boolean;
}): boolean {
  // Cannot extend if no extension config
  if (!params.extensionConfig) return false;

  // Cannot extend if the result was an error — including the SDK's empty
  // placeholder (result:""), which derives no failureReason but must still
  // fail the codon rather than re-prompt it.
  if (params.errorResultReceived) return false;

  // Cannot extend if interrupted (user skip/force-stop)
  if (params.isInterrupted) return false;

  // Cannot extend if budget exceeded
  if (params.isBudgetExceeded) return false;

  // Cannot extend if we've hit the max
  if (params.extensionCount >= params.extensionConfig.maxExtensions) return false;

  // Cannot extend if exit wasn't clean
  if (params.exitCode !== 0) return false;

  // Cannot extend if we didn't receive a result message (indicates crash or timeout)
  if (!params.resultMessageReceived) return false;

  // Cannot extend if we have a failure reason
  if (params.failureReason !== undefined) return false;

  // Cannot extend if context is already exceeded (we're done!)
  if (params.isContextExceeded) return false;

  // All conditions met - extend!
  return true;
}

export class CodonRunner extends TypedEventEmitter<CodonRunnerEvents> {
  private readonly config: CodonRunnerConfig;
  private readonly fileTracker: CodonFileTracker;
  // CostTracker: "how much did this cost?" — computes cost from raw API usage via LLM registry
  private readonly costTracker: CostTracker;
  private processManager: ProcessManager;
  /** Data link inside the agent workspace, used by <%DATA_DIR%>. */
  private readonly promptDataPath: string;
  private promptFrontmatter: PromptFrontmatter | undefined;
  private readonly logPath: string;
  private readonly budgetExceededListener: (data: {
    codonId: string;
    info: BudgetExceededInfo;
  }) => void;
  private isCleanedUp = false;

  // Track successful result for post-success SDK error handling
  // See: intermediates/31-fixing-claude-sdk-bug/bug_investigation.md
  private successResultReceived = false;

  // Extension state - tracked internally
  private extensionCount = 0;
  private resultMessageReceived = false;
  // Whether the received result was an error (subtype:"error" or a disguised
  // success+is_error). Tracked separately from the failure evidence below
  // because an empty error result (the SDK placeholder, result:"") carries no
  // classifiable text, yet must still block extension.
  private errorResultReceived = false;
  // The harness's verdict for the current attempt, taken from its exit event.
  // The runner never classifies text: failureReason is read from here. Reset
  // per attempt (including extensions) so an attempt cannot inherit the
  // previous one's outcome.
  private lastOutcome: AttemptOutcome | undefined = undefined;
  // Set by the first delivered system record (init or compact_boundary). The
  // harness delivers a record only after writing it, so this is session
  // history as recorded. Sticky across extensions; reset by run().
  private sessionEstablished = false;
  private currentSessionId: SessionId | null = null;

  constructor(config: CodonRunnerConfig) {
    super();
    this.config = config;

    this.fileTracker = new CodonFileTracker({
      logger: config.logger,
      files: config.files,
      checkpointedFiles: config.codon.checkpointedFiles,
    });
    this.fileTracker.on("fileUpdated", (data) => this.emit("fileUpdated", data));
    this.fileTracker.on("fileTreeUpdated", (data) => this.emit("fileTreeUpdated", data));
    this.fileTracker.on("trackingError", (error, context) =>
      this.emit("fileTrackingError", error, context),
    );

    // Use provided log path or calculate default
    this.logPath = config.logPath;

    // Create cost tracker for this codon
    this.costTracker = new CostTracker(config.codon.model, config.models, config.logger);

    // Wire cost tracking: CostTracker events → state transitions + enriched runner events
    this.costTracker.on("costIncremented", (delta) => {
      this.config.stateManager.transition({
        type: "CostsIncremented",
        data: {
          runId: this.config.runId,
          codonId: this.config.codonId,
          costDelta: delta.cost,
          tokensDelta: delta.tokens,
        },
      });

      this.config.logger.log(
        `Codon ${this.config.codonId} token update - Call cost: $${delta.cost.toFixed(
          4,
        )}, Running total: $${this.costTracker.getRunningCost().toFixed(4)} ` +
          `(${delta.tokens.inputTokens} in, ${delta.tokens.outputTokens} out, ` +
          `${delta.tokens.cacheCreationTokens} cache create, ${delta.tokens.cacheReadTokens} cache read)`,
      );

      this.emit("costIncremented", {
        codonId: this.config.codonId as string,
        tokens: delta.tokens,
        totalCost: delta.cost,
        modelId: this.config.codon.model.modelId,
      });
    });

    this.costTracker.on("finalCostSet", (final) => {
      this.config.stateManager.transition({
        type: "CodonFinalCostSet",
        data: {
          runId: this.config.runId,
          codonId: this.config.codonId,
          finalCost: final.cost,
          finalTokens: final.tokens,
        },
      });

      this.emit("finalCostSet", {
        codonId: this.config.codonId as string,
        tokens: final.tokens,
        totalCost: final.cost,
        modelUsage: final.modelUsage,
        modelId: final.modelId,
      });
    });

    // Initialize budget tracking — Budget subscribes to CostTracker internally
    config.budget.trackCodon(config.codonId, config.codon, this.costTracker);

    // Handle budget exceeded: Budget emits event, we kill the process
    this.budgetExceededListener = (data) => {
      if (data.codonId === (config.codonId as string)) {
        config.logger.log(`Budget exceeded for ${config.codonId}: ${data.info.message}`, "error");
        this.kill();
      }
    };
    config.budget.on("exceeded", this.budgetExceededListener);

    this.promptDataPath = new ExecutionLayout(config.executionPath).dataPathInExecutionDir;

    // Create process manager with event forwarding
    this.processManager = this.createProcessManager();

    this.config.logger.log(`CodonRunner initialized for codon ${this.config.codonId}`, "info");
  }

  /**
   * Whether the codon's harness (`harness`, else the default) runs this
   * model here (spec 72: the same predicate model validation routes by).
   * False only for a plan persisted by an earlier version whose provider its
   * harness does not run, or a harness this environment lacks.
   */
  static canRun(model: ModelInfo, harness?: string): boolean {
    return selectHarness(model, harness) !== undefined;
  }

  /**
   * Codon-log records arrive from the process manager as `message` events;
   * these handlers interpret them (session, cost, result, failure evidence)
   * and forward them as typed runner events.
   */
  private handleMessage(msg: CodonLogMessage): void {
    switch (msg.type) {
      case "system":
        this.handleSystemMessage(msg);
        break;
      case "assistant":
        this.handleAssistantMessage(msg);
        break;
      case "user":
        this.handleUserMessage(msg);
        break;
      case "result":
        this.handleResultMessage(msg);
        break;
    }
  }

  private handleSystemMessage(msg: SystemMessage): void {
    // Any system record establishes the session: init, or a compact_boundary
    // on a resumed session that never re-emits init.
    this.sessionEstablished = true;
    // Track session ID from init messages
    if (msg.subtype === "init" && msg.session_id) {
      this.currentSessionId = msg.session_id as SessionId;
    }
    this.emit("systemMessage", msg);
  }

  private handleAssistantMessage(msg: AssistantMessage): void {
    if (msg.message.usage) {
      this.costTracker.handleAssistantUsage(msg.message.usage);
    }
    // File tools are NOT pre-scanned here: the runtime calls
    // observeToolUse() per content item while handling this message, so
    // file.updated stays adjacent to its own tool's assistant.action
    // instead of all file events front-running the message's thinking/text.
    this.emit("assistantMessage", msg);
  }

  private handleUserMessage(msg: UserMessage): void {
    this.emit("userMessage", msg);
  }

  private handleResultMessage(msg: ResultMessage): void {
    // Track genuine success: it feeds getOutcome().success, which the
    // runtime uses to mark the codon completed. Some API failures arrive
    // as subtype="success" with is_error=true (disguised errors) — those
    // are NOT successes.
    if (msg.subtype === "success" && !msg.is_error) {
      this.successResultReceived = true;
    }
    if (msg.subtype === "success") {
      // Process cost tracking for success results (tokens are spent even on is_error=true)
      this.costTracker.handleResultUsage(msg);
    }

    // Track that we received a result message (needed for extension decision)
    this.resultMessageReceived = true;

    // Explicit error results and disguised errors (success + is_error) block
    // extension even without text (the SDK placeholder, result:""). The
    // failure itself is classified by the harness and arrives on exit.
    if (msg.subtype === "error" || (msg.subtype === "success" && msg.is_error)) {
      this.errorResultReceived = true;
    }

    this.emit("resultMessage", msg);
  }

  /**
   * Obtain the process manager from harness dispatch and wire its events.
   * The runner never names a concrete manager class; selection (live pi SDK
   * or replay) lives in server/harness/dispatch.ts.
   */
  private createProcessManager(): ProcessManager {
    const processManager = createHarnessProcessManager({
      codon: this.config.codon,
      codonId: this.config.codonId,
      executionPath: this.config.executionPath,
      agentRootPath: this.config.agentRootPath,
      logger: this.config.logger,
      logPath: this.logPath,
      shimIdleTimeout: this.config.shimIdleTimeout,
      replayConfig: this.config.replayConfig,
    });

    // Every validated record reaches us through the manager's message stream.
    processManager.on("message", (msg) => this.handleMessage(msg));

    // Forward process manager events to our listeners
    // The exit handler implements the internal extension loop
    processManager.on("exit", (outcome) => {
      void this.handleProcessExit(outcome).catch((error: unknown) => {
        this.emit("error", toError(error));
      });
    });

    // The harness reports every provider failure through exit; `error` means
    // the harness itself failed (a log write, a missing replay source). That
    // carries no API status and cannot be classified or retried, so it stays
    // fatal — including when a budget cancellation is in flight: a failed log
    // write must not turn into a normal completion.
    processManager.on("error", (error: Error) => {
      this.emit("error", error);
    });

    return processManager;
  }

  /**
   * Handle process exit - implements internal extension loop.
   *
   * When the process exits, this checks if we should extend:
   * - If yes: calls onExtension callback, resets state, and re-runs
   * - If no: emits final "exit" event with extensionCount
   */
  private async handleProcessExit(outcome: AttemptOutcome): Promise<void> {
    const { exitCode: code, contextExceeded: isContextExceeded } = outcome;
    this.lastOutcome = outcome;
    if (outcome.failure) {
      this.config.logger.log(
        `[CodonRunner] Attempt failed (${outcome.failure.retriable ? "retriable" : "permanent"}): ${outcome.failure.message}`,
        "error",
      );
      this.emit("codonFailure", { reason: outcome.failure });
    }

    // Check if we should extend - only possible when extensionConfig is provided
    // The discriminated union guarantees shouldInterrupt exists when extensionConfig does
    const isInterrupted = this.config.shouldInterrupt?.() ?? false;
    const isBudgetExceeded = this.config.budget.isExceeded(this.config.codonId);

    const shouldExtend = shouldExtendCodon({
      exitCode: code,
      resultMessageReceived: this.resultMessageReceived,
      isContextExceeded,
      extensionConfig: this.config.extensionConfig,
      extensionCount: this.extensionCount,
      isInterrupted,
      failureReason: outcome.failure,
      isBudgetExceeded,
      errorResultReceived: this.errorResultReceived,
    });

    // Type narrowing: if shouldExtend is true, extensionConfig must be defined
    // (shouldExtendCodon returns false when extensionConfig is undefined)
    // Also check currentSessionId - we need it to resume the session
    if (shouldExtend && this.currentSessionId && this.config.extensionConfig) {
      // Message handlers are synchronous, but rebuilding a watched file tree
      // is asynchronous. Keep those events inside this attempt before the
      // extension starts reusing the same tracker.
      await this.fileTracker.drain();

      // Now TypeScript knows this.config is CodonRunnerConfigWithExtension
      // Pass currentSessionId explicitly to avoid non-null assertion in performExtension
      await this.performExtension(
        this.currentSessionId,
        this.config.extensionConfig,
        this.config.onExtension,
        code,
        isContextExceeded,
      );
    } else {
      // No more extensions - emit final exit
      await this.emitFinalExit(code, isContextExceeded);
    }
  }

  private async emitFinalExit(code: number, isContextExceeded: boolean): Promise<void> {
    await this.fileTracker.drain();
    this.emit("exit", code, isContextExceeded, this.extensionCount);
  }

  /**
   * Perform an extension: notify callback, reset state, re-run with prompt override.
   *
   * Parameters are passed explicitly to avoid type narrowing issues with class properties.
   */
  private async performExtension(
    sessionId: SessionId,
    extensionConfig: ExtensionConfig,
    onExtension: (info: ExtensionInfo) => void,
    previousExitCode: number,
    wasContextExceeded: boolean,
  ): Promise<void> {
    this.extensionCount++;

    const extensionPrompt = extensionConfig.exhaustWithPrompt;

    this.config.logger.log(
      `CodonRunner: Extending codon ${this.config.codonId} (extension #${this.extensionCount})`,
      "info",
    );

    // Notify runtime via callback (emit events, update state)
    onExtension({
      extensionNumber: this.extensionCount,
      sessionId,
      previousExitCode,
      wasContextExceeded,
      exhaustWithPrompt: extensionPrompt,
    });

    // Reset per-extension state
    this.resultMessageReceived = false;
    this.errorResultReceived = false;
    this.lastOutcome = undefined;
    this.successResultReceived = false;

    // Re-run with the extension prompt
    await this.runExtension(sessionId, extensionPrompt);
  }

  /**
   * Spawn the underlying process manager through the ProcessManager contract.
   */
  private async spawnCodonProcess(
    sessionToResume: SessionId | null,
    extensionPrompt?: string,
  ): Promise<void> {
    const isExtension = extensionPrompt !== undefined;
    let options: SpawnOptions;

    if (this.config.replayConfig) {
      // Preserve replay's independence from prompt files pending its own review.
      this.promptFrontmatter = undefined;
      options = { prompt: "", systemPrompt: null, isExtension };
    } else {
      let prompt: string;
      if (isExtension) {
        prompt = this.processPromptVariables(extensionPrompt);
      } else {
        this.promptFrontmatter = undefined;
        const built = this.buildPromptContent();
        prompt = built.content;
        this.promptFrontmatter = built.frontmatter;
      }

      // Rebuild system prompts on extensions too, preserving file-edit visibility.
      // Read failures are preparation errors, like user-prompt read failures:
      // they reject run() initially, or reach the runner's error event on extension.
      options = {
        prompt,
        systemPrompt: this.buildSystemPrompt(),
        isExtension,
      };
    }

    await this.processManager.spawn(this.config.codon, sessionToResume, options);
  }

  /**
   * Build system prompt from global prompt and/or codon-specific prompt.
   * Global prompt is prepended, then codon-specific prompt follows.
   *
   * @returns Combined system prompt with template replacements applied, or null if no prompts configured
   */
  private buildSystemPrompt(): string | null {
    const codon = this.config.codon;
    const parts: string[] = [];

    // Add global system prompt first (if configured)
    if (this.config.globalSystemPrompt) {
      parts.push(this.config.globalSystemPrompt);
    }

    // Add codon-specific system prompt
    if (codon.appendSystemPromptFile) {
      const files = Array.isArray(codon.appendSystemPromptFile)
        ? codon.appendSystemPromptFile
        : [codon.appendSystemPromptFile];

      for (const file of files) {
        parts.push(fs.readFileSync(file, "utf-8"));
      }
    } else if (codon.appendSystemPromptText) {
      parts.push(codon.appendSystemPromptText);
    }

    if (parts.length === 0) {
      return null;
    }

    // Join and apply template variable replacements
    const content = parts.join("\n\n");
    const processedContent = this.applyTemplateReplacements(content);

    // Strip HTML comments
    const cleanContent = this.stripHtmlComments(processedContent);

    if (cleanContent.length !== processedContent.length) {
      this.config.logger.log(
        `Stripped HTML comments from system prompt (${processedContent.length} -> ${cleanContent.length} chars)`,
        "debug",
      );
    }

    return cleanContent;
  }

  /**
   * Build prompt content from file or text.
   * Parses and strips frontmatter from markdown files.
   *
   * @returns Prompt content with template replacements applied and optional frontmatter metadata
   */
  private buildPromptContent(): {
    content: string;
    frontmatter?: PromptFrontmatter;
  } {
    const codon = this.config.codon;
    let promptContent: string;
    let firstFileFrontmatter: PromptFrontmatter | undefined;

    if (codon.promptFile) {
      const files = Array.isArray(codon.promptFile) ? codon.promptFile : [codon.promptFile];
      const parts: string[] = [];
      for (let i = 0; i < files.length; i++) {
        const rawContent = fs.readFileSync(files[i], "utf-8");
        const parsed = parsePromptFrontmatter(rawContent);
        parts.push(parsed.content);
        // Only use frontmatter from first file
        if (i === 0 && parsed.hasFrontmatter) {
          firstFileFrontmatter = parsed.frontmatter;
        }
      }
      promptContent = parts.join("\n\n");
    } else if (codon.promptText) {
      promptContent = codon.promptText;
    } else {
      throw new Error("No prompt file or text provided");
    }

    const processedContent = this.applyTemplateReplacements(promptContent);

    // Strip HTML comments
    const cleanContent = this.stripHtmlComments(processedContent);

    if (cleanContent.length !== processedContent.length) {
      this.config.logger.log(
        `Stripped HTML comments from prompt (${processedContent.length} -> ${cleanContent.length} chars)`,
        "debug",
      );
    }

    if (firstFileFrontmatter) {
      this.config.logger.log(`Prompt frontmatter: ${JSON.stringify(firstFileFrontmatter)}`);
    }

    return { content: cleanContent, frontmatter: firstFileFrontmatter };
  }

  /**
   * Process prompt variables in a string (for exhaustion/extension prompts).
   * Replaces template variables: <%PROJECT_DIR%>, <%EXECUTION_DIR%>, <%DATA_DIR%>
   * Also strips HTML comments.
   *
   * @param prompt - Raw prompt text with template variables
   * @returns Prompt with variables substituted and comments stripped
   */
  private processPromptVariables(prompt: string): string {
    const processed = this.applyTemplateReplacements(prompt);
    return this.stripHtmlComments(processed);
  }

  /**
   * Apply template variable replacements to content.
   * All workspace variables resolve to agentRootPath (where agents work).
   *
   * Supports:
   * - <%AGENT_ROOT%>    - Canonical variable for agent workspace (recommended)
   * - <%PROJECT_DIR%>   - Silent alias for AGENT_ROOT
   * - <%EXECUTION_DIR%> - Silent alias for AGENT_ROOT
   * - <%DATA_DIR%>      - Data directory (agentRootPath/read_only_data_source)
   */
  private applyTemplateReplacements(content: string): string {
    return content
      .replace(/<%AGENT_ROOT%>/g, this.config.agentRootPath)
      .replace(/<%PROJECT_DIR%>/g, this.config.agentRootPath) // Silent alias
      .replace(/<%EXECUTION_DIR%>/g, this.config.agentRootPath) // Silent alias
      .replace(/<%DATA_DIR%>/g, this.promptDataPath);
  }

  /**
   * Strip HTML comments from content.
   * HTML comments (<!-- ... -->) are removed before sending to the LLM.
   * Also consumes a trailing newline to avoid blank lines accumulating.
   *
   * @param content - Content with potential HTML comments
   * @returns Content with comments stripped
   */
  private stripHtmlComments(content: string): string {
    // Match HTML comments, including multiline, plus optional trailing newline
    return content.replace(/<!--[\s\S]*?-->\r?\n?/g, "");
  }

  /**
   * Internal method to run an extension (resume session with exhaustion prompt).
   *
   * Uses the same spawn() method as initial run, but with isExtension set.
   * This activates exhaustion mode: appends to log, forces resume.
   */
  private async runExtension(sessionId: SessionId, exhaustionPrompt: string): Promise<void> {
    await this.spawnCodonProcess(sessionId, exhaustionPrompt);

    this.config.logger.log(
      `CodonRunner: Extension spawned for codon ${this.config.codonId}`,
      "info",
    );

    // The manager appends and delivers only the extension's new records.
  }

  /**
   * Start executing the codon.
   *
   * If extensionConfig is provided, the runner will automatically extend
   * until context is exhausted or maxExtensions is reached.
   *
   * @param previousSessionId - Optional session ID to continue from
   */
  async run(previousSessionId?: SessionId): Promise<void> {
    // Reset extension state at start of new run
    this.extensionCount = 0;
    this.resultMessageReceived = false;
    this.errorResultReceived = false;
    this.lastOutcome = undefined;
    this.sessionEstablished = false;
    this.currentSessionId = null;

    this.config.logger.log(
      `CodonRunner: Starting execution of codon ${this.config.codonId}`,
      "info",
    );

    // Runtime subscribes to runner events before run() is called, so the
    // initial watched-file snapshot is routed through the same boundary as
    // later tool-driven updates.
    await this.fileTracker.initialize();

    await this.spawnCodonProcess(previousSessionId || null);

    this.config.logger.log(`CodonRunner: Process spawned for codon ${this.config.codonId}`, "info");
  }

  /**
   * Get the current extension count.
   * Returns 0 if no extensions have occurred.
   */
  getExtensionCount(): number {
    return this.extensionCount;
  }

  /**
   * Stop the session and wait for the attempt to end (complete log, exit event).
   */
  async kill(): Promise<void> {
    if (!this.isCleanedUp && this.processManager) {
      this.config.logger.log(
        `CodonRunner: Killing session for codon ${this.config.codonId}`,
        "info",
      );
      await this.processManager.kill();
    }
  }

  /**
   * Stop the session immediately without waiting for recording to finish.
   * Used by forceShutdown() when the user presses q/Ctrl+C a second time.
   */
  async forceKill(): Promise<void> {
    if (!this.isCleanedUp && this.processManager) {
      this.config.logger.log(
        `CodonRunner: Force killing process for codon ${this.config.codonId}`,
        "info",
      );
      await this.processManager.forceKill();
    }
  }

  /**
   * Check if the process is currently running
   */
  isRunning(): boolean {
    return this.processManager?.isRunning() ?? false;
  }

  /**
   * The per-attempt outcome (see CodonOutcome), read once by the runtime in
   * handleCodonComplete. All evidence is recorded before an exit can be
   * emitted, so this is final by the time `exit` fires.
   */
  getOutcome(): CodonOutcome {
    return {
      resultReceived: this.resultMessageReceived,
      success: this.successResultReceived,
      errorResultReceived: this.errorResultReceived,
      failureReason: this.lastOutcome?.failure,
      sessionEstablished: this.sessionEstablished,
    };
  }

  /** Most recent watched-file activity for state.snapshot. */
  getRecentFileAccess(): RecentFileAccess | undefined {
    return this.fileTracker.getRecentFileAccess();
  }

  /**
   * Feed one tool_use content item to this runner's file tracker.
   *
   * Called by the runtime at the item's position inside its
   * handleAssistantMessage loop, before it emits the tool's assistant.action —
   * the tracker emits fileUpdated synchronously, which keeps each file.updated
   * adjacent to (and preceding) its own tool event, in the message's own
   * content order. The tracker stays runner-owned, so patterns cannot leak
   * across codons; it already filters by FILE_TOOLS and watched patterns.
   */
  observeToolUse(
    toolName: string,
    toolInput: Record<string, unknown> | undefined,
    toolUseId: string,
  ): void {
    this.fileTracker.observeToolUse(toolName, toolInput, toolUseId);
  }

  /**
   * Get the prompt frontmatter (if any was parsed from the prompt file)
   */
  getPromptFrontmatter(): PromptFrontmatter | undefined {
    return this.promptFrontmatter;
  }

  /**
   * Clean up all resources owned by this runner
   *
   * This should be called when the codon execution is complete
   * (whether successful, failed, or skipped)
   */
  async cleanup(): Promise<void> {
    if (this.isCleanedUp) {
      this.config.logger.log(
        `CodonRunner: Already cleaned up for codon ${this.config.codonId}`,
        "debug",
      );
      return;
    }

    this.config.logger.log(
      `[CodonRunner.cleanup] ======= ENTERED cleanup for codon ${this.config.codonId} =======`,
      "info",
    );
    this.config.logger.log(
      `[CodonRunner.cleanup] hasProcessManager=${!!this.processManager}`,
      "info",
    );

    this.config.logger.log(
      `CodonRunner: Cleaning up resources for codon ${this.config.codonId}`,
      "info",
    );

    // Log stack trace to understand why cleanup was called
    const stack = new Error().stack;
    this.config.logger.log(
      `[CLEANUP-STACK] Cleanup called from:\n${stack?.split("\n").slice(1, 6).join("\n")}`,
      "debug",
    );

    // Stop message delivery and close the manager's recording. No message
    // can arrive after this.
    if (this.processManager) {
      await this.processManager.dispose();
    }

    // No message handler can add more work after dispose(). Drain before
    // runtime listeners are removed so late tree updates are not silently dropped.
    await this.fileTracker.close();

    if (this.processManager) {
      this.processManager.removeAllListeners();
    }

    // Unsubscribe from shared Budget instance to prevent listener leaks
    this.config.budget.off("exceeded", this.budgetExceededListener);

    // Remove all our event listeners
    this.removeAllListeners();

    this.isCleanedUp = true;

    this.config.logger.log(
      `CodonRunner: Cleanup complete for codon ${this.config.codonId}`,
      "info",
    );
  }
}

/**
 * Schema for allowed frontmatter fields.
 * Strict validation - rejects unknown fields.
 */
const promptFrontmatterSchema = z
  .object({
    name: z.string().optional().describe("Display name for the prompt"),
    description: z.string().optional().describe("What this prompt does"),
    tags: z.array(z.string()).optional().describe("For categorization"),
    version: z.string().optional().describe("Prompt version"),
    author: z.string().optional().describe("Who wrote the prompt"),
  })
  .strict();

type PromptFrontmatter = z.infer<typeof promptFrontmatterSchema>;

interface ParsedPrompt {
  /** The prompt content without frontmatter */
  content: string;
  /** Parsed frontmatter metadata (undefined if no frontmatter) */
  frontmatter?: PromptFrontmatter;
  /** Whether the file had frontmatter */
  hasFrontmatter: boolean;
}

/**
 * Parse a simple YAML frontmatter value.
 * Handles strings, numbers, arrays (inline only).
 */
function parseYamlValue(value: string): string | string[] | undefined {
  const trimmed = value.trim();

  // Handle inline arrays: [item1, item2]
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1);
    if (!inner.trim()) return [];
    return inner.split(",").map((item) => {
      const cleaned = item.trim();
      // Remove quotes if present
      if (
        (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
        (cleaned.startsWith("'") && cleaned.endsWith("'"))
      ) {
        return cleaned.slice(1, -1);
      }
      return cleaned;
    });
  }

  // Handle quoted strings
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }

  return trimmed || undefined;
}

/**
 * Parse frontmatter from markdown content.
 * Returns the content without frontmatter and the parsed metadata.
 *
 * @param rawContent - Raw markdown content (may include frontmatter)
 * @returns Parsed prompt with content and optional frontmatter
 * @throws Error if frontmatter has invalid fields
 */
function parsePromptFrontmatter(rawContent: string): ParsedPrompt {
  // Check if content starts with frontmatter delimiter
  if (!rawContent.startsWith("---")) {
    return {
      content: rawContent,
      hasFrontmatter: false,
    };
  }

  // Find the closing delimiter
  const endDelimiter = rawContent.indexOf("---", 3);
  if (endDelimiter === -1) {
    // No closing delimiter, treat as normal content
    return {
      content: rawContent,
      hasFrontmatter: false,
    };
  }

  // Extract frontmatter section
  const frontmatterRaw = rawContent.slice(3, endDelimiter).trim();
  const content = rawContent.slice(endDelimiter + 3).trim();

  // Parse simple YAML key: value pairs
  const data: Record<string, unknown> = {};
  const lines = frontmatterRaw.split("\n");

  for (const line of lines) {
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.startsWith("#")) continue;

    const colonIndex = trimmedLine.indexOf(":");
    if (colonIndex === -1) continue;

    const key = trimmedLine.slice(0, colonIndex).trim();
    const value = trimmedLine.slice(colonIndex + 1);
    const parsed = parseYamlValue(value);

    if (parsed !== undefined) {
      data[key] = parsed;
    }
  }

  // Validate against schema (strict - rejects unknown fields)
  const result = promptFrontmatterSchema.safeParse(data);

  if (!result.success) {
    const errors = result.error.issues.map((issue) => {
      if (issue.code === "unrecognized_keys") {
        const keys = (issue as z.ZodIssue & { keys?: string[] }).keys?.join(", ");
        return `Unknown frontmatter field(s): ${keys}. Allowed fields: name, description, tags, version, author`;
      }
      return `${issue.path.join(".")}: ${issue.message}`;
    });
    throw new Error(`Invalid prompt frontmatter:\n${errors.join("\n")}`);
  }

  return {
    content,
    frontmatter: result.data,
    hasFrontmatter: true,
  };
}
