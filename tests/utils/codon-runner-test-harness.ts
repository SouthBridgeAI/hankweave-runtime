/**
 * Shared test harness for unit tests that exercise CodonRunner directly.
 *
 *  - `sdkLog` / `jsonl`: builders for recorded messages delivered to the runner.
 *  - `useCodonRunnerSuite(prefix)`: registers the beforeEach/afterEach temp-dir
 *    and runner-cleanup hooks; call it once at describe scope.
 *  - `suite.makeRunner(options)`: writes the log, constructs the runner over
 *    standard mocks, attaches always-on event collectors, spies kill, and
 *    returns a handle with typed access to the internals tests poke at.
 *
 * Tests that need an unusual log shape can pass raw JSON strings to `jsonl`;
 * the builders only cover the shapes used by more than one test.
 */

import { afterEach, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Budget, type BudgetConfig } from "../../server/budget.js";
import type { CodonFileTracker } from "../../server/codon-file-tracker.js";
import type {
  CodonRunnerConfig,
  ExtensionConfig,
  ExtensionInfo,
} from "../../server/codon-runner.js";
import { CodonRunner } from "../../server/codon-runner.js";
import { ExecutionLayout } from "../../server/execution-layout.js";
import type { ExecutionCodonEntry } from "../../server/execution-planner.js";
import type { ProcessManager } from "../../server/harness/index.js";
import { Models } from "../../server/llm/index.js";
import type { StateManager } from "../../server/state-manager.js";
import type { CodonId, RunId, SessionId } from "../../server/types/branded-types.js";
import type { FailureReason } from "../../server/types/types.js";
import { Logger } from "../../server/utils.js";
import { Workspace } from "../../server/workspace/index.js";
import { createTestCodon } from "./test-codon-factory.js";

/** How long emitted process events get to propagate through handlers. */
const EVENT_SETTLE_MS = 50;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let messageCounter = 0;
const nextMessageId = () => `msg_test${String(++messageCounter).padStart(8, "0")}`;

/**
 * Builders for the JSONL lines the process manager records and delivers. Each returns
 * one serialized line; combine with `jsonl(...)`.
 */
export const sdkLog = {
  /** The system/init line that establishes a session. */
  init(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      type: "system",
      subtype: "init",
      session_id: "test-session",
      model: "claude-sonnet-4-5",
      cwd: "/test",
      tools: ["Read"],
      mcp_servers: [],
      permissionMode: "bypassPermissions",
      apiKeySource: "ANTHROPIC_API_KEY",
      ...overrides,
    });
  },

  /**
   * The system/compact_boundary line pi writes when it compacts a resumed
   * session. "manual" keeps it out of exhaustion detection; "auto" is the
   * context-exceeded signal.
   */
  compactBoundary(trigger: "auto" | "manual" = "manual"): string {
    return JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      session_id: "test-session",
      compact_metadata: { trigger, pre_tokens: 1000, post_tokens: 100 },
    });
  },

  /** Generic result message; pass subtype/is_error/result via overrides. */
  result(overrides: Record<string, unknown>): string {
    return JSON.stringify({
      type: "result",
      num_turns: 1,
      duration_ms: 5000,
      duration_api_ms: 4000,
      ...overrides,
    });
  },

  successResult(text = "Done."): string {
    return sdkLog.result({ subtype: "success", is_error: false, result: text });
  },

  errorResult(text: string, overrides: Record<string, unknown> = {}): string {
    return sdkLog.result({ subtype: "error", is_error: true, result: text, ...overrides });
  },

  /** The SDK's transport-failure shape: subtype "success" but is_error set. */
  disguisedErrorResult(text: string): string {
    return sdkLog.result({ subtype: "success", is_error: true, result: text });
  },

  /**
   * An assistant message with a single text item. `stringContent` uses the
   * plain-string content form (seen even on normal models) instead of the
   * content array.
   */
  assistantText(text: string, opts: { model?: string; stringContent?: boolean } = {}): string {
    const { model = "claude-sonnet-4-5", stringContent = false } = opts;
    return JSON.stringify({
      type: "assistant",
      message: {
        id: nextMessageId(),
        type: "message",
        role: "assistant",
        model,
        content: stringContent ? text : [{ type: "text", text }],
        stop_reason: null,
        ...(stringContent ? {} : { usage: { input_tokens: 3, output_tokens: 5 } }),
      },
      session_id: "test-session",
    });
  },

  /** An assistant message containing one tool-use item. */
  assistantToolUse(name: string, input: Record<string, unknown>): string {
    return JSON.stringify({
      type: "assistant",
      message: {
        id: nextMessageId(),
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [
          {
            type: "tool_use",
            id: `toolu_test${String(messageCounter).padStart(8, "0")}`,
            name,
            input,
          },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 3, output_tokens: 5 },
      },
    });
  },
};

