#!/usr/bin/env bun
/**
 * The ProcessManager contract (server/harness/process-manager.ts), driven
 * against every implementation: PiSdkManager (live path, against a local
 * mock provider — keyless, offline), ReplayProcessManager (recorded log),
 * AcpProcessManager against the mock ACP agent (tests/utils/mock-acp-agent.ts)
 * through a raw-message door (claude-code) and a plain custom door, and
 * OmpRpcManager against the same mock when HANKWEAVE_TEST_OMP names an omp
 * binary (omp runs in a throwaway home whose models.yml points at the mock).
 *
 * This is the seam between CodonRunner and whatever executes a codon. The
 * runner names no concrete manager outside its factory, so the only thing
 * that keeps the implementations interchangeable is this test: each one is
 * taken through ordered, exactly-once delivery and recording before exit,
 * context overflow (with the failure verdict on exit), SDK crashes recorded as
 * error results, kill mid-run, disposal, and forceKill. A future harness adds a
 * driver here and nothing else.
 *
 * Lives in the integration tier (not unit) because the pi driver runs the
 * real pi SDK against a local SSE mock, exactly like pi-local-mock.test.ts.
 *
 * Both managers deliver directly after recording, independent of polling.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Writable } from "node:stream";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { configureAcpHarnesses, doorFor, KNOWN_DOORS } from "../../server/harness/acp/door.js";
import { AcpProcessManager } from "../../server/harness/acp/process-manager.js";
import { OmpRpcManager } from "../../server/harness/omp/rpc-manager.js";
import { PiSdkManager } from "../../server/harness/pi/sdk-manager.js";
import type { AttemptOutcome, ProcessManager } from "../../server/harness/process-manager.js";
import { ReplayProcessManager } from "../../server/harness/replay-process-manager.js";
import { type LogMessage, logMessageSchema } from "../../server/types/codon-log-schema.js";
import type { Codon } from "../../server/types/types.js";
import { Logger } from "../../server/utils.js";
import { writeOmpMockModels } from "../utils/omp-mock-models.js";
import { createTestCodon } from "../utils/test-codon-factory.js";

const MOCK_REPLY = "CONTRACT MOCK OK";
const OVERFLOW_MARKER = "CONTRACT-OVERFLOW";
const STALL_MARKER = "CONTRACT-STALL";
const CONTEXT_LENGTH_ERROR =
  "This model's maximum context length is 128000 tokens. However, your messages resulted in 131111 tokens. Please reduce the length of the messages.";

/**
 * One OpenAI chat-completions mock with three behaviors keyed on the prompt:
 * a canned streamed reply, the provider's real context-overflow 400, or a
 * stall (the response never completes until the server is stopped).
 */
