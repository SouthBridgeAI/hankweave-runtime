/**
 * AcpModelCheck (server/harness/acp/model-check.ts) against the mock ACP
 * agent (tests/utils/mock-acp-agent.ts): the claude-code door through
 * HANKWEAVE_CLAUDE_ACP (a wrapper script, as an operator's path would be),
 * and a plain custom door through hankweave.json's command.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configureAcpHarnesses, doorFor, KNOWN_DOORS } from "../../server/harness/acp/door.js";
import { AcpModelCheck } from "../../server/harness/acp/model-check.js";
import { missingDoorMessage } from "../../server/harness/acp/resolve.js";
import { CLAUDE_CODE_HARNESS } from "../../server/provider-ids.js";

const MOCK = path.join(import.meta.dir, "../utils/mock-acp-agent.ts");
const OPTIONS = { network: false, timeoutMs: 5_000, knownToCatalog: () => true };
const claudeCode = KNOWN_DOORS.get(CLAUDE_CODE_HARNESS);
if (!claudeCode) throw new Error("the claude-code door is missing");

let scratch: string;
let wrapper: string;

/** The run's environment, with the mock as Claude Code's adapter and these knobs. */
function claudeEnv(knobs: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: scratch, HANKWEAVE_CLAUDE_ACP: wrapper, ...knobs };
}

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "acp-model-check-"));
  // An operator's own wrapper: a shell script, or on Windows a .cmd (as npm's bins are).
  if (process.platform === "win32") {
    wrapper = path.join(scratch, "claude-agent-acp.cmd");
    fs.writeFileSync(wrapper, `@"${process.execPath}" "${MOCK}" %*\r\n`);
  } else {
    wrapper = path.join(scratch, "claude-agent-acp");
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${MOCK}" "$@"\n`);
    fs.chmodSync(wrapper, 0o755);
  }
  configureAcpHarnesses({
    custom: {
      "mock-acp": { command: [process.execPath, MOCK], providers: ["anthropic", "mocklocal"] },
    },
  });
});

