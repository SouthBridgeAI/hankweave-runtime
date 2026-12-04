import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { type AttemptOutcome, BaseProcessManager } from "../../server/harness/process-manager.js";
import { type LogMessage, logMessageSchema } from "../../server/types/codon-log-schema.js";
import { Logger } from "../../server/utils.js";

/** Expose only the shared lifecycle; no SDK or replay implementation participates. */
class RecordingManager extends BaseProcessManager {
  constructor(
    logPath: string,
    private readonly stream?: Writable,
  ) {
    super(new Logger(path.join(path.dirname(logPath), "server.log")), logPath);
  }

  protected override createLogStream(append: boolean): Writable {
    return this.stream ?? super.createLogStream(append);
  }

  open(append = false): void {
    this.openLog(append);
  }

  record(message: Record<string, unknown>): Promise<void> {
    return this.recordMessage(message);
  }

  replay(line: string): Promise<void> {
    return this.recordReplayLine(line);
  }

  finish(): Promise<void> {
    return this.finishLog();
  }

  async complete(exitCode = 0): Promise<void> {
    await this.finishLog();
    this.emitExit(exitCode);
  }

  /** Detection is harness-internal (the verdict rides on exit); exposed here to assert on it. */
  public override detectContextExceeded(): boolean {
    return super.detectContextExceeded();
  }

  abort(): void {
    this.abortLog();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function init(sessionId = "session-1") {
  return {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    cwd: "/workspace",
    model: "mock-model",
    tools: ["Read"],
    permissionMode: "bypassPermissions",
    apiKeySource: "none",
    // mcp_servers is deliberately absent: delivery must apply the schema default.
  };
}

type WriteCallback = (error?: Error | null) => void;
const exhaustion = {
  type: "system",
  subtype: "compact_boundary",
  compact_metadata: { trigger: "auto" },
};

describe("BaseProcessManager direct recording", () => {
  let tempDir: string;
  let logPath: string;
  const managers: RecordingManager[] = [];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-recording-"));
    logPath = path.join(tempDir, "logs", "codon.jsonl");
  });

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      manager.abort();
      await manager.dispose();
    }
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  function setup(stream?: Writable) {
    const manager = new RecordingManager(logPath, stream);
    managers.push(manager);
    const messages: LogMessage[] = [];
    manager.on("message", (message) => messages.push(message));
    return { manager, messages };
  }

  test("records and delivers full schema values exactly once before exit, without polling", async () => {
    const { manager, messages } = setup();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, "old log must be replaced\n");
    const events: string[] = [];
    const visibleDuringDelivery: string[] = [];
    manager.on("message", () => {
      events.push("message");
      visibleDuringDelivery.push(fs.readFileSync(logPath, "utf-8"));
    });
    let logAtExit = "";
    manager.on("exit", () => {
      events.push("exit");
      logAtExit = fs.readFileSync(logPath, "utf-8");
    });
    manager.open();
    const first = init("first");
    const writes = [manager.record(first), manager.record(init("second"))];
    // The accepted record must not retain mutable references to the producer's data.
    first.session_id = "mutated";
    first.tools.push("Bash");
    expect(messages).toEqual([]);
    await manager.complete();
    await Promise.all(writes);

    const raw = logAtExit
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(raw.map((record) => record.session_id)).toEqual(["first", "second"]);
    expect(raw[0].tools).toEqual(["Read"]);
    expect(raw[0].timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(raw[0].mcp_servers).toBeUndefined();
    expect(messages).toEqual(raw.map((record) => logMessageSchema.parse(record)));
    expect(messages[0]).toMatchObject({ mcp_servers: [] });
    expect(events).toEqual(["message", "message", "exit"]);
    expect(visibleDuringDelivery[0]).toContain('"session_id":"first"');
    expect(visibleDuringDelivery[1]).toBe(logAtExit);
    expect(manager.detectContextExceeded()).toBe(false);
    expect(messages).toHaveLength(2);
  });