function startMockProvider() {
  const stalled: Array<() => void> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
        return new Response("not found", { status: 404 });
      }
      const rawBody = await req.text();
      if (rawBody.includes(OVERFLOW_MARKER)) {
        return new Response(
          JSON.stringify({
            error: {
              message: CONTEXT_LENGTH_ERROR,
              type: "invalid_request_error",
              param: "messages",
              code: "context_length_exceeded",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      if (rawBody.includes(STALL_MARKER)) {
        // Headers go out; the body never does. Released when the test stops
        // the server (or the manager aborts the request).
        const stream = new ReadableStream({
          start(controller) {
            stalled.push(() => {
              try {
                controller.close();
              } catch {
                // already closed
              }
            });
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      const chunk = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
      const base = {
        id: "chatcmpl-contract",
        object: "chat.completion.chunk",
        created: 1,
        model: "mock-1",
      };
      const body = [
        chunk({
          ...base,
          choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
        }),
        chunk({
          ...base,
          choices: [{ index: 0, delta: { content: MOCK_REPLY }, finish_reason: null }],
        }),
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        chunk({
          ...base,
          choices: [],
          usage: { prompt_tokens: 40, completion_tokens: 7, total_tokens: 47 },
        }),
        "data: [DONE]\n\n",
      ].join("");
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return {
    server,
    stop: () => {
      for (const release of stalled) release();
      server.stop(true);
    },
  };
}

/** Spawn and collect the exit. Resolves when the manager emits `exit`. */
function waitForExit(manager: ProcessManager, timeoutMs = 20_000): Promise<AttemptOutcome> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("manager never emitted exit")), timeoutMs);
    manager.on("exit", (outcome) => {
      clearTimeout(timer);
      resolve(outcome);
    });
    manager.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function readLog(logPath: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(logPath, "utf-8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The omp binary the omp driver runs, when the environment names one. */
const TEST_OMP = process.env.HANKWEAVE_TEST_OMP;

/** The mock ACP agent, run with this bun, and the custom door hankweave.json would declare for it. */
const MOCK_ACP_COMMAND = [
  process.execPath,
  path.join(import.meta.dir, "../utils/mock-acp-agent.ts"),
];
const MOCK_ACP_DOOR = "mock-acp";

/** Keep lifecycle waits bounded, including a force-kill against a stalled provider. */
async function within<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("lifecycle operation timed out")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Snapshot inside exit, before a caller can accidentally flush or dispose the manager. */
function observeDelivery(manager: ProcessManager, logPath: string) {
  const messages: LogMessage[] = [];
  const exits: Array<{ messages: LogMessage[]; log: string }> = [];
  const initialized = new Promise<void>((resolve) => {
    manager.on("message", (msg) => {
      messages.push(msg);
      if (msg.type === "system" && msg.subtype === "init") resolve();
    });
  });
  manager.on("exit", () => {
    exits.push({ messages: [...messages], log: fs.readFileSync(logPath, "utf-8") });
  });
  return { messages, exits, initialized };
}

function expectCompleteDelivery(observed: ReturnType<typeof observeDelivery>): void {
  expect(observed.exits).toHaveLength(1);
  const snapshot = observed.exits[0];
  // Compare full parsed values, not just message types: catches loss, duplicates,
  // reordering, and bypassing schema defaults. No detection call here.
  const recorded = snapshot.log
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => logMessageSchema.parse(JSON.parse(line)));
  expect(recorded.length).toBeGreaterThan(0);
  expect(snapshot.messages).toEqual(recorded);
  expect(observed.messages).toEqual(snapshot.messages);
}

/**
 * One driver per implementation. `make` builds a fresh manager writing and
 * delivering messages to the runner. Callers supply the prompt text (pi);
 * make selects the source log (replay) that elicits each behavior.
 */
interface Driver {
  name: string;
  make(
    logPath: string,
    executionPath: string,
    behavior: "ok" | "overflow" | "stall",
  ): ProcessManager;
  codon(behavior: "ok" | "overflow" | "stall"): Codon;
}

describe("ProcessManager contract", () => {
  let tempRoot: string;
  let mock: ReturnType<typeof startMockProvider>;
  const savedEnv: Record<string, string | undefined> = {};
  const managers: ProcessManager[] = [];

  beforeAll(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "process-manager-contract-"));
    mock = startMockProvider();
    // pi config root with the local provider; isolates the developer's ~/.pi too.
    const piDir = path.join(tempRoot, "pi-agent");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          mocklocal: {
            baseUrl: `http://127.0.0.1:${mock.server.port}/v1`,
            api: "openai-completions",
            apiKey: "test-key-never-checked",
            models: [{ id: "mock-1", name: "Mock", contextWindow: 128000, maxTokens: 4096 }],
          },
        },
      }),
    );
    for (const key of ["PI_CODING_AGENT_DIR", "PI_OFFLINE"]) savedEnv[key] = process.env[key];
    process.env.PI_CODING_AGENT_DIR = piDir;
    process.env.PI_OFFLINE = "1";
    if (TEST_OMP) {
      const baseUrl = `http://127.0.0.1:${mock.server.port}/v1`;
      // omp runs under this process's env: PI_CODING_AGENT_DIR (pi's mock
      // folder, above) is the agent folder of an omp that honours it.
      writeOmpMockModels(TEST_OMP, path.join(tempRoot, "omp-home"), baseUrl, {
        sandbox: tempRoot,
      });
    }
    // The plain door: what `harnesses.mock-acp` in hankweave.json declares.
    configureAcpHarnesses({
      custom: {
        [MOCK_ACP_DOOR]: {
          command: MOCK_ACP_COMMAND,
          providers: ["anthropic"],
          fullAccessMode: "bypassPermissions",
        },
      },
    });
  });

  afterAll(() => {
    for (const key of ["PI_CODING_AGENT_DIR", "PI_OFFLINE"]) {
      if (savedEnv[key] !== undefined) process.env[key] = savedEnv[key];
      else delete process.env[key];
    }
    mock.stop();
    configureAcpHarnesses({});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      try {
        // Also stop stalled producers when an assertion fails before normal teardown.
        await within(m.forceKill(), 2000);
        await m.dispose();
      } finally {
        m.removeAllListeners();
      }
    }
  });

  let caseCounter = 0;
  function freshCase(): { executionPath: string; logPath: string } {
    const executionPath = path.join(tempRoot, `case-${++caseCounter}`);
    fs.mkdirSync(path.join(executionPath, ".hankweave/logs"), { recursive: true });
    const logPath = path.join(executionPath, ".hankweave/logs/codon.jsonl");
    return { executionPath, logPath };
  }

  /** Register a manager for teardown (dispose closes recording). */
  function track(manager: ProcessManager): ProcessManager {
    managers.push(manager);
    return manager;
  }

  function piWithStream(
    logPath: string,
    executionPath: string,
    stream: Writable,
    killGraceMs?: number,
  ) {
    const manager = new (class extends PiSdkManager {
      protected override createLogStream(): Writable {
        return stream;
      }
    })(
      executionPath,
      executionPath,
      new Logger(path.join(executionPath, "server.log")),
      logPath,
      undefined,
      killGraceMs,
    );
    track(manager);
    return manager;
  }

  const piPrompt = {
    ok: "Say OK.",
    overflow: `${OVERFLOW_MARKER} Say OK.`,
    stall: `${STALL_MARKER} Say OK.`,
  };

  /** Recorded-log lines the replay driver feeds for each behavior. */
  function replaySource(behavior: "ok" | "overflow" | "stall", dir: string): string {
    const init = {
      type: "system",
      subtype: "init",
      session_id: "replay-sess",
      model: "mock-1",
      cwd: dir,
      tools: ["Read"],
      // Omit mcp_servers to exercise its schema default in delivered messages.
      permissionMode: "bypassPermissions",
      apiKeySource: "none",
    };
    const assistant = {
      type: "assistant",
      message: {
        id: "msg_replay0001",
        type: "message",
        role: "assistant",
        model: "mock-1",
        content: [{ type: "text", text: MOCK_REPLY }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      session_id: "replay-sess",
    };
    const ok = {
      type: "result",
      subtype: "success",
      is_error: false,
      result: MOCK_REPLY,
      duration_ms: 1,
      duration_api_ms: 1,
      num_turns: 1,
      session_id: "replay-sess",
      total_cost_usd: 0,
    };
    // A recorded overflow carries the harness's stamp; replay copies the bytes
    // and the stamp alone drives the exhaustion verdict on exit.
    const overflow = {
      ...ok,
      subtype: "error",
      is_error: true,
      result: "Prompt is too long",
      context_overflow: true,
    };
    const lines =
      behavior === "stall"
        ? [init, ...Array.from({ length: 200 }, () => assistant), ok]
        : [init, assistant, behavior === "overflow" ? overflow : ok];
    const source = path.join(dir, "source.jsonl");
    fs.writeFileSync(source, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    return source;
  }

  test("Pi spawn trims target whitespace for catalog lookup and recorded model names", async () => {
    const { executionPath, logPath } = freshCase();
    const serverLogPath = path.join(executionPath, "server.log");
    const manager = track(
      new PiSdkManager(executionPath, executionPath, new Logger(serverLogPath), logPath),
    );
    const codon = createTestCodon({
      id: "pi-whitespace",
      name: "Whitespace target",
      model: "pi/mocklocal/mock-1 \t",
      continuationMode: "fresh",
      promptText: "Say OK.",
    });
    const exit = waitForExit(manager);
    await manager.spawn(codon, null, { prompt: piPrompt.ok, systemPrompt: null });
    expect((await exit).exitCode).toBe(0);

    const lines = readLog(logPath);
    expect(lines.find((line) => line.type === "system" && line.subtype === "init")?.model).toBe(
      "mocklocal/mock-1",
    );
    const assistant = lines.find((line) => line.type === "assistant") as {
      message: { model: string };
    };
    expect(assistant.message.model).toBe("mocklocal/mock-1");
    expect(fs.readFileSync(serverLogPath, "utf-8")).toContain("(model: mocklocal/mock-1)");
  }, 30_000);

  const ompDriver: Driver = {
    name: "OmpRpcManager (omp over RPC, local mock provider)",
    make: (logPath, executionPath) =>
      new OmpRpcManager(
        TEST_OMP ?? "omp",
        executionPath,
        executionPath,
        new Logger(path.join(executionPath, "server.log")),
        logPath,
        30,
      ),
    codon: (behavior) =>
      createTestCodon({
        id: `omp-${behavior}`,
        name: behavior,
        model: "pi/mocklocal/mock-1",
        continuationMode: "fresh",
        promptFile: "unused-by-harness.md",
        env: { HOME: path.join(tempRoot, "omp-home") },
      }),
  };

  /** AcpProcessManager on the mock ACP agent, through a door (looked up when the case runs). */
  function acpManager(doorId: string, logPath: string, executionPath: string): AcpProcessManager {
    const door = KNOWN_DOORS.get(doorId) ?? doorFor(doorId);
    if (!door) throw new Error(`no door '${doorId}'`);
    return new AcpProcessManager({
      door,
      command: MOCK_ACP_COMMAND,
      executionPath,
      agentRootPath: executionPath,
      logger: new Logger(path.join(executionPath, "server.log")),
      logPath,
      defaultIdleTimeout: 30,
      killGraceMs: 1000,
    });
  }

  function acpCodon(doorId: string, behavior: string): Codon {
    return createTestCodon({
      id: `${doorId}-${behavior}`,
      name: behavior,
      model: "anthropic/claude-haiku-4-5",
      continuationMode: "fresh",
      promptFile: "unused-by-harness.md",
    });
  }

  const acpDrivers: Driver[] = [
    {
      name: "AcpProcessManager (raw-message door claude-code, mock ACP agent)",
      make: (logPath, executionPath) => acpManager("claude-code", logPath, executionPath),
      codon: (behavior) => acpCodon("claude-code", behavior),
    },
    {
      name: "AcpProcessManager (plain custom door, mock ACP agent)",
      make: (logPath, executionPath) => acpManager(MOCK_ACP_DOOR, logPath, executionPath),
      codon: (behavior) => acpCodon(MOCK_ACP_DOOR, behavior),
    },
  ];

  const drivers: Driver[] = [
    {
      name: "PiSdkManager (live path, local mock provider)",
      make: (logPath, executionPath) =>
        new PiSdkManager(
          executionPath,
          executionPath,
          new Logger(path.join(executionPath, "server.log")),
          logPath,
          30,
        ),
      codon: (behavior) =>
        createTestCodon({
          id: `pi-${behavior}`,
          name: behavior,
          model: "pi/mocklocal/mock-1",
          continuationMode: "fresh",
          promptFile: "unused-by-harness.md",
        }),
    },
    {
      name: "ReplayProcessManager (recorded log)",
      make: (logPath, executionPath, behavior) =>
        new ReplayProcessManager(
          executionPath,
          new Logger(path.join(executionPath, "server.log")),
          logPath,
          replaySource(behavior, executionPath),
          behavior === "stall" ? 100 : 1,
        ),
      codon: (behavior) =>
        createTestCodon({
          id: `replay-${behavior}`,
          name: behavior,
          model: "anthropic/claude-sonnet-4-6",
          continuationMode: "fresh",
          promptText: "irrelevant",
        }),
    },
    ...acpDrivers,
    ...(TEST_OMP ? [ompDriver] : []),
  ];

  for (const driver of drivers) {
    describe(driver.name, () => {
      test("spawn → assistant + result in the codon log → exit(0, not context-exceeded)", async () => {
        const { executionPath, logPath } = freshCase();
        const manager = track(driver.make(logPath, executionPath, "ok"));
        const observed = observeDelivery(manager, logPath);
        const exit = waitForExit(manager);
        const actualLogPath = await manager.spawn(driver.codon("ok"), null, {
          prompt: piPrompt.ok,
          systemPrompt: null,
        });
        expect(actualLogPath).toBe(logPath);
        const outcome = await exit;
        expect(outcome).toEqual({ exitCode: 0, contextExceeded: false });
        expect(manager.isRunning()).toBe(false);
        expectCompleteDelivery(observed);
        expect(observed.messages[0]).toMatchObject({ type: "system", subtype: "init" });
        expect(observed.messages.some((m) => m.type === "assistant")).toBe(true);
        expect(observed.messages.at(-1)).toMatchObject({ type: "result", is_error: false });
        // Keep the manager alive briefly: dispose must not mask late delivery.
        await sleep(100);
        expectCompleteDelivery(observed);
        // Successful teardown is idempotent and cannot cause delayed delivery.
        await manager.dispose();
        await manager.dispose();
        await sleep(100);
        expectCompleteDelivery(observed);
        expect(fs.readFileSync(logPath, "utf-8")).toBe(observed.exits[0].log);

        const lines = readLog(logPath);
        expect(lines.find((l) => l.type === "system" && l.subtype === "init")).toBeDefined();
        expect(lines.some((l) => l.type === "assistant")).toBe(true);
        const result = lines.find((l) => l.type === "result") as { is_error?: boolean };
        expect(result).toBeDefined();
        expect(result.is_error).toBe(false);
        manager.removeAllListeners();
      }, 30_000);

      test("an extension appends to the attempt's log; a fresh spawn starts it over", async () => {
        const { executionPath, logPath } = freshCase();
        const manager = track(driver.make(logPath, executionPath, "ok"));
        const observed = observeDelivery(manager, logPath);
        const codon = driver.codon("ok");
        const firstExit = waitForExit(manager);
        await manager.spawn(codon, null, { prompt: piPrompt.ok, systemPrompt: null });
        await firstExit;
        const init = observed.messages[0];
        if (init.type !== "system" || init.subtype !== "init") throw new Error("missing init");
        const firstLog = observed.exits[0].log;

        const extensionExit = waitForExit(manager);
        await manager.spawn(codon, init.session_id, {
          prompt: "Continue with another reply.",
          systemPrompt: null,
          isExtension: true,
        });
        await extensionExit;
        // Append mode: the first attempt's records stay ahead of the extension's
        // (the replay source carries one result, so its extension appends nothing).
        const extendedLog = observed.exits[1].log;
        expect(extendedLog.startsWith(firstLog)).toBe(true);

        const freshExit = waitForExit(manager);
        await manager.spawn(codon, null, { prompt: piPrompt.ok, systemPrompt: null });
        await freshExit;
        // A fresh spawn truncates: the earlier attempts' records are gone.
        const freshLog = observed.exits[2].log;
        expect(freshLog.startsWith(firstLog)).toBe(false);
        expect(freshLog.length).toBeLessThan(extendedLog.length);
      }, 30_000);

      test("context overflow surfaces through the log; exit carries exhaustion AND the classified failure", async () => {
        const { executionPath, logPath } = freshCase();
        const manager = track(driver.make(logPath, executionPath, "overflow"));
        const observed = observeDelivery(manager, logPath);
        const exit = waitForExit(manager);
        await manager.spawn(driver.codon("overflow"), null, {
          prompt: piPrompt.overflow,
          systemPrompt: null,
        });
        const { contextExceeded, failure } = await exit;
        expect(contextExceeded).toBe(true);
        expectCompleteDelivery(observed);
        const result = readLog(logPath).find((l) => l.type === "result") as {
          is_error?: boolean;
          result?: string;
          context_overflow?: boolean;
        };
        expect(result?.is_error).toBe(true);
        // pi stamps it from its own detector; the replay fixture authored it.
        expect(result?.context_overflow).toBe(true);
        // Both facts are reported; whether exhaustion counts as completion is
        // the runtime's call, so the failure is not suppressed here.
        expect(failure).toBeDefined();
        expect(failure?.message).toContain(String(result?.result));
        manager.removeAllListeners();
      }, 30_000);

      test("kill mid-run ends the session: exit fires, isRunning() is false", async () => {
        const { executionPath, logPath } = freshCase();
        const manager = track(driver.make(logPath, executionPath, "stall"));
        const observed = observeDelivery(manager, logPath);
        const exit = waitForExit(manager);
        await manager.spawn(driver.codon("stall"), null, {
          prompt: piPrompt.stall,
          systemPrompt: null,
        });
        await within(observed.initialized, 10_000);
        expect(manager.isRunning()).toBe(true);
        await manager.kill();
        await exit;
        expect(manager.isRunning()).toBe(false);
        expectCompleteDelivery(observed);
        manager.removeAllListeners();
      }, 30_000);

      test("dispose suppresses messages from late kill and detection calls", async () => {
        const { executionPath, logPath } = freshCase();
        const manager = track(driver.make(logPath, executionPath, "stall"));
        const observed = observeDelivery(manager, logPath);
        await manager.spawn(driver.codon("stall"), null, {
          prompt: piPrompt.stall,
          systemPrompt: null,
        });
        await within(observed.initialized, 10_000);
        await manager.dispose();
        await manager.dispose();
        const before = [...observed.messages];

        // Cancellation can finish after disposal. Queries must not restart delivery.
        await within(manager.kill(), 10_000);
        manager.isRunning();
        await sleep(100);
        expect(observed.messages).toEqual(before);
      }, 30_000);

      test("forceKill stops the session immediately (isRunning() false on return)", async () => {
        const { executionPath, logPath } = freshCase();
        const manager = track(driver.make(logPath, executionPath, "stall"));
        const observed = observeDelivery(manager, logPath);
        // A late `exit` after forceKill is tolerated (pi's aborted prompt
        // still resolves); it must never be an `error`.
        manager.on("exit", () => {});
        let errored: Error | undefined;
        manager.on("error", (error) => {
          errored = error;
        });
        await manager.spawn(driver.codon("stall"), null, {
          prompt: piPrompt.stall,
          systemPrompt: null,
        });
        await within(observed.initialized, 10_000);
        await within(manager.forceKill(), 2000);
        expect(manager.isRunning()).toBe(false);
        await sleep(300);
        expect(errored).toBeUndefined();
        await manager.dispose();
        manager.removeAllListeners();
      }, 30_000);
    });
  }

  test("Pi kill finalizes a prompt that does not settle after abort, with no late second exit", async () => {
    const { executionPath, logPath } = freshCase();
    const manager = track(
      new PiSdkManager(
        executionPath,
        executionPath,
        new Logger(path.join(executionPath, "server.log")),
        logPath,
        undefined,
        25,
      ),
    );
    const observed = observeDelivery(manager, logPath);
    const errors: Error[] = [];
    manager.on("error", (error) => errors.push(error));
    let settlePrompt!: () => void;
    const pending = new Promise<void>((resolve) => {
      settlePrompt = resolve;
    });
    const prompt = spyOn(AgentSession.prototype, "prompt").mockReturnValue(pending);
    try {
      const exit = waitForExit(manager);
      await manager.spawn(drivers[0].codon("ok"), null, {
        prompt: piPrompt.ok,
        systemPrompt: null,
      });
      await within(observed.initialized, 2000);
      await within(manager.kill(), 2000);

      expect(await exit).toEqual({ exitCode: 0, contextExceeded: false });
      expect(manager.isRunning()).toBe(false);
      expectCompleteDelivery(observed);
      expect(observed.messages.at(-1)).toMatchObject({ type: "result", is_error: false });
      const before = [...observed.messages];
      settlePrompt();
      await sleep(0);
      expect(observed.messages).toEqual(before);
      expect(observed.exits).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      settlePrompt();
      prompt.mockRestore();
    }
  }, 10_000);

  test("Pi kill reports a fatal error when recording cannot finish within its grace period", async () => {
    const { executionPath, logPath } = freshCase();
    let acknowledge!: () => void;
    let started!: () => void;
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        acknowledge = callback;
        started();
      },
    });
    const manager = piWithStream(logPath, executionPath, stream, 25);
    const events: string[] = [];
    const errors: Error[] = [];
    manager.on("message", () => events.push("message"));
    manager.on("exit", () => events.push("exit"));
    manager.on("error", (error) => {
      events.push("error");
      errors.push(error);
    });
    const prompt = spyOn(AgentSession.prototype, "prompt").mockReturnValue(
      new Promise<void>(() => {}),
    );
    try {
      await manager.spawn(drivers[0].codon("ok"), null, {
        prompt: piPrompt.ok,
        systemPrompt: null,
      });
      await within(writing, 2000);
      await within(manager.kill(), 2000);
      expect(manager.isRunning()).toBe(false);
      expect(events).toEqual(["error"]);
      expect(errors[0]?.message).toBe("Timed out finalizing the codon log after cancellation");
      await within(manager.dispose(), 2000);
      acknowledge();
      await sleep(0);
      expect(events).toEqual(["error"]);
    } finally {
      prompt.mockRestore();
    }
  }, 10_000);

  for (const stop of ["forceKill", "dispose"] as const) {
    test(`Pi ${stop} during cancellation finalization suppresses late notifications`, async () => {
      const { executionPath, logPath } = freshCase();
      let acknowledge!: () => void;
      let started!: () => void;
      const writingResult = new Promise<void>((resolve) => {
        started = resolve;
      });
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          if (JSON.parse(chunk.toString()).type === "result") {
            acknowledge = callback;
            started();
          } else {
            callback();
          }
        },
      });
      const manager = piWithStream(logPath, executionPath, stream, 25);
      const events: string[] = [];
      manager.on("message", (message) => events.push(message.type));
      manager.on("exit", () => events.push("exit"));
      manager.on("error", () => events.push("error"));
      const prompt = spyOn(AgentSession.prototype, "prompt").mockReturnValue(
        new Promise<void>(() => {}),
      );
      try {
        await manager.spawn(drivers[0].codon("ok"), null, {
          prompt: piPrompt.ok,
          systemPrompt: null,
        });
        const killing = manager.kill();
        // The result write proves the first grace period elapsed and the
        // cancellation signal reached runPrompt. No timing guess is needed.
        await within(writingResult, 2000);
        const stopping = manager[stop]();
        acknowledge();
        await within(stopping, 2000);
        await within(killing, 2000);
        await sleep(0);
        expect(manager.isRunning()).toBe(false);
        expect(events).toEqual(["system"]);
      } finally {
        prompt.mockRestore();
      }
    }, 10_000);
  }

  test("Pi records a rejected prompt as an error result and exits with its classification, never `error`", async () => {
    const { executionPath, logPath } = freshCase();
    // An immediate SDK throw must not depend on a periodic poll happening first.
    const manager = track(drivers[0].make(logPath, executionPath, "ok"));
    const observed = observeDelivery(manager, logPath);
    const crash = new Error("contract: SDK prompt rejected");
    const errors: Error[] = [];
    manager.on("error", (error) => errors.push(error));
    // Inject at the SDK boundary; exercise the real manager's spawn/catch path.
    const prompt = spyOn(AgentSession.prototype, "prompt").mockRejectedValue(crash);
    try {
      const exit = waitForExit(manager);
      await manager.spawn(drivers[0].codon("ok"), null, {
        prompt: piPrompt.ok,
        systemPrompt: null,
      });
      const outcome = await exit;
      expect(prompt).toHaveBeenCalledTimes(1);
      // A provider/SDK failure is an attempt failure: `error` is reserved for
      // the harness's own failures.
      expect(errors).toEqual([]);
      expect(outcome.exitCode).toBe(1);
      // Unrecognized text is retriable by default; the message survives in the
      // result record and the verdict.
      expect(outcome.failure).toMatchObject({ type: "api-error", retriable: true });
      expect(outcome.failure?.message).toContain(crash.message);
      // spawn wrote system/init before invoking prompt(); init, then the error
      // result, are delivered and recorded before exit fires.
      expectCompleteDelivery(observed);
      expect(observed.messages[0]).toMatchObject({ type: "system", subtype: "init" });
      expect(observed.messages.at(-1)).toMatchObject({
        type: "result",
        is_error: true,
        result: crash.message,
      });
      expect(manager.isRunning()).toBe(false);
    } finally {
      prompt.mockRestore();
    }
  }, 30_000);

  test("Pi setup failure is delivered after spawn resolves and recording finishes", async () => {
    const { executionPath, logPath } = freshCase();
    const manager = track(drivers[0].make(logPath, executionPath, "ok"));
    const observed = observeDelivery(manager, logPath);
    const codon = drivers[0].codon("ok");
    codon.model = { ...codon.model, modelId: "missing-contract-model" };
    const exit = waitForExit(manager);
    await manager.spawn(codon, null, { prompt: piPrompt.ok, systemPrompt: null });
    expect(observed.exits).toEqual([]);
    expect(observed.messages).toEqual([]);
    const outcome = await exit;
    expect(outcome.exitCode).toBe(1);
    expect(outcome.failure).toBeDefined();
    expect(outcome.failure?.message).toContain("missing-contract-model");
    expectCompleteDelivery(observed);
    expect(observed.messages).toMatchObject([{ type: "result", is_error: true }]);
  }, 30_000);

  test("Pi extensions append once and preserve session identity and cumulative usage", async () => {
    const { executionPath, logPath } = freshCase();
    const manager = track(drivers[0].make(logPath, executionPath, "ok"));
    const observed = observeDelivery(manager, logPath);
    const codon = drivers[0].codon("ok");
    const firstExit = waitForExit(manager);
    await manager.spawn(codon, null, { prompt: piPrompt.ok, systemPrompt: null });
    expect((await firstExit).exitCode).toBe(0);
    expectCompleteDelivery(observed);
    const firstLog = fs.readFileSync(logPath, "utf-8");
    const init = observed.messages.find((msg) => msg.type === "system" && msg.subtype === "init");
    if (!init || init.type !== "system" || init.subtype !== "init") throw new Error("missing init");

    const secondExit = waitForExit(manager);
    await manager.spawn(codon, init.session_id, {
      prompt: "Continue with another reply.",
      systemPrompt: null,
      isExtension: true,
    });
    expect((await secondExit).exitCode).toBe(0);
    expect(observed.exits).toHaveLength(2);
    expect(observed.exits[1].log.startsWith(firstLog)).toBe(true);
    const records = readLog(logPath);
    expect(observed.messages).toEqual(records.map((record) => logMessageSchema.parse(record)));
    expect(records.filter((record) => record.type === "system")).toHaveLength(2);
    expect(
      records
        .filter((record) => record.type === "system")
        .every((record) => record.session_id === init.session_id),
    ).toBe(true);
    expect(observed.messages.at(-1)).toMatchObject({
      type: "result",
      is_error: false,
      num_turns: 2,
      usage: { input_tokens: 80, output_tokens: 14 },
    });
  }, 30_000);

  for (const scenario of ["a live run", "setup failure", "a rejected prompt"] as const) {
    test(`Pi recording failure during ${scenario} is the harness's own: \`error\`, never an exit`, async () => {
      const { executionPath, logPath } = freshCase();
      const failure = new Error("contract: log write failed");
      const stream = new Writable({
        write(_chunk, _encoding, callback) {
          callback(failure);
        },
      });
      const manager = piWithStream(logPath, executionPath, stream);
      const exits: number[] = [];
      const messages: LogMessage[] = [];
      manager.on("exit", ({ exitCode }) => exits.push(exitCode));
      manager.on("message", (message) => messages.push(message));
      const failed = waitForExit(manager).then(
        () => undefined,
        (error: unknown) => error,
      );
      const codon = drivers[0].codon("ok");
      if (scenario === "setup failure") {
        codon.model = { ...codon.model, modelId: "missing-contract-model" };
      }
      // A rejected prompt is normally recorded as an error result; when that
      // record cannot be written, the failure is the recording's, not the
      // provider's, and must still surface as a fatal `error`.
      const prompt =
        scenario === "a rejected prompt"
          ? spyOn(AgentSession.prototype, "prompt").mockRejectedValue(
              new Error("contract: SDK prompt rejected"),
            )
          : undefined;
      try {
        await manager.spawn(codon, null, { prompt: piPrompt.ok, systemPrompt: null });
        expect(await failed).toBe(failure);
      } finally {
        prompt?.mockRestore();
      }
      expect(manager.isRunning()).toBe(false);
      expect(exits).toEqual([]);
      expect(messages).toEqual([]);
    }, 30_000);
  }

  test("Pi forceKill does not wait for a stalled log writer or emit late messages/errors", async () => {
    const { executionPath, logPath } = freshCase();
    let acknowledge: (() => void) | undefined;
    let started: (() => void) | undefined;
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        acknowledge = callback;
        started?.();
      },
    });
    const manager = piWithStream(logPath, executionPath, stream);
    const events: string[] = [];
    manager.on("message", () => events.push("message"));
    manager.on("error", () => events.push("error"));
    manager.on("exit", () => events.push("exit"));
    await manager.spawn(drivers[0].codon("stall"), null, {
      prompt: piPrompt.stall,
      systemPrompt: null,
    });
    await within(writing, 2000);
    await within(manager.forceKill(), 2000);
    await within(manager.dispose(), 2000);
    acknowledge?.();
    await sleep(0);
    expect(manager.isRunning()).toBe(false);
    expect(events).toEqual([]);
  }, 30_000);

  test.skipIf(!TEST_OMP)(
    "omp forceKill before omp answers the prompt leaves no idle watchdog behind",
    async () => {
      // Real time, deliberately: the leak was a live setInterval that fired an
      // unhandled IdleTimeoutError one idle limit (here 1s) after the kill.
      const { executionPath, logPath } = freshCase();
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        const manager = track(
          new OmpRpcManager(
            TEST_OMP ?? "omp",
            executionPath,
            executionPath,
            new Logger(path.join(executionPath, "server.log")),
            logPath,
            1,
          ),
        );
        await manager.spawn(ompDriver.codon("stall"), null, {
          prompt: piPrompt.stall,
          systemPrompt: null,
        });
        await within(manager.forceKill(), 2000);
        await sleep(2500);
        expect(manager.isRunning()).toBe(false);
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    },
    30_000,
  );

  for (const doorId of ["claude-code", MOCK_ACP_DOOR]) {
    describe(`AcpProcessManager specifics (${doorId})`, () => {
      async function run(
        prompt: string,
        options: {
          env?: Record<string, string>;
          resume?: string;
          continuation?: boolean;
          isExtension?: boolean;
          manager?: ProcessManager;
          logPath?: string;
        } = {},
      ) {
        const fresh = freshCase();
        const logPath = options.logPath ?? fresh.logPath;
        const executionPath = path.dirname(path.dirname(path.dirname(logPath)));
        const manager = options.manager ?? track(acpManager(doorId, logPath, executionPath));
        const codon = createTestCodon({
          id: `${doorId}-specific`,
          name: "specific",
          model: "anthropic/claude-haiku-4-5",
          continuationMode: options.continuation ? "continue-previous" : "fresh",
          promptFile: "unused-by-harness.md",
          env: options.env,
        });
        const exit = waitForExit(manager);
        await manager.spawn(codon, options.resume ?? null, {
          prompt,
          systemPrompt: "Be brief.",
          isExtension: options.isExtension,
        });
        const outcome = await exit;
        manager.removeAllListeners();
        return { outcome, manager, logPath, records: readLog(logPath) };
      }

      test("a tool call and a granted permission reach the log; an extension resumes the session", async () => {
        const first = await run("TOOL PERMISSION please");
        expect(first.outcome).toEqual({ exitCode: 0, contextExceeded: false });
        for (const record of first.records) logMessageSchema.parse(record);
        const toolUse = first.records
          .filter((r) => r.type === "assistant")
          .flatMap((r) => (r.message as { content: Array<Record<string, unknown>> }).content)
          .find((block) => block.type === "tool_use");
        expect(toolUse).toMatchObject({
          name: "Bash",
          input: { command: "echo MOCK-TOOL > tool.txt" },
        });
        const toolResult = first.records
          .filter((r) => r.type === "user")
          .flatMap((r) => (r.message as { content: Array<Record<string, unknown>> }).content)
          .find((block) => block.type === "tool_result");
        expect(toolResult).toMatchObject({ tool_use_id: toolUse?.id });
        const result = first.records.at(-1) as { type: string; result: string; usage?: unknown };
        expect(result.type).toBe("result");
        expect(result.result).toContain("(permission: allow_always)");
        expect(result.usage).toBeDefined();
        const init = first.records.find((r) => r.type === "system" && r.subtype === "init");
        const sessionId = String(init?.session_id);

        // A new process resumes the session: same id, no second fresh session, no placeholder result.
        const firstLength = first.records.length;
        const second = await run("Again.", {
          resume: sessionId,
          isExtension: true,
          manager: first.manager,
          logPath: first.logPath,
        });
        expect(second.outcome).toEqual({ exitCode: 0, contextExceeded: false });
        const appended = second.records.slice(firstLength);
        expect(appended.filter((r) => r.type === "result")).toHaveLength(1);
        expect(appended.filter((r) => r.type === "result" && r.num_turns === 0)).toEqual([]);
        for (const record of appended.filter((r) => r.session_id !== undefined)) {
          expect(record.session_id).toBe(sessionId);
        }
      }, 30_000);

      test("a resumed session bills the codon's own turns: extensions add up, a continuation starts at zero", async () => {
        const cost = (records: Array<Record<string, unknown>>) =>
          ([...records].reverse().find((r) => r.type === "result") as { total_cost_usd?: number })
            .total_cost_usd;
        const first = await run("Say OK.");
        const turn = cost(first.records) ?? 0;
        expect(turn).toBeGreaterThan(0);
        const sessionId = String(first.records.find((r) => r.type === "system")?.session_id);

        // An extension on the same manager: the result is the codon's running total.
        const extended = await run("Again.", {
          resume: sessionId,
          isExtension: true,
          manager: first.manager,
          logPath: first.logPath,
        });
        expect(cost(extended.records)).toBeCloseTo(2 * turn, 10);

        // The next codon (a new manager) continues the session: its own turn, not all three.
        const next = await run("Recall.", {
          resume: sessionId,
          continuation: true,
          logPath: first.logPath,
        });
        expect(next.outcome).toEqual({ exitCode: 0, contextExceeded: false });
        expect(cost(next.records)).toBeCloseTo(turn, 10);
      }, 30_000);

      test("a turn killed before its result doesn't come off the next codon's cost", async () => {
        // Claude Code (2.1.333, measured live 9 Dec 2026), like the mock, leaves a killed turn out
        // of the session's cumulative totals when it is resumed, so the continuation's baseline
        // stays at the last result: the next codon is billed its whole turn.
        const cost = (records: Array<Record<string, unknown>>) => {
          const result = [...records].reverse().find((r) => r.type === "result");
          return typeof result?.total_cost_usd === "number" ? result.total_cost_usd : undefined;
        };
        const turn = cost((await run("Say OK.")).records) ?? 0;
        expect(turn).toBeGreaterThan(0);

        const { executionPath, logPath } = freshCase();
        const killed = track(acpManager(doorId, logPath, executionPath));
        killed.on("exit", () => {});
        await killed.spawn(
          createTestCodon({
            id: `${doorId}-killed`,
            name: "killed",
            model: "anthropic/claude-haiku-4-5",
            continuationMode: "fresh",
            promptFile: "unused-by-harness.md",
          }),
          null,
          { prompt: "STALL", systemPrompt: null },
        );
        const deadline = Date.now() + 10_000;
        while (!readLog(logPath).some((r) => r.type === "assistant") && Date.now() < deadline) {
          await sleep(25);
        }
        const sessionId = String(readLog(logPath).find((r) => r.session_id)?.session_id);
        await within(killed.forceKill(), 2000);
        killed.removeAllListeners();

        const next = await run("Say OK.", { resume: sessionId, continuation: true, logPath });
        expect(next.outcome).toEqual({ exitCode: 0, contextExceeded: false });
        expect(cost(next.records)).toBeCloseTo(turn, 10);
      }, 30_000);

      test("a continuation whose session can't be resumed fails the codon, never a fresh session", async () => {
        const { outcome, records } = await run("Say OK.", {
          resume: "no-such-session",
          continuation: true,
        });
        expect(outcome.exitCode).toBe(1);
        expect(outcome.failure?.message).toContain("couldn't be resumed");
        expect(records).toMatchObject([{ type: "result", is_error: true }]);
      }, 30_000);

      test("an authentication error (-32000) is a permanent failure", async () => {
        const { outcome } = await run("AUTH-FAIL");
        expect(outcome.exitCode).toBe(1);
        expect(outcome.failure).toMatchObject({ type: "api-error", retriable: false });
      }, 30_000);

      test("the agent exiting mid-turn is an error result carrying its stderr", async () => {
        const { outcome, records } = await run("CRASH");
        expect(outcome.exitCode).toBe(1);
        expect(outcome.failure?.message).toContain("MOCK-CRASH");
        expect(records.at(-1)).toMatchObject({ type: "result", is_error: true });
      }, 30_000);

      test("a session that ignores the model fails the attempt (permanently)", async () => {
        const { outcome } = await run("Say OK.", { env: { MOCK_ACP_IGNORE_MODEL: "1" } });
        expect(outcome.exitCode).toBe(1);
        expect(outcome.failure).toMatchObject({ retriable: false });
        expect(outcome.failure?.message).toContain("not the requested 'claude-haiku-4-5'");
      }, 30_000);

      test.if(doorId === "claude-code")(
        "a raw init naming another model fails the attempt",
        async () => {
          const { outcome, records } = await run("Say OK.", {
            env: { MOCK_ACP_INIT_MODEL: "claude-opus-5-5" },
          });
          expect(outcome.exitCode).toBe(1);
          expect(outcome.failure?.message).toContain("runs 'claude-opus-5-5'");
          expect(records.at(-1)).toMatchObject({ type: "result", is_error: true });
        },
        30_000,
      );
    });
  }
});
