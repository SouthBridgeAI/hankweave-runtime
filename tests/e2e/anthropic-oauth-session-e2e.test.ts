#!/usr/bin/env bun
/**
 * Anthropic codons on the embedded pi runtime with NO API key (intermediates/71
 * acceptance 4). The existing pi-sdk-session-e2e runs openai-codex codons and
 * proves nothing about Anthropic; this suite proves the two credential routes
 * the Claude Agent SDK removal leaves for subscription users:
 *
 *   (a) a stored OAuth credential in pi's store — an isolated
 *       PI_CODING_AGENT_DIR fixture seeded with the `anthropic` entry of the
 *       developer's real pi login (`pi` → /login, written to
 *       ~/.pi/agent/auth.json);
 *   (b) ANTHROPIC_OAUTH_TOKEN carried ONLY in codon.env (pi's store empty),
 *       injected into the runtime by PiSdkManager from the effective codon env.
 *
 * Each route runs two `pi/anthropic/claude-haiku-4-5` codons, the second
 * `continue-previous`, and the second must resume the first's session. The
 * startup self-test for the stored route must report the OAuth source.
 *
 * Local-only by policy (§A12): CI carries no Anthropic OAuth credential,
 * because pi refreshes a token within five minutes of expiry and that rotation
 * invalidates every other copy of the refresh token. Gate:
 *   HW_TEST_ANTHROPIC_OAUTH=1 bun test tests/e2e/anthropic-oauth-session-e2e.test.ts
 * Optional: HW_TEST_PI_AUTH_JSON=<path> to read the login from somewhere other
 * than ~/.pi/agent/auth.json.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PiSdkManager } from "../../server/harness/pi/sdk-manager.js";
import type {
  LogMessage,
  ResultMessage,
  SystemMessage,
} from "../../server/types/codon-log-schema.js";
import type { Codon } from "../../server/types/types.js";
import { Logger } from "../../server/utils.js";
import { createTestCodon } from "../utils/test-codon-factory.js";
import { generateTestTimestamp } from "../utils/test-helpers.js";

const GATE = process.env.HW_TEST_ANTHROPIC_OAUTH === "1";
const MODEL = "pi/anthropic/claude-haiku-4-5";
const PI_TARGET = "anthropic/claude-haiku-4-5";

/** Every variable that could make the run pass for a reason other than the route under test. */
const ANTHROPIC_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"];
const HANKWEAVE_ANTHROPIC_ENV = ANTHROPIC_ENV.map((k) => `HANKWEAVE_${k}`);

interface StoredOAuth {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
}

/** The developer's real Anthropic OAuth login, from pi's store. Fails loudly: the gate was explicit. */
function readRealAnthropicLogin(): StoredOAuth {
  const authPath =
    process.env.HW_TEST_PI_AUTH_JSON ??
    path.join(
      process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"),
      "auth.json",
    );
  if (!fs.existsSync(authPath)) {
    throw new Error(`HW_TEST_ANTHROPIC_OAUTH=1 but no pi credential store at ${authPath}`);
  }
  const store = JSON.parse(fs.readFileSync(authPath, "utf-8")) as Record<string, StoredOAuth>;
  const entry = store.anthropic;
  if (!entry || entry.type !== "oauth" || !entry.access) {
    throw new Error(
      `No Anthropic OAuth login in ${authPath}; run \`pi\` and /login (Anthropic) first`,
    );
  }
  return entry;
}

interface SessionRun {
  sessionId: string;
  init: SystemMessage;
  result: ResultMessage;
}

async function runToCompletion(
  tempDir: string,
  executionPath: string,
  logger: Logger,
  codon: Codon,
  previousSessionId: string | null,
): Promise<SessionRun> {
  const logPath = path.join(tempDir, `session-${codon.id}.jsonl`);
  const manager = new PiSdkManager(executionPath, executionPath, logger, logPath);
  const messages: LogMessage[] = [];
  manager.on("message", (msg) => messages.push(msg));
  const exit = new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      manager.kill().catch(() => {});
      reject(new Error(`codon ${codon.id} timed out`));
    }, 120_000);
    manager.on("exit", ({ exitCode }) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
    manager.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  if (!codon.promptText) throw new Error("Session test requires inline prompt text");
  await manager.spawn(codon, previousSessionId, {
    prompt: codon.promptText,
    systemPrompt: null,
  });
  const code = await exit;
  await manager.dispose();
  const init = messages.find(
    (m) => m.type === "system" && (m as SystemMessage).subtype === "init",
  ) as SystemMessage | undefined;
  const result = messages.find((m) => m.type === "result") as ResultMessage | undefined;
  if (!init || !result) throw new Error(`codon ${codon.id}: incomplete log (exit ${code})`);
  if (result.is_error) throw new Error(`codon ${codon.id} failed: ${String(result.result)}`);
  expect(code).toBe(0);
  const sessionId = init.session_id;
  if (!sessionId) throw new Error(`codon ${codon.id}: init carries no session_id`);
  return { sessionId, init, result };
}

