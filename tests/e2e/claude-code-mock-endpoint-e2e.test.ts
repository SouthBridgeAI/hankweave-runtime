#!/usr/bin/env bun
/**
 * The real Claude Code door — the pinned `@agentclientprotocol/claude-agent-acp`
 * and the Claude Code binary it installs — against a LOCAL mock Anthropic
 * endpoint: offline, keyless, $0. Restores, on the ACP door, the three Claude
 * Agent SDK mock suites PR #303 removed (develop:
 * tests/integration/claude-sdk-local-mock, -context-exceeded-mock,
 * -compaction-mock), plus the idle watchdog and a provider error, which only a
 * scripted endpoint can produce on cue.
 *
 * Mechanism (proven by intermediates/73-embeddable-hankweave/probe/first-pass/
 * offline-mock-anthropic.mjs): the server's ANTHROPIC_BASE_URL reaches the
 * adapter's env and Claude Code dials the mock directly; a fake
 * ANTHROPIC_API_KEY satisfies the model check, which only sees that a key is
 * present (a request that ever escaped to the real API would be a 401, not
 * spend). Not in the integration tier because it downloads the adapter
 * (~460 MB) from npm; ACP wiring alone is covered for free by
 * process-manager-contract.test.ts against tests/utils/mock-acp-agent.ts.
 *
 * Mainline requests are the ones carrying `tools` (the agent's turns); others
 * (titles, housekeeping) get a canned reply and are not scripted.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  type CodonLogRecord,
  countCompactBoundaries,
  type DoorRun,
  HAIKU,
  installPinnedClaudeCode,
  launchDoorHank,
  type PinnedClaudeCode,
  readCodonLog,
  stopQuietly,
  waitForNoDoorProcesses,
} from "../utils/claude-code-door.js";

const FAKE_KEY = "sk-ant-api03-door-mock-never-valid";
const MOCK_REPLY = "MOCK CLAUDE CODE OK";
const PROMPT_TOO_LONG = "prompt is too long: 214315 tokens > 200000 maximum";
const MOCK_ERROR = "MOCKERR-7d1f: mock provider rejected the request";
/** Mock usage per reply: Claude Code prices it, so a codon's cost is checkable. */
const USAGE = { input_tokens: 40, output_tokens: 7 };

type Reply =
  | { text: string }
  | { bash: string }
  | { error: string; status?: number }
  /** Hold the stream open and send nothing. */
  | { stall: true };

interface MockRequest {
  model?: string;
  apiKey: string | null;
  mainline: boolean;
  body: string;
}

const sse = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function stream(reply: { text: string } | { bash: string }, model: string, n: number): string {
  const blocks =
    "text" in reply
      ? [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: reply.text },
          },
        ]
      : [
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: `toolu_mock_${n}`, name: "Bash", input: {} },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify({ command: reply.bash, description: "mock step" }),
            },
          },
        ];
  return [
    sse("message_start", {
      type: "message_start",
      message: {
        id: `msg_mock_${n}`,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: USAGE.input_tokens, output_tokens: 1 },
      },
    }),
    ...blocks.map((block) => sse(block.type, block)),
    sse("content_block_stop", { type: "content_block_stop", index: 0 }),
    sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "text" in reply ? "end_turn" : "tool_use", stop_sequence: null },
      usage: { output_tokens: USAGE.output_tokens },
    }),
    sse("message_stop", { type: "message_stop" }),
  ].join("");
}

/** The fields of a Messages request the mock reads. */
interface MessagesBody {
  model?: string;
  tools?: unknown[];
  stream?: boolean;
}

function parseBody(body: string): MessagesBody {
  try {
    return JSON.parse(body);
  } catch {
    // an unparseable body is answered as housekeeping
    return {};
  }
}

