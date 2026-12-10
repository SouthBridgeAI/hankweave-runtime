#!/usr/bin/env bun
/**
 * Live door suite: Claude Code over ACP on Amazon Bedrock.
 *
 * Restores the Agent SDK cell of bedrock-auth-e2e (develop: `haiku-agent-sdk`)
 * on the ACP door: the pinned adapter, the real CLI, and
 * `amazon-bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0` on the AWS key
 * pair alone. The door turns on CLAUDE_CODE_USE_BEDROCK for an amazon-bedrock
 * codon and passes the model through `_meta…options.model` (a Bedrock id is
 * not among the models the adapter offers; vetting item 12).
 *
 * Isolation, as in bedrock-auth-e2e: no Anthropic key (the runner strips it;
 * the launch unsets it too), every other AWS credential source unset, the AWS
 * config and credentials files pointed at nothing (a dev machine's ~/.aws
 * would mask a broken scheme), and IMDS off. A green run can only have come
 * from the key pair.
 *
 * The codon makes a real tool call: the vetting left headless tool use on
 * Bedrock unexercised (the session's mode briefly flipped to acceptEdits),
 * and a codon that can't write files isn't a working harness.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type DoorRun,
  installPinnedClaudeCode,
  launchDoorHank,
  type PinnedClaudeCode,
  readCodonLog,
  stopQuietly,
} from "../utils/claude-code-door.js";

const BEDROCK_MODEL_ID = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const KEY_PAIR =
  process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
    ? { id: process.env.AWS_ACCESS_KEY_ID, secret: process.env.AWS_SECRET_ACCESS_KEY }
    : undefined;

/** Every other way AWS credentials could reach the agent. */
const OTHER_AWS_SOURCES = [
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_BEARER_TOKEN_BEDROCK",
  "BEDROCK_API_KEY",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_ROLE_ARN",
  "AWS_ROLE_SESSION_NAME",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "ANTHROPIC_BEDROCK_BASE_URL",
];

describe("Claude Code door: Amazon Bedrock (live)", () => {
  let door: PinnedClaudeCode;
  let run: DoorRun | undefined;

  beforeAll(async () => {
    door = await installPinnedClaudeCode();
  }, 300_000);

  afterAll(async () => {
    await stopQuietly(run);
    door?.remove();
  }, 60_000);

  test.skipIf(!KEY_PAIR)(
    "a codon runs on Bedrock with the key pair alone, tool call included",
    async () => {
      if (!KEY_PAIR) throw new Error("unreachable");
      run = await launchDoorHank(door, {
        name: "bedrock",
        anthropic: false,
        env: {
          AWS_ACCESS_KEY_ID: KEY_PAIR.id,
          AWS_SECRET_ACCESS_KEY: KEY_PAIR.secret,
          AWS_REGION: process.env.AWS_REGION ?? "us-east-1",
          AWS_EC2_METADATA_DISABLED: "true",
          AWS_SHARED_CREDENTIALS_FILE: path.join(door.cacheDir, "no-such-credentials"),
          AWS_CONFIG_FILE: path.join(door.cacheDir, "no-such-config"),
        },
        unsetEnv: OTHER_AWS_SOURCES,
        codons: [
          {
            id: "bedrock-haiku",
            name: "Bedrock Haiku",
            harness: "claude-code",
            model: `amazon-bedrock/${BEDROCK_MODEL_ID}`,
            continuationMode: "fresh",
            promptText:
              "Use the Write tool to create the file bedrock.txt containing exactly the text BEDROCK OK. Then reply with: DONE",
          },
        ],
      });
      await run.server.waitForEvent("server.ready", 60_000);
      await run.server.waitForRunToComplete(300_000);

      const codon = run.server
        .getState()
        .runs[0]?.codons.find((c) => c.codonId === "bedrock-haiku");
      expect(codon?.status).toBe("completed");

      const log = readCodonLog(run.executionDir, "bedrock-haiku");
      // Claude Code itself reports the Bedrock model it ran.
      const init = log.find((r) => r.type === "system" && r.subtype === "init");
      expect(init?.model).toBe(BEDROCK_MODEL_ID);
      const tools = log
        .filter((r) => r.type === "assistant")
        .flatMap((r) => r.message?.content ?? [])
        .filter((part) => part.type === "tool_use")
        .map((part) => part.name);
      expect(tools).toContain("Write");
      const written = path.join(run.executionDir, "agentRoot", "bedrock.txt");
      expect(fs.readFileSync(written, "utf-8").trim()).toBe("BEDROCK OK");
      expect(codon && "finalCost" in codon ? codon.finalCost : 0).toBeGreaterThan(0);
    },
    400_000,
  );
});