/** The fresh + continue-previous pair every route must pass. */
async function runContinuationPair(
  tempDir: string,
  executionPath: string,
  logger: Logger,
  route: string,
  env?: Record<string, string>,
): Promise<{ first: SessionRun; second: SessionRun }> {
  const first = await runToCompletion(
    tempDir,
    executionPath,
    logger,
    createTestCodon({
      id: `${route}-first`,
      name: "First",
      model: MODEL,
      continuationMode: "fresh",
      promptText: "Remember the word PELICAN. Reply with exactly: saved",
      env,
    }),
    null,
  );
  const second = await runToCompletion(
    tempDir,
    executionPath,
    logger,
    createTestCodon({
      id: `${route}-second`,
      name: "Second",
      model: MODEL,
      continuationMode: "continue-previous",
      promptText: "What word did I ask you to remember? Reply with just that word.",
      env,
    }),
    first.sessionId,
  );
  return { first, second };
}

describe.skipIf(!GATE)("Anthropic OAuth on the embedded pi runtime (no API key)", () => {
  let tempDir: string;
  let executionPath: string;
  let logger: Logger;
  let login: StoredOAuth;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    login = readRealAnthropicLogin();
    tempDir = path.resolve("tests", "test-area", `anthropic-oauth-${generateTestTimestamp()}`);
    executionPath = path.join(tempDir, "execution");
    fs.mkdirSync(executionPath, { recursive: true });
    logger = new Logger(path.join(tempDir, "test.log"));
    for (const key of [...ANTHROPIC_ENV, ...HANKWEAVE_ANTHROPIC_ENV, "PI_CODING_AGENT_DIR"]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value !== undefined) process.env[key] = value;
      else delete process.env[key];
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test("(a) stored pi OAuth credential: self-test names the OAuth source; fresh + continuation complete and share a session", async () => {
    // Isolated store holding ONLY the anthropic login (never the developer's
    // whole store), so a pass can only come from this credential.
    const piDir = path.join(tempDir, "pi-stored");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(path.join(piDir, "auth.json"), JSON.stringify({ anthropic: login }));
    process.env.PI_CODING_AGENT_DIR = piDir;
    try {
      const probe = new PiSdkManager(
        executionPath,
        executionPath,
        logger,
        path.join(tempDir, "probe.jsonl"),
      );
      const selfTest = await probe.runSelfTest(PI_TARGET);
      const auth = selfTest.checks.find((c) => c.name === "authentication");
      expect(auth?.passed).toBe(true);
      expect(auth?.message).toMatch(/oauth/i);
      console.log(`    ✓ self-test: ${auth?.message}`);

      const { first, second } = await runContinuationPair(tempDir, executionPath, logger, "stored");
      expect(second.sessionId).toBe(first.sessionId);
      expect(String(second.result.result).toUpperCase()).toContain("PELICAN");
      expect(first.init.apiKeySource).toMatch(/oauth/i);
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
  }, 300_000);

  test("(b) ANTHROPIC_OAUTH_TOKEN in codon.env only (empty pi store): fresh + continuation complete and share a session", async () => {
    const piDir = path.join(tempDir, "pi-empty");
    fs.mkdirSync(piDir, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = piDir;
    try {
      // Negative control for the route: with the store empty and no env token
      // the self-test must fail, or (b) proves nothing.
      const probe = new PiSdkManager(
        executionPath,
        executionPath,
        logger,
        path.join(tempDir, "probe-empty.jsonl"),
      );
      const bare = await probe.runSelfTest(PI_TARGET);
      expect(bare.checks.find((c) => c.name === "authentication")?.passed).toBe(false);

      const { first, second } = await runContinuationPair(tempDir, executionPath, logger, "env", {
        ANTHROPIC_OAUTH_TOKEN: login.access,
      });
      expect(second.sessionId).toBe(first.sessionId);
      expect(String(second.result.result).toUpperCase()).toContain("PELICAN");
      expect(first.init.apiKeySource).not.toBe("none");
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
  }, 300_000);
});