/** The response to one request: `reply` as an error, a stall, a message or a stream. */
function respond(
  reply: Reply,
  parsed: MessagesBody,
  n: number,
  stalled: ReadableStreamDefaultController[],
): Response {
  const model = parsed.model ?? "claude-haiku-4-5";
  if ("error" in reply) {
    return Response.json(
      { type: "error", error: { type: "invalid_request_error", message: reply.error } },
      { status: reply.status ?? 400 },
    );
  }
  if ("stall" in reply) {
    return new Response(
      new ReadableStream({ start: (controller) => void stalled.push(controller) }),
      { headers: { "content-type": "text/event-stream" } },
    );
  }
  if (!parsed.stream) {
    return Response.json({
      id: `msg_mock_${n}`,
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text: "text" in reply ? reply.text : "aux" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: USAGE,
    });
  }
  return new Response(stream(reply, model, n), {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}

/** A running mock endpoint. */
interface Mock {
  url: string;
  requests: MockRequest[];
  /** Mainline requests answered so far. */
  mainline(): number;
  stop(): void;
}

/**
 * A mock Anthropic Messages API. `script` answers each mainline request (its
 * 1-based index and body); every request is recorded.
 */
function startMock(script: (n: number, body: string) => Reply): Mock {
  const requests: MockRequest[] = [];
  let mainline = 0;
  let calls = 0;
  const stalled: Array<ReadableStreamDefaultController> = [];
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.text();
      if (req.method !== "POST" || !url.pathname.endsWith("/v1/messages")) {
        return Response.json(
          { type: "error", error: { type: "not_found_error", message: "mock: unhandled path" } },
          { status: 404 },
        );
      }
      const parsed = parseBody(body);
      const isMainline = Array.isArray(parsed.tools) && parsed.tools.length > 0;
      requests.push({
        model: parsed.model,
        apiKey: req.headers.get("x-api-key"),
        mainline: isMainline,
        body,
      });
      calls++;
      const reply: Reply = isMainline ? script(++mainline, body) : { text: "aux" };
      return respond(reply, parsed, calls, stalled);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    mainline: () => mainline,
    stop: () => {
      for (const controller of stalled) {
        try {
          controller.close();
        } catch {
          // already closed
        }
      }
      server.stop(true);
    },
  };
}

const haikuCodon = (id: string, extra: Record<string, unknown>) => ({
  id,
  name: id,
  harness: "claude-code",
  model: HAIKU,
  continuationMode: "fresh",
  ...extra,
});

/** setup (fresh), then a contextExceeded loop of one continue-previous codon. */
function exhaustHank(genExtra: Record<string, unknown> = {}) {
  return [
    haikuCodon("setup", { promptText: "Reply with exactly: Setup done." }),
    {
      type: "loop",
      id: "exhaust-loop",
      name: "Exhaust Loop",
      terminateOn: { type: "contextExceeded" },
      budget: { maxTimeSeconds: 300 },
      codons: [
        haikuCodon("gen", {
          continuationMode: "continue-previous",
          promptText: "FILL_THE_WINDOW: run bash echo commands until told the work is finished.",
          ...genExtra,
        }),
      ],
    },
  ];
}

function resultOf(records: CodonLogRecord[]): CodonLogRecord | undefined {
  return records.filter((r) => r.type === "result").at(-1);
}

describe("Claude Code door against a local mock Anthropic endpoint", () => {
  let door: PinnedClaudeCode;
  let run: DoorRun | undefined;
  let mock: Mock | undefined;

  beforeAll(async () => {
    door = await installPinnedClaudeCode();
  }, 300_000);

  afterEach(async () => {
    await stopQuietly(run);
    mock?.stop();
    run = undefined;
    mock = undefined;
  }, 60_000);

  afterAll(() => door?.remove());

  async function launch(
    name: string,
    codons: unknown[],
    script: (n: number, body: string) => Reply,
  ) {
    mock = startMock(script);
    run = await launchDoorHank(door, {
      name,
      codons,
      anthropic: false,
      env: {
        ANTHROPIC_API_KEY: FAKE_KEY,
        ANTHROPIC_BASE_URL: mock.url,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    });
    await run.server.waitForEvent("server.ready", 60_000);
    return { run, mock };
  }

  function codonState(id: string) {
    return run?.server.getState().runs[0]?.codons.find((c) => c.codonId === id);
  }

  test("a codon runs end to end: the mock is dialed, the reply and its usage reach log and state", async () => {
    const { run, mock } = await launch(
      "mock-plain",
      [haikuCodon("plain", { promptText: `Reply with exactly: ${MOCK_REPLY}` })],
      () => ({ text: MOCK_REPLY }),
    );
    await run.server.waitForRunToComplete(120_000);
    await run.server.waitForState((s) => s.runs[0]?.codons[0]?.status === "completed", 15_000);

    // Claude Code dialed the mock, on the codon's model, with the server's key.
    const mainline = mock.requests.filter((r) => r.mainline);
    expect(mainline.length).toBeGreaterThan(0);
    expect(mainline.every((r) => r.model === "claude-haiku-4-5")).toBe(true);
    expect(mock.requests.every((r) => r.apiKey === FAKE_KEY)).toBe(true);
    // The hank's prompt went out in the request.
    expect(mainline[0]?.body).toContain(MOCK_REPLY);

    const log = readCodonLog(run.executionDir, "plain");
    expect(log[0]).toMatchObject({ type: "system", subtype: "init", model: "claude-haiku-4-5" });
    const text = log
      .filter((r) => r.type === "assistant")
      .flatMap((r) => r.message?.content ?? [])
      .map((p) => p.text ?? "")
      .join("");
    expect(text).toContain(MOCK_REPLY);
    expect(resultOf(log)).toMatchObject({ type: "result", is_error: false });
    expect(log.some((r) => r.type === "assistant" && r.message?.usage?.input_tokens === 40)).toBe(
      true,
    );
    // Claude Code prices the mock's usage; the codon is billed exactly that.
    const codon = codonState("plain");
    const billed = codon && "finalCost" in codon ? Number(codon.finalCost) : Number.NaN;
    expect(billed).toBeGreaterThan(0);
    expect(billed).toBeCloseTo(resultOf(log)?.total_cost_usd ?? 0, 9);
  }, 180_000);

  test("a prompt-too-long 400 inside a contextExceeded loop terminates the loop cleanly", async () => {
    const { run } = await launch("mock-overflow", exhaustHank(), (_n, body) =>
      body.includes("FILL_THE_WINDOW") ? { error: PROMPT_TOO_LONG } : { text: "Setup done." },
    );
    await run.server.waitForState((s) => s.runs[0]?.status !== "running", 150_000);

    const gen = resultOf(readCodonLog(run.executionDir, "gen#0"));
    expect(gen?.is_error).toBe(true);
    expect(String(gen?.result)).toMatch(/prompt is too long/i);
    // The overflow COMPLETES the loop codon and the loop ends at iteration 0.
    expect(codonState("gen#0")?.status).toBe("completed");
    expect(codonState("gen#1")).toBeUndefined();
    expect(
      run.server
        .getEvents()
        .some(
          (e) =>
            e.type === "info" &&
            e.data.message.includes("completed successfully due to context exceeded"),
        ),
    ).toBe(true);
    expect(countCompactBoundaries(run.executionDir)).toBe(0);
  }, 180_000);

  /**
   * The compaction pair: setup's one turn, three warmup Bash rounds for the
   * loop codon (history to compact), one overflow 400, then success forever.
   */
  function compactionScript() {
    let overflowAt = 0;
    const script = (n: number): Reply => {
      if (n === 1) return { text: "Setup done." };
      if (n <= 4) return { bash: `echo warm-${n}` };
      if (!overflowAt) {
        overflowAt = n;
        return { error: PROMPT_TOO_LONG };
      }
      return { text: "Loop work finished after compaction." };
    };
    return { script, after: (mock: Mock) => (overflowAt ? mock.mainline() - overflowAt : -1) };
  }

  test("autoCompact: true — Claude Code compacts on the overflow 400, retries, and the boundary ends the loop", async () => {
    const { script, after } = compactionScript();
    const { run, mock } = await launch(
      "mock-compact-on",
      exhaustHank({ autoCompact: true }),
      script,
    );
    await run.server.waitForState((s) => s.runs[0]?.status !== "running", 150_000);

    // The overflow was served and Claude Code came back after it.
    expect(after(mock)).toBeGreaterThan(0);
    const log = readCodonLog(run.executionDir, "gen#0");
    const boundaries = log.filter((r) => r.type === "system" && r.subtype === "compact_boundary");
    expect(boundaries.length).toBeGreaterThan(0);
    expect(boundaries.every((r) => JSON.stringify(r).includes('"trigger":"auto"'))).toBe(true);
    expect(codonState("gen#0")?.status).toBe("completed");
    expect(codonState("gen#1")).toBeUndefined();
  }, 180_000);

  test("compaction off (default) — the same 400 is terminal: no retry, the error result ends the loop", async () => {
    const { script, after } = compactionScript();
    const { run, mock } = await launch("mock-compact-off", exhaustHank(), script);
    await run.server.waitForState((s) => s.runs[0]?.status !== "running", 150_000);

    // Served, and nothing after it: compaction is really off (DISABLE_AUTO_COMPACT).
    expect(after(mock)).toBe(0);
    expect(countCompactBoundaries(run.executionDir)).toBe(0);
    expect(String(resultOf(readCodonLog(run.executionDir, "gen#0"))?.result)).toMatch(
      /prompt is too long/i,
    );
    expect(codonState("gen#0")?.status).toBe("completed");
    expect(codonState("gen#1")).toBeUndefined();
  }, 180_000);

  test("a stalled stream trips the idle watchdog: the codon fails and the door is torn down", async () => {
    const startedAt = Date.now();
    const { run } = await launch(
      "mock-idle",
      [haikuCodon("stall", { promptText: "Say anything.", shimIdleTimeout: 3 })],
      () => ({ stall: true }),
    );
    // An idle timeout is retriable: under onFailure abort the codon fails and
    // the server stays up for the operator, so wait on the codon, not the run.
    await run.server.waitForState(
      (s) => s.runs[0]?.codons.find((c) => c.codonId === "stall")?.status === "failed",
      120_000,
    );
    expect(Date.now() - startedAt).toBeLessThan(90_000);

    expect(codonState("stall")?.status).toBe("failed");
    const result = resultOf(readCodonLog(run.executionDir, "stall"));
    expect(result?.is_error).toBe(true);
    expect(JSON.stringify(result)).toMatch(/idle/i);
    expect(await waitForNoDoorProcesses(door, 30_000)).toEqual([]);
  }, 180_000);

  test("a provider error's text reaches the codon's failure, and the door is torn down", async () => {
    const { run } = await launch(
      "mock-error",
      [haikuCodon("rejected", { promptText: "Say anything." })],
      () => ({ error: MOCK_ERROR }),
    );
    await run.server.waitForRunToFail(120_000);

    const codon = codonState("rejected");
    expect(codon?.status).toBe("failed");
    expect(JSON.stringify(codon)).toContain("MOCKERR-7d1f");
    expect(JSON.stringify(resultOf(readCodonLog(run.executionDir, "rejected")))).toContain(
      "MOCKERR-7d1f",
    );
    expect(await waitForNoDoorProcesses(door, 30_000)).toEqual([]);
  }, 180_000);
});
