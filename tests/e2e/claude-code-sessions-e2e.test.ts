#!/usr/bin/env bun
/**
 * Live door suite: Claude Code over ACP, sessions and continue-previous.
 *
 * Restores the session contract of the removed Claude Agent SDK suite
 * (claude-sdk-session-e2e on develop) on the ACP door: the real
 * `@agentclientprotocol/claude-agent-acp` at the version harnesses/tested.json
 * pins, installed the way `hankweave harness add claude-code` installs it, and
 * real codons through the real CLI on claude-haiku-4-5 (ANTHROPIC_API_KEY).
 *
 * - The install is what hankweave finds: `harness list` reports it as the
 *   tested version, `--validate` confirms the model through the door's model
 *   check (initialize, `--cli --version`, session/new, auth status; $0), and
 *   the same hank fails validation, naming `harness add`, with no install.
 * - One run of three codons: `remember` (fresh) is told a codeword;
 *   `recall` (continue-previous) resumes its session (same session id) and
 *   still knows the codeword; `forget` (fresh) opens a new session (a new id)
 *   and does not. The session lives inside the execution, not in ~/.claude.
 *
 * The idle timeout is pinned offline, against a stalling mock endpoint, in
 * claude-code-mock-endpoint-e2e.test.ts: a live model can't be made silent
 * on cue.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { testedDoor } from "../../server/harness/acp/tested.js";
import {
  assistantText,
  type CodonLogRecord,
  type DoorRun,
  HAIKU,
  installPinnedClaudeCode,
  launchDoorHank,
  type PinnedClaudeCode,
  readCodonLog,
  runCli,
  stopQuietly,
} from "../utils/claude-code-door.js";

const CODEWORD = `PLUM-${Math.floor(1000 + Math.random() * 9000)}`;
const codon = (id: string, continuationMode: string, promptText: string) => ({
  id,
  name: id,
  harness: "claude-code",
  model: HAIKU,
  continuationMode,
  promptText,
});
const CODONS = [
  codon(
    "remember",
    "fresh",
    `Remember this codeword for later: ${CODEWORD}. Do not use any tools. Reply with exactly: NOTED`,
  ),
  codon(
    "recall",
    "continue-previous",
    "What codeword did I ask you to remember? Do not use any tools. Reply with only the codeword.",
  ),
  codon(
    "forget",
    "fresh",
    "Did anyone give you a codeword in this conversation? Do not use any tools. If so reply with only the codeword; if not reply with exactly: NONE",
  ),
];

describe("Claude Code door: sessions and continue-previous (live)", () => {
  let door: PinnedClaudeCode;
  let run: DoorRun | undefined;

  beforeAll(async () => {
    door = await installPinnedClaudeCode();
  }, 300_000);

  afterAll(async () => {
    await stopQuietly(run);
    door?.remove();
  }, 60_000);

  test("the install is the tested version, and the model check confirms the model", () => {
    const tested = testedDoor("claude-code");
    expect(door.report.adapter.version).toBe(tested?.adapter.version ?? "");

    const list = runCli(door, ["harness", "list"]);
    expect(list.exitCode).toBe(0);
    expect(list.output).toContain(door.report.adapter.version);
    expect(list.output).not.toContain("installed: none");

    const hankDir = fs.mkdtempSync(path.join(door.cacheDir, "validate-"));
    const hankPath = path.join(hankDir, "hank.json");
    fs.writeFileSync(hankPath, JSON.stringify({ hank: CODONS }));
    const validate = runCli(door, ["--validate", "--config", hankPath]);
    expect(validate.output).toContain("confirmed by Claude Code session/new");
    expect(validate.exitCode).toBe(0);

    // Negative control: the same hank with no install anywhere fails, and says how to fix it.
    const empty = fs.mkdtempSync(path.join(door.cacheDir, "empty-cache-"));
    const missing = runCli(door, ["--validate", "--config", hankPath], {
      env: { HANKWEAVE_CACHE_DIR: empty, PATH: "/usr/bin:/bin" },
    });
    expect(missing.exitCode).not.toBe(0);
    expect(missing.output).toContain("hankweave harness add claude-code");
  }, 300_000);

  test("a fresh session gets an id; continue-previous keeps the id and the context; fresh again does not", async () => {
    run = await launchDoorHank(door, { name: "sessions", codons: CODONS });
    await run.server.waitForEvent("server.ready", 60_000);
    await run.server.waitForRunToComplete(300_000);
    await run.server.waitForState(
      (s) => s.runs[0]?.codons.every((c) => c.status === "completed") === true,
      15_000,
    );

    const logs: Record<string, CodonLogRecord[]> = Object.fromEntries(
      ["remember", "recall", "forget"].map((id) => [id, readCodonLog(run?.executionDir ?? "", id)]),
    );
    const sessionOf = (id: string) =>
      logs[id].find((r) => r.type === "system" && r.subtype === "init")?.session_id;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    // Each log opens with Claude Code's own init, on the model the codon asked for.
    for (const id of ["remember", "recall", "forget"]) {
      const init = logs[id].find((r) => r.type === "system" && r.subtype === "init");
      expect(init?.model).toBe("claude-haiku-4-5");
      expect(logs[id].at(-1)?.type).toBe("result");
      expect(logs[id].at(-1)?.is_error).toBe(false);
    }

    expect(sessionOf("remember")).toMatch(uuid);
    // continue-previous resumes the same session, and its history with it.
    expect(sessionOf("recall")).toBe(sessionOf("remember"));
    expect(assistantText(logs.recall)).toContain(CODEWORD);
    // The resume placeholder (a result with num_turns 0) is never recorded.
    expect(logs.recall.filter((r) => r.type === "result" && r.num_turns === 0)).toEqual([]);
    // fresh opens a new session that knows nothing of the first.
    expect(sessionOf("forget")).toMatch(uuid);
    expect(sessionOf("forget")).not.toBe(sessionOf("remember"));
    expect(assistantText(logs.forget)).not.toContain(CODEWORD);

    // The session lives inside the execution (CLAUDE_CONFIG_DIR is the door's home).
    const projects = path.join(
      run.executionDir,
      ".hankweave",
      "harnesses",
      "claude-code",
      "config",
      "projects",
    );
    const sessionFiles = fs
      .readdirSync(projects, { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".jsonl"));
    expect(sessionFiles.some((f) => f.includes(String(sessionOf("remember"))))).toBe(true);

    // Billing: Claude Code's `total_cost_usd` is cumulative for a session,
    // and a resumed session starts from the turns before it. A codon's last
    // logged result carries that codon's own cost (the session's total minus
    // what it had cost before the codon), which is what the codon is billed.
    // The resumed turn reads its whole prefix from the cache, so it costs a
    // fraction of the fresh one; billing the cumulative total would make it
    // cost more than the fresh turn instead.
    const state = run.server.getState();
    expect(state.runs[0]?.status).toBe("completed");
    const billed = (id: string) => {
      const c = state.runs[0]?.codons.find((x) => x.codonId === id);
      return c && "finalCost" in c ? Number(c.finalCost) : Number.NaN;
    };
    for (const id of ["remember", "recall", "forget"]) {
      const last = logs[id].filter((r) => r.type === "result").at(-1);
      expect(billed(id)).toBeGreaterThan(0);
      expect(billed(id)).toBeCloseTo(last?.total_cost_usd ?? 0, 6);
    }
    expect(billed("recall")).toBeLessThan(billed("remember"));
  }, 400_000);
});
