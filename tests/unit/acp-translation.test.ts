/**
 * ACP → codon log (server/harness/acp/translation.ts), fed the real traffic
 * the ACP vetting recorded: Claude Code's raw Agent SDK messages and plain
 * session updates, and codex-acp's plain updates (tests/fixtures/acp-transcripts/,
 * copies of intermediates/73-embeddable-hankweave/probe/results/*\/transcript.jsonl,
 * which releases strip).
 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  AcpUpdateTranslator,
  isOverflowText,
  type LogRecord,
  RAW_MESSAGE_METHOD,
  RawSessionState,
  rawRecord,
  sessionTotals,
  syntheticInit,
} from "../../server/harness/acp/translation.js";
import { logMessageSchema } from "../../server/types/codon-log-schema.js";

const RESULTS = path.resolve(import.meta.dir, "../fixtures/acp-transcripts");

interface TranscriptLine {
  agent: string;
  dir: string;
  msg: {
    id?: unknown;
    method?: string;
    params?: { message?: Record<string, unknown>; update?: Record<string, unknown> };
    result?: { sessionId?: string };
  };
}

function transcript(run: string): TranscriptLine[] {
  return (
    fs
      .readFileSync(path.join(RESULTS, `${run}.jsonl`), "utf-8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as TranscriptLine)
      // The probe also recorded lines an agent printed that weren't JSON-RPC.
      .filter((line) => line.msg !== undefined)
  );
}

const claude = transcript("claude-bundled-cli");
const rawMessages = claude
  .filter((line) => line.msg.method === RAW_MESSAGE_METHOD)
  .map((line) => line.msg.params?.message as Record<string, unknown>);

/** Every session update one agent connection sent, in order. */
function updates(lines: TranscriptLine[], agent: string): Array<Record<string, unknown>> {
  return lines
    .filter((line) => line.agent === agent && line.msg.method === "session/update")
    .map((line) => line.msg.params?.update as Record<string, unknown>);
}

function expectValid(records: LogRecord[]): void {
  for (const record of records) {
    const parsed = logMessageSchema.safeParse(record);
    if (!parsed.success)
      throw new Error(`${JSON.stringify(record).slice(0, 300)}: ${parsed.error.message}`);
  }
}

function contentOf(record: LogRecord): Array<Record<string, unknown>> {
  const message = record.message as { content: Array<Record<string, unknown>> };
  return message.content;
}

