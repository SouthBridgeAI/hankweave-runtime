import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { ReplayProcessManager } from "../../server/harness/replay-process-manager.js";
import { type LogMessage, logMessageSchema } from "../../server/types/codon-log-schema.js";
import { Logger } from "../../server/utils.js";
import { createTestCodon } from "../utils/test-codon-factory.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function init(sessionId = "replay-session") {
  return {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    cwd: "/workspace",
    tools: ["Read"],
    model: "mock",
    permissionMode: "bypassPermissions",
    apiKeySource: "none",
  };
}

const result = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "OK",
  duration_ms: 1,
  duration_api_ms: 1,
  num_turns: 1,
  session_id: "replay-session",
  total_cost_usd: 0,
};
const codon = createTestCodon({
  id: "replay-test",
  name: "Replay test",
  continuationMode: "fresh",
  model: "anthropic/claude-sonnet-5-5",
  promptText: "irrelevant",
});
type WriteCallback = (error?: Error | null) => void;

class ReplayWithStream extends ReplayProcessManager {
  stream?: Writable;
  protected override createLogStream(append: boolean): Writable {
    return this.stream ?? super.createLogStream(append);
  }
}

describe("ReplayProcessManager direct recording", () => {
  let dir: string;
  let logPath: string;
  const managers: ReplayWithStream[] = [];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-replay-"));
    logPath = path.join(dir, "logs", "codon.jsonl");
  });

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      await manager.forceKill();
      await manager.dispose();
    }
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  function setup(source: string, stream?: Writable, speed = 0) {
    const sourcePath = path.join(dir, "source.jsonl");
    fs.writeFileSync(sourcePath, source);
    const manager = new ReplayWithStream(
      dir,
      new Logger(path.join(dir, "server.log")),
      logPath,
      sourcePath,
      speed,
    );
    manager.stream = stream;
    managers.push(manager);
    const messages: LogMessage[] = [];
    const exits: number[] = [];
    const errors: Error[] = [];
    const done = deferred<void>();
    manager.on("message", (message) => messages.push(message));
    manager.on("exit", ({ exitCode }) => {
      exits.push(exitCode);
      done.resolve();
    });
    manager.on("error", (error) => {
      errors.push(error);
      done.resolve();
    });
    return { manager, messages, exits, errors, done: done.promise, sourcePath };
  }

  test("preserves nonblank source bytes and timestamps but delivers only schema-valid records", async () => {
    const first = `  ${JSON.stringify({ ...init(), timestamp: "2026-01-01T00:00:00.000Z" })}\r`;
    const last = JSON.stringify(result);
    const lines = [first, "{broken JSON", "null", '{"type":"unknown"}', last];
    const { manager, messages, errors, done } = setup(`${lines.join("\n")}\n\n  \n`);
    let atExit = "";
    manager.on("exit", () => {
      atExit = fs.readFileSync(logPath, "utf8");
    });
    await manager.spawn(codon, null, { prompt: "", systemPrompt: null });
    await done;
    expect(errors).toEqual([]);
    expect(atExit).toBe(`${lines.join("\n")}\n`);
    expect(messages).toEqual([
      logMessageSchema.parse(JSON.parse(first)),
      logMessageSchema.parse(result),
    ]);
    expect(messages[0]).toMatchObject({ mcp_servers: [], timestamp: "2026-01-01T00:00:00.000Z" });
  });

  test("extensions continue after each result boundary and append exactly once", async () => {
    // Even a schema-invalid result retains its historical segment boundary.
    const segments = [
      [init("first"), { type: "result" }],
      [init("second"), result],
    ];
    const raw = segments.flat().map((value) => JSON.stringify(value));
    const { manager, messages, exits, errors, done } = setup(`${raw.join("\n")}\n`);
    await manager.spawn(codon, null, { prompt: "", systemPrompt: null });
    await done;
    expect(fs.readFileSync(logPath, "utf8")).toBe(`${raw.slice(0, 2).join("\n")}\n`);
    expect(messages).toEqual([logMessageSchema.parse(init("first"))]);
    const extension = deferred<void>();
    manager.once("exit", () => extension.resolve());
    await manager.spawn(codon, null, { prompt: "continue", systemPrompt: null, isExtension: true });
    await extension.promise;
    expect(fs.readFileSync(logPath, "utf8")).toBe(`${raw.join("\n")}\n`);
    expect(messages).toEqual(
      [init("first"), init("second"), result].map((value) => logMessageSchema.parse(value)),
    );
    expect(exits).toEqual([0, 0]);
    expect(errors).toEqual([]);
  });

  test.each(["", `${JSON.stringify(init())}\n`])(
    "EOF closes a source without a result: %j",
    async (source) => {
      const { manager, exits, errors, done } = setup(source);
      await manager.spawn(codon, null, { prompt: "", systemPrompt: null });
      await done;
      await manager.kill();
      expect(fs.readFileSync(logPath, "utf8")).toBe(source);
      expect(manager.isRunning()).toBe(false);
      expect(exits).toEqual([0]);
      expect(errors).toEqual([]);
    },
  );

  test("missing source rejects startup without opening a recording", async () => {
    const { manager, sourcePath } = setup("");
    fs.unlinkSync(sourcePath);
    await expect(manager.spawn(codon, null, { prompt: "", systemPrompt: null })).rejects.toThrow(
      "Replay source log not found",
    );
    expect(manager.isRunning()).toBe(false);
    expect(fs.existsSync(logPath)).toBe(false);
  });

  test("concurrent graceful kills drain an accepted write before one exit", async () => {
    const pending = deferred<WriteCallback>();
    const writes: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        writes.push(chunk.toString());
        pending.resolve(callback);
      },
    });
    const { manager, messages, exits, errors } = setup(
      [init(), result].map((value) => JSON.stringify(value)).join("\n"),
      stream,
    );
    await manager.spawn(codon, null, { prompt: "", systemPrompt: null });
    const acknowledge = await pending.promise;
    const kills = [manager.kill(), manager.kill()];
    expect(messages).toEqual([]);
    expect(exits).toEqual([]);
    acknowledge();
    await Promise.all(kills);
    expect(writes).toHaveLength(1);
    expect(messages).toEqual([logMessageSchema.parse(init())]);
    expect(exits).toEqual([0]);
    expect(errors).toEqual([]);
    expect(stream.closed).toBe(true);
  });

  test.each(["write", "final"] as const)(
    "%s failures emit a local error without success exit",
    async (stage) => {
      const failure = new Error(`replay ${stage} failed`);
      const stream = new Writable({
        write(_chunk, _encoding, callback) {
          callback(stage === "write" ? failure : undefined);
        },
        final(callback) {
          callback(failure);
        },
      });
      const { manager, messages, exits, errors, done } = setup(JSON.stringify(result), stream);
      await manager.spawn(codon, null, { prompt: "", systemPrompt: null });
      await done;
      expect(manager.isRunning()).toBe(false);
      expect(messages).toHaveLength(stage === "write" ? 0 : 1);
      expect(exits).toEqual([]);
      expect(errors).toEqual([failure]);
      // Disposal logs the retained failure instead of rejecting, so cleanup can finish.
      await manager.dispose();
      await manager.dispose();
      expect(stream.closed).toBe(true);
    },
  );

  test("forceKill releases a blocked write and suppresses its late callback", async () => {
    const pending = deferred<WriteCallback>();
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        pending.resolve(callback);
      },
    });
    const { manager, messages, exits, errors } = setup(JSON.stringify(init()), stream);
    await manager.spawn(codon, null, { prompt: "", systemPrompt: null });
    const acknowledge = await pending.promise;
    await manager.forceKill();
    await manager.dispose();
    acknowledge();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(manager.isRunning()).toBe(false);
    expect(messages).toEqual([]);
    expect(exits).toEqual([]);
    expect(errors).toEqual([]);
    await expect(manager.spawn(codon, null, { prompt: "", systemPrompt: null })).rejects.toThrow(
      "disposed",
    );
  });

  test("a result closes immediately without scheduling a parser catch-up delay", async () => {
    const { manager, done, exits } = setup(JSON.stringify(result), undefined, 60_000);
    const timer = spyOn(globalThis, "setTimeout");
    try {
      await manager.spawn(codon, null, { prompt: "", systemPrompt: null });
      await done;
      expect(exits).toEqual([0]);
      expect(timer).not.toHaveBeenCalled();
    } finally {
      timer.mockRestore();
    }
  });

  test.each([false, true])(
    "inter-record pacing uses recorded timestamps when present: %j",
    async (timestamped) => {
      const first = { ...init(), ...(timestamped ? { timestamp: "2026-01-01T00:00:00Z" } : {}) };
      const last = { ...result, ...(timestamped ? { timestamp: "2026-01-01T00:01:00Z" } : {}) };
      const { manager } = setup(
        [first, last].map((value) => JSON.stringify(value)).join("\n"),
        undefined,
        17_000,
      );
      const delivered = deferred<void>();
      manager.once("message", () => delivered.resolve());
      const timer = spyOn(globalThis, "setTimeout");
      try {
        await manager.spawn(codon, null, { prompt: "", systemPrompt: null });
        await delivered.promise;
        // Let the continuation after recording install its timer, without sleeping
        // through the actual replay gap.
        await new Promise<void>((resolve) => setImmediate(resolve));
        const configuredCap = Number.parseInt(process.env.HANKWEAVE_REPLAY_MAX_DELAY_MS ?? "", 10);
        const cap = Number.isFinite(configuredCap) && configuredCap >= 0 ? configuredCap : 5000;
        expect(timer.mock.calls[0]?.[1]).toBe(timestamped ? Math.min(60_000, cap) : 17_000);
      } finally {
        timer.mockRestore();
        await manager.dispose();
      }
    },
  );
});