/** Join log lines into file content with the trailing newline real logs have. */
export function jsonl(...lines: string[]): string {
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/**
 * The single typed view of the CodonRunner privates that tests reach into.
 * Kept here so a rename inside CodonRunner breaks one file, not every suite.
 */
export interface RunnerInternals {
  processManager: {
    spawn: ProcessManager["spawn"];
    kill: (signal?: string) => Promise<void>;
    emit: (event: string, ...args: unknown[]) => void;
    openLog: (append?: boolean) => void;
    recordReplayLine: (line: string) => Promise<void>;
    finishLog: () => Promise<void>;
    emitExit: (exitCode: number) => void;
    dispose: ProcessManager["dispose"];
    eventNames: () => (string | symbol)[];
  };
  costTracker: { handleAssistantUsage: (usage: unknown) => void };
  fileTracker: Pick<CodonFileTracker, "initialize" | "drain" | "close" | "eventNames">;
  successResultReceived: boolean;
  runExtension: (sessionId: SessionId, exhaustionPrompt: string) => Promise<void>;
  performExtension: (
    sessionId: SessionId,
    extensionConfig: ExtensionConfig,
    onExtension: (info: ExtensionInfo) => void,
    previousExitCode: number,
    wasContextExceeded: boolean,
  ) => Promise<void>;
}

export interface MakeRunnerOptions {
  /** Session-log content (use jsonl/sdkLog). Defaults to an empty log. */
  log?: string;
  /** Copy an existing fixture file into the temp dir as the session log. */
  logFile?: string;
  /** Overrides on the standard test codon (id, model, exhaustWithPrompt, …). */
  codon?: Partial<Parameters<typeof createTestCodon>[0]>;
  /** Extra CodonRunner config (extensionConfig, shouldInterrupt, …). */
  runner?: {
    extensionConfig?: ExtensionConfig;
    shouldInterrupt?: () => boolean;
    onExtension?: (info: ExtensionInfo) => void;
    shimIdleTimeout?: number;
    globalSystemPrompt?: string | null;
    anthropicBaseUrl?: string;
  };
  /** Budget construction inputs. plan "self" means [{ codon, codonId }]. */
  budget?: { config?: BudgetConfig; plan?: ExecutionCodonEntry[] | "self" };
  stateManager?: StateManager;
}

export interface CodonRunnerHandle {
  runner: CodonRunner;
  internals: RunnerInternals;
  budget: Budget;
  codonId: CodonId;
  logPath: string;
  /** Always-on event collectors, attached before anything can fire. */
  events: {
    exits: Array<{ code: number; contextExceeded: boolean; extensionCount: number }>;
    errors: Error[];
    codonFailures: Array<{ reason: FailureReason }>;
    /** Text extracted from forwarded assistantMessage events. */
    assistantTexts: string[];
  };
  /** Signals passed to the (always-spied, inert) processManager.kill. */
  killCalls: string[];
  /** Replace runExtension with a no-op so no real SDK is ever spawned. */
  stubRunExtension(): void;
  /** Record and deliver fixture messages once, then await downstream work. */
  deliverMessages(): Promise<void>;
  /** Emit a process-manager "error" (a harness failure) and wait for handlers to settle. */
  emitProcessError(error: Error | string): Promise<void>;
  /**
   * End the attempt through the manager's real emitExit, so the outcome
   * (exhaustion, classified failure) is derived from the records delivered by
   * deliverMessages() exactly as a live manager would. Waits for handlers.
   */
  emitProcessExit(code: number): Promise<void>;
}

export interface CodonRunnerSuite {
  /** The per-test temp dir (valid inside tests/hooks only). */
  readonly tempDir: string;
  makeRunner(options?: MakeRunnerOptions): Promise<CodonRunnerHandle>;
}

const defaultStateManager = {
  transition: () => {},
  getState: () => ({ executionPlan: [] }),
  getCodonInCurrentRun: () => null,
  getCurrentRun: () => null,
} as unknown as StateManager;

const mockRunId = "test-run-id" as unknown as RunId;

let suiteDirCounter = 0;
let logFileCounter = 0;

/**
 * Call once at describe scope. Registers beforeEach/afterEach that create a
 * fresh temp dir under tests/test-area and tear down every runner made through
 * the returned suite (runner.cleanup(), dir removed).
 */
export function useCodonRunnerSuite(prefix: string): CodonRunnerSuite {
  let tempDir = "";
  let workspace: Workspace;
  const handles: CodonRunnerHandle[] = [];

  beforeEach(async () => {
    tempDir = path.resolve(
      "tests",
      "test-area",
      `temp-codon-runner-${prefix}-${Date.now()}-${++suiteDirCounter}`,
    );
    await fs.promises.mkdir(tempDir, { recursive: true });
    // A real workspace over a real shadow repo (workspace/files.ts): the runner's
    // file tracker enumerates, judges, and builds trees through it exactly
    // as the runtime wires it — there is no "harness mode" without one.
    workspace = await Workspace.open(new ExecutionLayout(tempDir, { agentRootPath: tempDir }), {
      logger: new Logger(path.join(tempDir, "checkpoint-git.log")),
    });
  });

  afterEach(async () => {
    for (const handle of handles) {
      await handle.runner.cleanup();
    }
    handles.length = 0;
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  async function makeRunner(options: MakeRunnerOptions = {}): Promise<CodonRunnerHandle> {
    const logPath = path.join(tempDir, `session-${++logFileCounter}.jsonl`);
    if (options.logFile !== undefined) {
      await fs.promises.copyFile(options.logFile, logPath);
    } else {
      await fs.promises.writeFile(logPath, options.log ?? "");
    }

    const codon = createTestCodon({
      id: "test-codon",
      name: "Test Codon",
      promptText: "Test prompt",
      model: "anthropic/claude-sonnet-4-5",
      continuationMode: "fresh",
      ...options.codon,
    });
    const codonId = (options.codon?.id ?? "test-codon") as CodonId;

    const plan =
      options.budget?.plan === "self" ? [{ codon, codonId }] : (options.budget?.plan ?? []);
    const budget = new Budget({
      config: options.budget?.config ?? {},
      executionPlan: plan,
      logger: new Logger("/dev/null"),
    });

    const runner = new CodonRunner({
      codon,
      codonId,
      executionPath: tempDir,
      agentRootPath: tempDir,
      files: workspace.files,
      logger: new Logger(path.join(tempDir, `runner-${logFileCounter}.log`)),
      // The bundled catalog (test preload): codons price as in production.
      models: Models.current(),
      runId: mockRunId,
      stateManager: options.stateManager ?? defaultStateManager,
      budget,
      logPath,
      ...options.runner,
    } as CodonRunnerConfig);

    const internals = runner as unknown as RunnerInternals;

    // Spy on kill so teardown behavior is observable and never touches a real
    // process (no harness test ever spawns one).
    const killCalls: string[] = [];
    internals.processManager.kill = async (signal?: string) => {
      killCalls.push(signal ?? "SIGTERM");
    };

    const events: CodonRunnerHandle["events"] = {
      exits: [],
      errors: [],
      codonFailures: [],
      assistantTexts: [],
    };
    runner.on("exit", (code, contextExceeded, extensionCount) => {
      events.exits.push({ code, contextExceeded, extensionCount });
    });
    runner.on("error", (error) => {
      events.errors.push(error);
    });
    runner.on("codonFailure", (data) => {
      events.codonFailures.push(data);
    });
    runner.on("assistantMessage", (msg) => {
      const content = msg.message.content;
      if (typeof content === "string") {
        events.assistantTexts.push(content);
      } else {
        for (const item of content) {
          if ("text" in item && item.type === "text") events.assistantTexts.push(item.text);
        }
      }
    });

    let delivered = false;
    const handle: CodonRunnerHandle = {
      runner,
      internals,
      budget,
      codonId,
      logPath,
      events,
      killCalls,
      stubRunExtension() {
        internals.runExtension = async () => {};
      },
      async deliverMessages() {
        if (delivered) return;
        delivered = true;
        const lines = fs
          .readFileSync(logPath, "utf8")
          .split("\n")
          .filter((line) => line.trim());
        internals.processManager.openLog();
        for (const line of lines) await internals.processManager.recordReplayLine(line);
        await internals.processManager.finishLog();
        await internals.fileTracker.drain();
        await options.stateManager?.waitForPendingTransitions();
      },
      async emitProcessError(error) {
        internals.processManager.emit(
          "error",
          typeof error === "string" ? new Error(error) : error,
        );
        await sleep(EVENT_SETTLE_MS);
      },
      async emitProcessExit(code) {
        internals.processManager.emitExit(code);
        await sleep(EVENT_SETTLE_MS);
      },
    };
    handles.push(handle);
    return handle;
  }

  return {
    get tempDir() {
      return tempDir;
    },
    makeRunner,
  };
}
