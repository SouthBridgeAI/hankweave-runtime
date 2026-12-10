#!/usr/bin/env bun
/**
 * Live door suite: Claude Code over ACP on a Claude subscription, through
 * CLAUDE_CODE_OAUTH_TOKEN (what `claude setup-token` prints) and nothing else.
 *
 * An interactive `claude login` never reaches a codon: the door moves
 * CLAUDE_CONFIG_DIR into the execution, and Claude Code keys its stored login
 * (and the macOS Keychain entry) to that folder. The token travels in the
 * environment instead, and this suite is what keeps that route working.
 *
 * Isolation: no Anthropic key (the runner grants only the token; the launch
 * unsets the key too), no other Anthropic credential or endpoint, and the
 * caller's Claude Code config out of reach (tests/utils/claude-code-door.ts).
 * A green run can only have come from the token.
 *
 * CI gets the token from the CLAUDE_CODE_OAUTH_TOKEN secret, which
 * scripts/sync-claude-oauth-token.ts sets.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  assistantText,
  type DoorRun,
  HAIKU,
  installPinnedClaudeCode,
  launchDoorHank,
  type PinnedClaudeCode,
  readCodonLog,
  runCli,
  stopQuietly,
} from "../utils/claude-code-door.js";

const TOKEN = process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || undefined;

/** Every other way an Anthropic credential could reach Claude Code. */
const OTHER_ANTHROPIC_SOURCES = [
  "ANTHROPIC_API_KEY",
  "HANKWEAVE_SENTINEL_ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_BASE_URL",
];

const CODON = {
  id: "subscription-haiku",
  name: "Subscription Haiku",
  harness: "claude-code",
  model: HAIKU,
  continuationMode: "fresh",
  promptText: "Reply with exactly: SUBSCRIPTION OK",
};

describe("Claude Code door: Claude subscription token (live)", () => {
  let door: PinnedClaudeCode;
  let run: DoorRun | undefined;
  const tokenOnly = () => ({
    anthropic: false,
    env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN ?? "" },
    unsetEnv: OTHER_ANTHROPIC_SOURCES,
  });

  beforeAll(async () => {
    door = await installPinnedClaudeCode();
  }, 300_000);

  afterAll(async () => {
    await stopQuietly(run);
    door?.remove();
  }, 60_000);

  test.skipIf(!TOKEN)(
    "the startup check accepts the token alone",
    () => {
      const hankDir = fs.mkdtempSync(path.join(door.cacheDir, "validate-"));
      const hankPath = path.join(hankDir, "hank.json");
      fs.writeFileSync(hankPath, JSON.stringify({ hank: [CODON] }, null, 2));
      const validate = runCli(door, ["--validate", "--config", hankPath], tokenOnly());
      expect(validate.output).toContain("confirmed by Claude Code session/new");
      expect(validate.exitCode).toBe(0);
    },
    180_000,
  );

  test.skipIf(!TOKEN)(
    "a codon runs on the token alone",
    async () => {
      run = await launchDoorHank(door, { name: "subscription", codons: [CODON], ...tokenOnly() });
      await run.server.waitForEvent("server.ready", 60_000);
      await run.server.waitForRunToComplete(300_000);

      const codon = run.server.getState().runs[0]?.codons.find((c) => c.codonId === CODON.id);
      expect(codon?.status).toBe("completed");
      const log = readCodonLog(run.executionDir, CODON.id);
      expect(assistantText(log)).toContain("SUBSCRIPTION OK");
      expect(log.at(-1)).toMatchObject({ type: "result", is_error: false });
    },
    400_000,
  );
});