describe("raw Claude messages (rawRecord)", () => {
  test("the probe's raw messages: the kept ones are valid codon-log records", () => {
    expect(rawMessages.length).toBeGreaterThan(100);
    const kept = rawMessages
      .map((message) => rawRecord(message))
      .filter((record): record is LogRecord => record !== undefined);
    expect(kept.length).toBeGreaterThan(30);
    expectValid(kept);
    const types = new Set(
      kept.map((record) => `${record.type}${record.subtype ? `/${record.subtype}` : ""}`),
    );
    expect([...types].sort()).toEqual([
      "assistant",
      "result/error_during_execution",
      "result/success",
      "system/compact_boundary",
      "system/init",
      "user",
    ]);
  });

  test("system messages other than init and compact_boundary, stream events and lifecycle frames are dropped", () => {
    const dropped = rawMessages.filter((message) => rawRecord(message) === undefined);
    const kinds = new Set(dropped.map((message) => `${message.type}/${message.subtype ?? ""}`));
    for (const kind of [
      "system/status",
      "system/thinking_tokens",
      "system/session_state_changed",
      "stream_event/",
      "command_lifecycle/",
    ]) {
      expect(kinds.has(kind)).toBe(true);
    }
    expect([...kinds].some((kind) => kind === "system/init" || kind.startsWith("assistant"))).toBe(
      false,
    );
  });

  test("the user message that echoes the prompt (isReplay) is dropped; tool results are kept verbatim", () => {
    const users = rawMessages.filter((message) => message.type === "user");
    const echo = users.find((message) => message.isReplay === true);
    const toolResult = users.find((message) => message.tool_use_result !== undefined);
    expect(echo && rawRecord(echo)).toBeUndefined();
    expect(toolResult && rawRecord(toolResult)).toEqual({ ...toolResult });
  });

  test("a failed tool's result carries the failure in its content, as pi's do; a successful one is unchanged", () => {
    // Claude Code 2.1.333's shape for a failed Read (Doc2DB-Bench run, 8 Dec 2026): is_error
    // beside a string content, where the runtime, reading pi's shape, never saw it.
    const failed = {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            content: "EISDIR: illegal operation on a directory, read '/work/agentRoot'",
            is_error: true,
            tool_use_id: "toolu_01NLPbUqeGt912iZFDhCGLov",
          },
          {
            type: "tool_result",
            content: [{ type: "text", text: "File content exceeds maximum allowed size" }],
            is_error: true,
            tool_use_id: "toolu_02",
          },
          { type: "tool_result", content: "ok", tool_use_id: "toolu_03" },
        ],
      },
      session_id: "efad642a-c160-4456-a474-12a68bf0b3dc",
    };
    const record = rawRecord(failed);
    expect(record).toBeDefined();
    if (!record) return;
    expectValid([record]);
    expect(contentOf(record).map((block) => block.content)).toEqual([
      { is_error: true, error: "EISDIR: illegal operation on a directory, read '/work/agentRoot'" },
      { is_error: true, error: "File content exceeds maximum allowed size" },
      "ok",
    ]);
    expect(record.session_id).toBe(failed.session_id);
  });

  test("an API message's usage is recorded once, on its first block, however many blocks it has", () => {
    const state = new RawSessionState();
    const kept = rawMessages
      .map((message) => rawRecord(message, state))
      .filter((record): record is LogRecord => record?.type === "assistant");
    expectValid(kept);
    const usageCarriers = new Map<string, number>();
    for (const record of kept) {
      const message = record.message as { id: string; usage?: unknown };
      if (message.usage) usageCarriers.set(message.id, (usageCarriers.get(message.id) ?? 0) + 1);
    }
    const ids = new Set(kept.map((record) => (record.message as { id: string }).id));
    // The probe's turns had several blocks per API message (thinking, then a tool call).
    expect(kept.length).toBeGreaterThan(ids.size);
    expect([...usageCarriers.values()].every((count) => count === 1)).toBe(true);
    expect(usageCarriers.size).toBe(ids.size);
  });

  test("a result with num_turns 0 (a resumed session's placeholder) is dropped", () => {
    const real = rawMessages.find(
      (message) => message.type === "result" && message.subtype === "success",
    );
    expect(real).toBeDefined();
    expect(rawRecord(real)).toMatchObject({ type: "result", num_turns: real?.num_turns });
    expect(rawRecord({ ...real, num_turns: 0 })).toBeUndefined();
  });

  test("a resumed session's result bills the codon's own turns, not the session's cumulative total", () => {
    // Measured on claude-agent-acp 0.114.0 / Claude Code 2.1.333: after
    // session/resume, result.total_cost_usd and modelUsage count the whole
    // session. The baseline is the session's last result as hankweave saw it.
    const usage = (
      input: number,
      cacheWrite: number,
      cacheRead: number,
      output: number,
      cost: number,
    ) => ({
      inputTokens: input,
      outputTokens: output,
      cacheReadInputTokens: cacheRead,
      cacheCreationInputTokens: cacheWrite,
      webSearchRequests: 0,
      costUSD: cost,
      contextWindow: 200000,
      maxOutputTokens: 64000,
    });
    const result = (numTurns: number, cost: number, modelUsage: object) => ({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: numTurns,
      result: "ok",
      total_cost_usd: cost,
      modelUsage,
    });
    const remember = new RawSessionState();
    const first = result(1, 0.02859, { "claude-haiku-4-5": usage(10, 22421, 0, 60, 0.02859) });
    expect(rawRecord(first, remember)?.total_cost_usd).toBe(0.02859);
    expect(remember.lastTotals).toEqual(sessionTotals(first));

    const state = new RawSessionState();
    state.baseline = sessionTotals(
      JSON.parse(
        JSON.stringify({
          total_cost_usd: remember.lastTotals?.cost,
          modelUsage: remember.lastTotals?.modelUsage,
        }),
      ),
    );
    const recall = rawRecord(
      result(1, 0.03163, { "claude-haiku-4-5": usage(20, 22701, 22421, 147, 0.03163) }),
      state,
    );
    expect(recall?.total_cost_usd).toBeCloseTo(0.00304, 10);
    expect(recall?.modelUsage).toEqual({
      "claude-haiku-4-5": {
        ...usage(10, 280, 22421, 87, 0.03163 - 0.02859),
        contextWindow: 200000,
        maxOutputTokens: 64000,
      },
    });

    // An extension keeps the codon's baseline: its result is the codon's running total.
    const extended = rawRecord(
      result(2, 0.03463, { "claude-haiku-4-5": usage(30, 22981, 44842, 230, 0.03463) }),
      state,
    );
    expect(extended?.total_cost_usd).toBeCloseTo(0.00604, 10);

    // A refused prompt on a resumed session cost nothing: its result repeats the total.
    const refused = new RawSessionState();
    refused.baseline = sessionTotals(
      result(1, 0.0119, { "claude-haiku-4-5": usage(5, 9000, 0, 40, 0.0119) }),
    );
    const overflow = rawRecord(
      result(1, 0.0119, { "claude-haiku-4-5": usage(5, 9000, 0, 40, 0.0119) }),
      refused,
    );
    expect(overflow).toMatchObject({ total_cost_usd: 0, modelUsage: {} });
  });

  test("a killed turn leaves the session totals alone: Claude Code's resumed total leaves it out too", () => {
    // Measured live (adapter 0.114.0, Claude Code 2.1.333, 9 Dec 2026): a turn, a turn killed
    // mid-way before its result, then a resumed turn. The resumed result's cumulative totals hold
    // the first and last turns only, so the stored baseline must stay at the last result; folding
    // the killed turn's usage into it would subtract that turn from the resumed codon's cost.
    const modelUsage = (input: number, cacheWrite: number, cacheRead: number, cost: number) => ({
      "claude-haiku-4-5": {
        inputTokens: input,
        outputTokens: 0,
        cacheReadInputTokens: cacheRead,
        cacheCreationInputTokens: cacheWrite,
        costUSD: cost,
      },
    });
    const result = (cost: number, usage: object) => ({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 1,
      result: "ok",
      total_cost_usd: cost,
      modelUsage: usage,
    });

    const first = new RawSessionState();
    const firstResult = result(0.017056, modelUsage(10, 7626, 14347, 0.0169317));
    rawRecord(firstResult, first);
    rawRecord(
      {
        type: "assistant",
        message: {
          id: "msg_killed",
          model: "claude-haiku-4-5-20251001",
          content: [{ type: "text", text: "partial" }],
          usage: { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 21973 },
        },
      },
      first,
    );
    expect(first.lastTotals).toEqual(sessionTotals(firstResult));

    const resumed = new RawSessionState();
    resumed.baseline = sessionTotals(firstResult);
    const record = rawRecord(result(0.0201561, modelUsage(20, 7942, 36578, 0.0200318)), resumed);
    expect(record?.total_cost_usd).toBeCloseTo(0.0031001, 7);
    expect(record?.modelUsage).toMatchObject({
      "claude-haiku-4-5": {
        inputTokens: 10,
        cacheReadInputTokens: 22231,
        cacheCreationInputTokens: 316,
      },
    });
  });

  test("'Prompt is too long' is stamped context_overflow; other results are not", () => {
    const results = rawMessages.filter((message) => message.type === "result");
    const overflows = results.filter((message) => message.result === "Prompt is too long");
    expect(overflows.length).toBeGreaterThan(0);
    for (const message of overflows) {
      expect(rawRecord(message)).toMatchObject({ is_error: true, context_overflow: true });
    }
    const others = results.filter((message) => message.result !== "Prompt is too long");
    for (const message of others) expect(rawRecord(message)?.context_overflow).toBeUndefined();
    // An invalid API key is an error, not exhaustion.
    const badKey = results.find((message) => String(message.result).includes("Invalid API key"));
    expect(badKey && rawRecord(badKey)).toMatchObject({ is_error: true });
    expect(badKey && rawRecord(badKey)?.context_overflow).toBeUndefined();
  });

  test("an error_during_execution result without text carries its errors as the text", () => {
    const cancelled = rawMessages.find((message) => message.subtype === "error_during_execution");
    expect(cancelled?.result).toBeUndefined();
    const record = rawRecord(cancelled);
    expect(String(record?.result)).toContain("ede_diagnostic");
    expect(logMessageSchema.safeParse(record).success).toBe(true);
  });

  test("the init reports the session id session/new answered and the model asked for", () => {
    const newSession = claude.find(
      (line) => line.agent === "A" && line.dir === "←" && line.msg.result?.sessionId,
    );
    const sessionId = newSession?.msg.result?.sessionId;
    const init = rawMessages.find((message) => message.subtype === "init");
    expect(init?.session_id).toBe(sessionId);
    expect(rawRecord(init)).toMatchObject({ session_id: sessionId, model: "claude-haiku-4-5" });
  });
});