afterAll(() => {
  configureAcpHarnesses({});
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("AcpModelCheck (claude-code)", () => {
  test("routes the door's providers", () => {
    const check = new AcpModelCheck(claudeCode);
    expect(check.harness).toBe("claude-code");
    expect(check.label).toBe("Claude Code");
    expect(check.providers()).toEqual(["anthropic", "amazon-bedrock"]);
    expect(check.runs("anthropic")).toBe(true);
    expect(check.runs("openai")).toBe(false);
  });

  test("a resolvable adapter that takes the model and is signed in passes, with its versions", async () => {
    const check = new AcpModelCheck(claudeCode);
    const result = await check.check("anthropic", "claude-haiku-4-5", claudeEnv(), OPTIONS);
    expect(result).toMatchObject({ ok: true, evidence: "Claude Code session/new" });
    expect(result.steps?.map((step) => step.name)).toEqual([
      "adapter_command",
      "initialize",
      "agent_version",
      "model",
      "auth",
    ]);
    expect(result.steps?.every((step) => step.passed)).toBe(true);
    expect(result.steps?.find((step) => step.name === "agent_version")?.message).toBe(
      "Claude Code 2.1.333",
    );
    expect(result.steps?.find((step) => step.name === "initialize")?.message).toBe(
      "@agentclientprotocol/claude-agent-acp 0.114.0, ACP 1",
    );
    expect(check.info()).toEqual({
      shim: { name: "@agentclientprotocol/claude-agent-acp", version: "0.114.0" },
      agent: { name: "Claude Code", version: "2.1.333" },
    });
  }, 20_000);

  test("versions other than the last-tested ones are warnings, not failures", async () => {
    const check = new AcpModelCheck(claudeCode);
    const result = await check.check(
      "anthropic",
      "claude-haiku-4-5",
      claudeEnv({ MOCK_ACP_CLI_VERSION: "2.1.400", MOCK_ACP_VERSION: "0.115.0" }),
      OPTIONS,
    );
    expect(result.ok).toBe(true);
    const steps = new Map(result.steps?.map((step) => [step.name, step]));
    expect(steps.get("agent_version")).toEqual({
      name: "agent_version",
      passed: true,
      message: "Claude Code 2.1.400; warning: hankweave last tested 2.1.333",
    });
    expect(steps.get("initialize")?.message).toContain(
      "0.115.0, ACP 1; warning: hankweave last tested 0.114.0",
    );
  }, 20_000);

  test("a model the agent doesn't offer is passed in _meta (a Bedrock id)", async () => {
    const check = new AcpModelCheck(claudeCode);
    const result = await check.check(
      "amazon-bedrock",
      "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      claudeEnv(),
      OPTIONS,
    );
    expect(result.ok).toBe(true);
    expect(result.steps?.find((step) => step.name === "model")?.message).toContain("_meta");
  }, 20_000);

  test("a session kept on 'default' though it offers the model is refused credentials", async () => {
    // With a rejected key Claude Code can't list its models and stays on 'default'.
    const check = new AcpModelCheck(claudeCode);
    const result = await check.check(
      "anthropic",
      "claude-haiku-4-5",
      claudeEnv({ MOCK_ACP_IGNORE_MODEL: "1" }),
      OPTIONS,
    );
    expect(result).toMatchObject({ ok: false, kind: "no-credentials", candidates: [] });
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toContain(
      "kept its 'default' model instead of taking 'claude-haiku-4-5'",
    );
    expect(result.message).toContain("API key or token is rejected");
    expect(result.message).toContain("CLAUDE_CODE_OAUTH_TOKEN");
  }, 20_000);

  test("kept on 'default' and not signed in says so, not that a key was rejected", async () => {
    const check = new AcpModelCheck(claudeCode);
    const result = await check.check(
      "anthropic",
      "claude-haiku-4-5",
      claudeEnv({ MOCK_ACP_IGNORE_MODEL: "1", MOCK_ACP_AUTH: "unauthenticated" }),
      OPTIONS,
    );
    expect(result).toMatchObject({ ok: false, kind: "no-credentials" });
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toContain("not signed in");
    expect(result.message).not.toContain("rejected");
  }, 20_000);

  test("another agent answering on the command is harness-unavailable", async () => {
    const check = new AcpModelCheck(claudeCode);
    const result = await check.check(
      "anthropic",
      "claude-haiku-4-5",
      claudeEnv({ MOCK_ACP_NAME: "some-other-agent" }),
      OPTIONS,
    );
    expect(result).toMatchObject({ ok: false, kind: "harness-unavailable" });
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toContain("'some-other-agent'");
    expect(result.message).toContain("isn't Claude Code's ACP adapter");
  }, 20_000);

  test("another ACP protocol version is harness-unavailable", async () => {
    const check = new AcpModelCheck(claudeCode);
    const result = await check.check(
      "anthropic",
      "claude-haiku-4-5",
      claudeEnv({ MOCK_ACP_PROTOCOL: "2" }),
      OPTIONS,
    );
    expect(result).toMatchObject({ ok: false, kind: "harness-unavailable" });
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toBe("Claude Code speaks ACP 2; hankweave speaks ACP 1.");
  }, 20_000);

  test("a missing session capability is harness-unavailable, naming it", async () => {
    const check = new AcpModelCheck(claudeCode);
    const result = await check.check(
      "anthropic",
      "claude-haiku-4-5",
      claudeEnv({ MOCK_ACP_SESSION_CAPS: "close,systemPrompt" }),
      OPTIONS,
    );
    expect(result).toMatchObject({ ok: false, kind: "harness-unavailable" });
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toBe(
      "Claude Code lacks the session capabilities hankweave needs: resume.",
    );
  }, 20_000);

  test("auth/status not authenticated is no-credentials, naming where credentials come from", async () => {
    const check = new AcpModelCheck(claudeCode);
    const result = await check.check(
      "anthropic",
      "claude-haiku-4-5",
      claudeEnv({ MOCK_ACP_AUTH: "unauthenticated" }),
      OPTIONS,
    );
    expect(result).toMatchObject({ ok: false, kind: "no-credentials" });
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toContain("auth status: unauthenticated");
    for (const source of [
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "claude setup-token",
      "Amazon Bedrock",
      "`claude login` isn't used",
    ]) {
      expect(result.message).toContain(source);
    }
  }, 20_000);

  test("without auth/status, the agent's auth/status_update push decides", async () => {
    const check = new AcpModelCheck(claudeCode);
    const pushedOut = await check.check(
      "anthropic",
      "claude-haiku-4-5",
      claudeEnv({ MOCK_ACP_AUTH_REQUEST: "0", MOCK_ACP_AUTH: "unauthenticated" }),
      OPTIONS,
    );
    expect(pushedOut).toMatchObject({ ok: false, kind: "no-credentials" });
    const pushedIn = await check.check(
      "anthropic",
      "claude-haiku-4-5",
      claudeEnv({ MOCK_ACP_AUTH_REQUEST: "0" }),
      OPTIONS,
    );
    expect(pushedIn.ok).toBe(true);
  }, 20_000);

  test("no command anywhere is harness-unavailable with the install message", async () => {
    const check = new AcpModelCheck(claudeCode);
    const empty = path.join(scratch, "empty");
    fs.mkdirSync(empty, { recursive: true });
    const result = await check.check(
      "anthropic",
      "claude-haiku-4-5",
      { PATH: empty, HANKWEAVE_CACHE_DIR: empty },
      OPTIONS,
    );
    expect(result).toMatchObject({
      ok: false,
      kind: "harness-unavailable",
      message: missingDoorMessage(claudeCode),
    });
  });

  test("answers are cached per command, model and environment", async () => {
    const check = new AcpModelCheck(claudeCode);
    const env = claudeEnv();
    const first = check.check("anthropic", "claude-haiku-4-5", env, OPTIONS);
    const otherModel = check.check("anthropic", "claude-sonnet-4-6", env, OPTIONS);
    const otherEnv = check.check(
      "anthropic",
      "claude-haiku-4-5",
      { ...env, MOCK_ACP_AUTH: "x" },
      OPTIONS,
    );
    expect(check.check("anthropic", "claude-haiku-4-5", { ...env }, OPTIONS)).toBe(first);
    expect(otherModel).not.toBe(first);
    expect(otherEnv).not.toBe(first);
    const [ok, , unsigned] = await Promise.all([first, otherModel, otherEnv]);
    expect(ok.ok).toBe(true);
    expect(unsigned).toMatchObject({ ok: false, kind: "no-credentials" });
  }, 30_000);
});

describe("AcpModelCheck (custom door)", () => {
  function door() {
    const found = doorFor("mock-acp");
    if (!found) throw new Error("the custom door is missing");
    return found;
  }

  test("any agent name passes; no Claude Code version is asked; the model must be taken", async () => {
    const check = new AcpModelCheck(door());
    expect(check.harness).toBe("mock-acp");
    expect(check.runs("mocklocal")).toBe(true);
    const ok = await check.check(
      "anthropic",
      "claude-haiku-4-5",
      { PATH: process.env.PATH, MOCK_ACP_NAME: "anything" },
      OPTIONS,
    );
    expect(ok.ok).toBe(true);
    expect(ok.steps?.map((step) => step.name)).not.toContain("agent_version");

    // A plain door has no _meta route: a value the agent doesn't offer is refused.
    const refused = await check.check("mocklocal", "mock-1", { PATH: process.env.PATH }, OPTIONS);
    expect(refused).toMatchObject({ ok: false, kind: "unknown-model" });
  }, 20_000);

  test("an agent that reports no auth status passes, saying so", async () => {
    const check = new AcpModelCheck(door());
    const result = await check.check(
      "anthropic",
      "claude-haiku-4-5",
      { PATH: process.env.PATH, MOCK_ACP_AUTH_REQUEST: "0", MOCK_ACP_AUTH: "silent" },
      OPTIONS,
    );
    expect(result.ok).toBe(true);
    expect(result.steps?.find((step) => step.name === "auth")?.message).toContain(
      "reports no auth status",
    );
  }, 20_000);

  test("unauthenticated is no-credentials with the generic wording", async () => {
    const check = new AcpModelCheck(door());
    const result = await check.check(
      "anthropic",
      "claude-haiku-4-5",
      { PATH: process.env.PATH, MOCK_ACP_AUTH: "unauthenticated" },
      OPTIONS,
    );
    expect(result).toMatchObject({ ok: false, kind: "no-credentials" });
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toBe(
      "mock-acp reports it is not signed in (auth status: unauthenticated), so it can't run 'anthropic' models.",
    );
  }, 20_000);
});