  test("completion waits for ordered write callbacks and final stream closure", async () => {
    const firstWrite = deferred<WriteCallback>();
    const finalWrite = deferred<WriteCallback>();
    const written: string[] = [];
    const stream = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        written.push(chunk.toString());
        if (written.length === 1) firstWrite.resolve(callback);
        else callback();
      },
      final(callback) {
        finalWrite.resolve(callback);
      },
    });
    const { manager, messages } = setup(stream);
    manager.open();
    const first = manager.record(init("first"));
    const second = manager.record(init("second"));
    let completed = false;
    const completion = manager.finish().then(() => {
      completed = true;
    });
    const acknowledge = await firstWrite.promise;
    expect(written).toHaveLength(1);
    expect(messages).toEqual([]);
    expect(completed).toBe(false);
    await expect(manager.record(init("too late"))).rejects.toThrow("Recording is not open");
    acknowledge();
    await Promise.all([first, second]);
    const close = await finalWrite.promise;
    expect(messages).toMatchObject([{ session_id: "first" }, { session_id: "second" }]);
    expect(completed).toBe(false);
    expect(() => manager.open(true)).toThrow("Previous recording has not finished");
    close();
    await completion;
    expect(stream.closed).toBe(true);
  });

  test("replay preserves raw lines and timestamps while excluding invalid records from delivery", async () => {
    const { manager, messages } = setup();
    const validLine = `  ${JSON.stringify({ ...init(), timestamp: "2001-01-01T00:00:00Z" })}  \r`;
    const lines = [validLine, "not json", "null", '{"type":"system","subtype":"init"}', ""];
    manager.open();
    for (const line of lines) void manager.replay(line);
    await manager.finish();
    expect(fs.readFileSync(logPath, "utf-8")).toBe(`${lines.join("\n")}\n`);
    expect(messages).toEqual([logMessageSchema.parse(JSON.parse(validLine))]);
    expect(messages[0]).toMatchObject({ timestamp: "2001-01-01T00:00:00Z", mcp_servers: [] });
  });

  test("exhaustion becomes observable after the write, before message listeners run", async () => {
    const pending = deferred<WriteCallback>();
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        pending.resolve(callback);
      },
    });
    const { manager } = setup(stream);
    const duringDelivery: boolean[] = [];
    manager.on("message", () => duringDelivery.push(manager.detectContextExceeded()));
    manager.open();
    const writing = manager.record(exhaustion);
    const acknowledge = await pending.promise;
    expect(manager.detectContextExceeded()).toBe(false);
    acknowledge();
    await writing;
    expect(duringDelivery).toEqual([true]);
    expect(manager.detectContextExceeded()).toBe(true);
  });

  test("queries and exit use recorded exhaustion without reading the file or redelivering messages", async () => {
    const { manager, messages } = setup();
    const exits: boolean[] = [];
    manager.on("exit", ({ contextExceeded }) => exits.push(contextExceeded));
    manager.open();
    await manager.replay(JSON.stringify(exhaustion));
    await manager.finish();
    const read = spyOn(fs, "readFileSync").mockImplementation(() => {
      throw new Error("exhaustion detection must not read the log");
    });
    try {
      expect(manager.detectContextExceeded()).toBe(true);
      await manager.complete();
      await manager.dispose();
      expect(manager.detectContextExceeded()).toBe(true);
      expect(exits).toEqual([true]);
      expect(messages).toHaveLength(1);
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  test("exhaustion stays sticky across extensions and resets for a fresh log", async () => {
    const { manager } = setup();
    manager.open();
    await manager.record(exhaustion);
    await manager.finish();
    manager.open(true);
    expect(manager.detectContextExceeded()).toBe(true);
    await manager.record(init("extension"));
    await manager.finish();
    expect(manager.detectContextExceeded()).toBe(true);
    manager.open();
    expect(manager.detectContextExceeded()).toBe(false);
    await manager.record(init("fresh"));
    await manager.finish();
    expect(manager.detectContextExceeded()).toBe(false);
  });

  test("manual compaction and invalid exhaustion records do not set the flag", async () => {
    const { manager, messages } = setup();
    manager.open();
    await manager.replay('{"type":"result","is_error":true,"result":"Prompt is too long"}');
    await manager.replay('{"type":"system","subtype":"compact_boundary",');
    await manager.record({ ...exhaustion, compact_metadata: { trigger: 42 } });
    await manager.record({ ...exhaustion, compact_metadata: { trigger: "manual" } });
    await manager.finish();
    expect(messages).toHaveLength(1);
    expect(manager.detectContextExceeded()).toBe(false);
  });

  test("a result stamped context_overflow sets the flag, with or without is_error", async () => {
    const stamped = (extra: Record<string, unknown>) => ({
      type: "result",
      duration_ms: 1,
      duration_api_ms: 1,
      num_turns: 1,
      session_id: "session-1",
      context_overflow: true,
      ...extra,
    });
    const { manager } = setup();
    manager.open();
    await manager.record(stamped({ subtype: "error", is_error: true, result: "rejected" }));
    await manager.finish();
    expect(manager.detectContextExceeded()).toBe(true);

    manager.open();
    await manager.record(stamped({ subtype: "success", is_error: false, result: "" }));
    await manager.finish();
    expect(manager.detectContextExceeded()).toBe(true);
  });

  test("provider overflow wording without the stamp is not a signal", async () => {
    // The harness stamps from pi's own detector; nothing here matches prose,
    // so a log recorded before the stamp existed carries no overflow signal.
    const { manager } = setup();
    manager.open();
    for (const text of [
      "Codex error: Your input exceeds the context window of this model.",
      "Prompt is too long",
      '400: {"code":"context_length_exceeded"}',
    ]) {
      await manager.record({
        type: "result",
        subtype: "error",
        is_error: true,
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        session_id: "session-1",
        result: text,
      });
    }
    await manager.record({
      type: "result",
      subtype: "error",
      is_error: true,
      duration_ms: 1,
      duration_api_ms: 1,
      num_turns: 1,
      session_id: "session-1",
      result: "503",
      context_overflow: false,
    });
    await manager.finish();
    expect(manager.detectContextExceeded()).toBe(false);
  });

  test("finishing is idempotent and an extension appends without redelivering prior records", async () => {
    const { manager, messages } = setup();
    manager.open();
    void manager.record(init("first"));
    const finish = manager.finish();
    expect(manager.finish()).toBe(finish);
    await finish;
    const original = fs.readFileSync(logPath, "utf-8");
    manager.open(true);
    void manager.record(init("extension"));
    await manager.finish();
    expect(fs.readFileSync(logPath, "utf-8").startsWith(original)).toBe(true);
    expect(messages).toMatchObject([{ session_id: "first" }, { session_id: "extension" }]);
    await manager.dispose();
    await manager.dispose();
    manager.detectContextExceeded();
    expect(messages).toHaveLength(2);
    expect(() => manager.open(true)).toThrow("Recording has been disposed");
  });

  test("disposal drains accepted writes but suppresses in-flight and queued delivery", async () => {
    const firstWrite = deferred<WriteCallback>();
    const written: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        written.push(chunk.toString());
        if (written.length === 1) firstWrite.resolve(callback);
        else callback();
      },
    });
    const { manager, messages } = setup(stream);
    manager.open();
    const writes = [manager.record(init("first")), manager.record(exhaustion)];
    const acknowledge = await firstWrite.promise;
    const disposing = manager.dispose();
    const again = manager.dispose();
    await expect(manager.record(init())).rejects.toThrow("Recording is not open");
    acknowledge();
    await Promise.all([...writes, disposing, again]);
    expect(written).toHaveLength(2);
    expect(stream.closed).toBe(true);
    expect(messages).toEqual([]);
    expect(manager.detectContextExceeded()).toBe(true);
    expect(() => manager.open()).toThrow("Recording has been disposed");
  });

  test("abort releases a stalled write and suppresses its late callback and queued records", async () => {
    const firstWrite = deferred<WriteCallback>();
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        firstWrite.resolve(callback);
      },
    });
    const { manager, messages } = setup(stream);
    manager.open();
    const writing = manager.record(exhaustion);
    const queued = manager.record(exhaustion);
    const acknowledge = await firstWrite.promise;
    const completion = manager.finish();
    manager.abort();
    await expect(writing).rejects.toThrow("closed before the record was written");
    await queued;
    await completion;
    await manager.dispose();
    acknowledge();
    expect(messages).toEqual([]);
    expect(manager.detectContextExceeded()).toBe(false);
    expect(stream.closed).toBe(true);
  });

  test("abort also releases a completion barrier already waiting for stream finalization", async () => {
    const finalWrite = deferred<WriteCallback>();
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(callback) {
        finalWrite.resolve(callback);
      },
    });
    const { manager } = setup(stream);
    manager.open();
    await manager.record(init());
    const completion = manager.finish();
    const close = await finalWrite.promise;
    manager.abort();
    await completion;
    await manager.dispose();
    close();
  });

  test("write failure rejects both callers and completion, with no later delivery or exit", async () => {
    const failure = new Error("disk full");
    let writeCount = 0;
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        writeCount++;
        callback(failure);
      },
    });
    const { manager, messages } = setup(stream);
    let exited = false;
    manager.on("exit", () => {
      exited = true;
    });
    manager.open();
    const first = manager.record(exhaustion);
    const second = manager.record(exhaustion);
    await expect(first).rejects.toBe(failure);
    await expect(second).rejects.toBe(failure);
    await expect(manager.complete()).rejects.toBe(failure);
    await manager.dispose();
    await manager.dispose();
    expect(stream.closed).toBe(true);
    expect(() => manager.open()).toThrow("Recording has been disposed");
    // Disposal does not erase the failure from the attempt's completion barrier.
    await expect(manager.complete()).rejects.toBe(failure);
    expect(writeCount).toBe(1);
    expect(messages).toEqual([]);
    expect(exited).toBe(false);
    expect(manager.detectContextExceeded()).toBe(false);
  });

  test("asynchronous file-open failure reaches completion even without any records", async () => {
    const { manager, messages } = setup();
    fs.mkdirSync(logPath, { recursive: true }); // a directory cannot be opened as the log
    manager.open();
    await expect(manager.finish()).rejects.toThrow();
    expect(messages).toEqual([]);
  });

  test("a finalization failure cannot produce a successful exit", async () => {
    const failure = new Error("final flush failed");
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
      final(callback) {
        callback(failure);
      },
    });
    const { manager, messages } = setup(stream);
    let exited = false;
    manager.on("exit", () => {
      exited = true;
    });
    manager.open();
    void manager.record(init());
    await expect(manager.complete()).rejects.toBe(failure);
    await manager.dispose();
    await manager.dispose();
    expect(stream.closed).toBe(true);
    expect(messages).toHaveLength(1);
    expect(exited).toBe(false);
  });

  test("unawaited serialization failure is retained by the completion barrier", async () => {
    const { manager, messages } = setup();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    manager.open();
    void manager.record(circular);
    void manager.record(init("must not be delivered"));
    await expect(manager.finish()).rejects.toThrow();
    expect(messages).toEqual([]);
  });

  test("a throwing message listener fails completion instead of being swallowed as invalid JSON", async () => {
    const { manager } = setup();
    const failure = new Error("consumer failed");
    manager.on("message", () => {
      throw failure;
    });
    manager.open();
    await expect(manager.record(init())).rejects.toBe(failure);
    await expect(manager.finish()).rejects.toBe(failure);
  });

  test("disposal before opening is terminal too", async () => {
    const { manager } = setup();
    await manager.dispose();
    expect(() => manager.open()).toThrow("Recording has been disposed");
  });

  describe("exit verdict from the recorded result", () => {
    const resultBase = {
      type: "result",
      duration_ms: 1,
      duration_api_ms: 1,
      num_turns: 1,
      session_id: "session-1",
    };
    const successResult = { ...resultBase, subtype: "success", is_error: false, result: "Done." };
    const errorResult = (text: string, extra: Record<string, unknown> = {}) => ({
      ...resultBase,
      subtype: "error",
      is_error: true,
      result: text,
      ...extra,
    });

    function observeExits(manager: RecordingManager) {
      const exits: AttemptOutcome[] = [];
      manager.on("exit", (outcome) => exits.push(outcome));
      return exits;
    }

    test("a success result exits without a failure", async () => {
      const { manager } = setup();
      const exits = observeExits(manager);
      manager.open();
      await manager.record(init());
      await manager.record(successResult);
      await manager.complete();
      expect(exits).toEqual([{ exitCode: 0, contextExceeded: false }]);
    });

    test("an error result is classified from its text", async () => {
      const { manager } = setup();
      const exits = observeExits(manager);
      manager.open();
      await manager.record(init());
      await manager.record(errorResult("API Error: Your credit balance is too low."));
      await manager.complete(1);
      expect(exits).toHaveLength(1);
      expect(exits[0].exitCode).toBe(1);
      expect(exits[0].failure).toMatchObject({ type: "api-error", retriable: false });
      expect(exits[0].failure?.message).toContain("credit balance");
    });

    test("the disguised shape (subtype success + is_error) is an error result", async () => {
      const { manager } = setup();
      const exits = observeExits(manager);
      manager.open();
      await manager.record({
        ...successResult,
        is_error: true,
        result: "API Error: The socket connection was closed unexpectedly.",
      });
      await manager.complete();
      expect(exits[0].failure).toMatchObject({ type: "api-error", retriable: true });
    });

    test("a passthrough `error` field classifies when `result` is empty", async () => {
      const { manager } = setup();
      const exits = observeExits(manager);
      manager.open();
      await manager.record(errorResult("", { error: "401 Unauthorized: invalid api key" }));
      await manager.complete(1);
      expect(exits[0].failure).toMatchObject({ type: "api-error", retriable: false });
    });

    test("an error result with no text is a generic retriable failure, not silence", async () => {
      const { manager } = setup();
      const exits = observeExits(manager);
      manager.open();
      await manager.record(errorResult(""));
      await manager.complete(1);
      expect(exits[0].failure).toMatchObject({ type: "api-error", retriable: true });
      expect(exits[0].failure?.message).toContain("no message");
    });

    test("no result at all yields no failure: the runtime's backstop owns that case", async () => {
      const { manager } = setup();
      const exits = observeExits(manager);
      manager.open();
      await manager.record(init());
      await manager.complete(1);
      expect(exits).toEqual([{ exitCode: 1, contextExceeded: false }]);
    });

    test("exhaustion and the failure are reported together; neither hides the other", async () => {
      // Auto-compaction followed by an unrelated 503 in an ordinary codon must
      // keep its retriable failure: whether exhaustion counts as completion is
      // the runtime's decision, per codon.
      const { manager } = setup();
      const exits = observeExits(manager);
      manager.open();
      await manager.record(init());
      await manager.record(exhaustion);
      await manager.record(errorResult("API Error: 503 Service Unavailable"));
      await manager.complete(1);
      expect(exits[0].contextExceeded).toBe(true);
      expect(exits[0].failure).toMatchObject({ type: "api-error", retriable: true });
    });

    test("result evidence is per attempt: an extension does not inherit the previous result", async () => {
      const { manager } = setup();
      const exits = observeExits(manager);
      manager.open();
      await manager.record(init());
      await manager.record(errorResult("API Error: 500 Internal Server Error"));
      await manager.complete(1);
      expect(exits[0].failure).toBeDefined();

      // Append-mode extension that ends without any result.
      manager.open(true);
      await manager.record(init("extension"));
      await manager.complete(0);
      expect(exits[1]).toEqual({ exitCode: 0, contextExceeded: false });

      // And a success in the next extension does not inherit the first failure either.
      manager.open(true);
      await manager.record(successResult);
      await manager.complete(0);
      expect(exits[2]).toEqual({ exitCode: 0, contextExceeded: false });
    });
  });
});