describe("plain ACP updates (AcpUpdateTranslator)", () => {
  test("Claude's first turn: text, three tool calls with their final input, results, then the reply", () => {
    const translator = new AcpUpdateTranslator();
    translator.begin("4dafb7eb-12f4-4af8-ad2e-7149038c8889", "claude-haiku-4-5");
    // The first turn: agent A's updates until session/prompt (request 3) is answered.
    const end = claude.findIndex(
      (line) => line.agent === "A" && line.dir === "←" && line.msg.id === 3,
    );
    const firstTurn = updates(claude.slice(0, end), "A").flatMap((update) =>
      translator.observe(update),
    );
    firstTurn.push(...translator.flush());
    translator.endTurn({
      inputTokens: 34,
      outputTokens: 682,
      cachedReadTokens: 80193,
      cachedWriteTokens: 8140,
    });
    firstTurn.push(translator.result({ isError: false }));
    expectValid(firstTurn);

    const assistants = firstTurn.filter((record) => record.type === "assistant");
    const toolUses = assistants.flatMap(contentOf).filter((block) => block.type === "tool_use");
    expect(toolUses.map((block) => block.name)).toEqual(["Bash", "Write", "Read"]);
    expect(toolUses[0].input).toEqual({
      command: "echo $CODON_LABEL > env.txt",
      description: "Run echo command to write CODON_LABEL to env.txt",
    });
    expect(String((toolUses[1].input as { file_path: string }).file_path)).toEndWith("notes.txt");
    expect(contentOf(assistants[0])[0]).toEqual({
      type: "text",
      text: "I'll perform these three steps in sequence.",
    });

    const results = firstTurn.filter((record) => record.type === "user").flatMap(contentOf);
    expect(results.map((block) => block.tool_use_id)).toEqual(toolUses.map((block) => block.id));
    expect(results[0].content).toBe("(Bash completed with no output)");
    expect(String(results[2].content)).toContain("LABEL-LEVGM4");

    const result = firstTurn.at(-1);
    expect(result).toMatchObject({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 1,
      session_id: "4dafb7eb-12f4-4af8-ad2e-7149038c8889",
      usage: {
        input_tokens: 34,
        output_tokens: 682,
        cache_read_input_tokens: 80193,
        cache_creation_input_tokens: 8140,
      },
    });
    // usage_update's cost (USD, session-cumulative) is the result's cost.
    expect(result?.total_cost_usd).toBeCloseTo(0.0219027, 6);
    expect(String(result?.result)).toContain("PROMPT-GZCR0B");
  });

  test("an open tool call counts as busy until its completed or failed update", () => {
    const translator = new AcpUpdateTranslator();
    translator.begin("s", "m");
    translator.observe({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      status: "pending",
      kind: "execute",
    });
    translator.observe({
      sessionUpdate: "tool_call",
      toolCallId: "t2",
      status: "in_progress",
      kind: "read",
    });
    expect(translator.openTools()).toBe(2);
    translator.observe({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" });
    expect(translator.openTools()).toBe(1);
    const records = translator.observe({
      sessionUpdate: "tool_call_update",
      toolCallId: "t2",
      status: "completed",
    });
    expect(translator.openTools()).toBe(0);
    expectValid(records);
    // A native id that isn't schema-shaped gets a public one, the same in tool_use and tool_result.
    const use = contentOf(records[0]).find((block) => block.type === "tool_use");
    const result = contentOf(records[1])[0];
    expect(String(use?.id)).toMatch(/^toolu_/);
    expect(result.tool_use_id).toBe(use?.id);
  });

  test("codex-acp: terminal output deltas, diff edits and read locations; compaction is an auto boundary", () => {
    const codex = transcript("codex");
    const translator = new AcpUpdateTranslator();
    translator.begin("codex-session", "gpt-5.6-luna");
    const records = updates(codex, "A").flatMap((update) => translator.observe(update));
    records.push(...translator.flush());
    expectValid(records);

    const toolUses = records
      .filter((record) => record.type === "assistant")
      .flatMap(contentOf)
      .filter((block) => block.type === "tool_use");
    expect(toolUses.slice(0, 3).map((block) => block.name)).toEqual(["Bash", "Edit", "Read"]);
    expect(toolUses[0].input).toMatchObject({ command: "echo $CODON_LABEL > env.txt" });
    expect(String((toolUses[1].input as { file_path: string }).file_path)).toEndWith("notes.txt");
    expect(String((toolUses[2].input as { file_path: string }).file_path)).toEndWith("env.txt");
    const outputs = records.filter((record) => record.type === "user").flatMap(contentOf);
    expect(String(outputs[2].content)).toMatch(/^LABEL-/);

    const compaction = transcript("codex-item7-real-window");
    const compactor = new AcpUpdateTranslator();
    compactor.begin("codex-compaction", "gpt-5.6-luna");
    const boundaries = compaction
      .filter((line) => line.msg.method === "session/update")
      .flatMap((line) => compactor.observe(line.msg.params?.update))
      .filter((record) => record.type === "system");
    expect(boundaries.length).toBeGreaterThan(0);
    expectValid(boundaries);
    expect(boundaries[0]).toMatchObject({
      subtype: "compact_boundary",
      session_id: "codex-compaction",
      compact_metadata: { trigger: "auto" },
    });
  });

  test("usage and turns are cumulative across attempts; an error result stamps overflow when asked", () => {
    const translator = new AcpUpdateTranslator();
    translator.begin("s1", "m");
    translator.endTurn({ inputTokens: 40, outputTokens: 7 });
    translator.begin("s1", "m");
    translator.endTurn({ inputTokens: 40, outputTokens: 7, cachedReadTokens: 3 });
    const text = "Internal error: Prompt is too long";
    const result = translator.result({
      isError: true,
      errorText: text,
      contextOverflow: isOverflowText(text),
    });
    expect(logMessageSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      subtype: "error",
      is_error: true,
      result: text,
      num_turns: 2,
      context_overflow: true,
      usage: { input_tokens: 80, output_tokens: 14, cache_read_input_tokens: 3 },
    });
    // No cost reported: the field is absent, never a non-authoritative 0.
    expect(result.total_cost_usd).toBeUndefined();
  });

  test("overflow wording: Anthropic's and others' are exhaustion; an auth error is not", () => {
    expect(isOverflowText("Prompt is too long")).toBe(true);
    expect(
      isOverflowText("Internal error: prompt is too long: 213462 tokens > 200000 maximum"),
    ).toBe(true);
    expect(isOverflowText("Your input exceeds the context window of this model")).toBe(true);
    expect(isOverflowText("Authentication required")).toBe(false);
    expect(isOverflowText("")).toBe(false);
  });
});

test("a synthesized init is a valid record naming the ACP session", () => {
  const init = syntheticInit({
    sessionId: "acp-1",
    cwd: "/work",
    model: "claude-haiku-4-5",
    apiKeySource: "mock-acp",
  });
  expect(logMessageSchema.parse(init)).toMatchObject({
    type: "system",
    subtype: "init",
    session_id: "acp-1",
    model: "claude-haiku-4-5",
  });
});
