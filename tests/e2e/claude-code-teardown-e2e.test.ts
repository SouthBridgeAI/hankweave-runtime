#!/usr/bin/env bun
/**
 * Live door suite: cancellation and error teardown on Claude Code over ACP.
 *
 * Restores what the Claude Agent SDK manager's unit tests pinned (develop:
 * claude-agent-sdk-manager.test.ts, claude-agent-sdk-error-teardown.test.ts:
 * a stop or a failed turn must take the agent's process down with it, or the
 * run wedges) on the ACP door, live and short: the pinned adapter, the real
 * CLI, claude-haiku-4-5.
 *
 * - `codon.forceStop` while the agent's Bash tool runs a two-minute command:
 *   the door cancels the turn (session/cancel, stdin, SIGTERM, SIGKILL of the
 *   process group), so the command, Claude Code and the adapter are all gone
 *   within seconds, and the codon log still ends with a result.
 * - An invalid API key: Claude Code's session can't take the model, so the
 *   door's model check refuses the hank at startup (no codon, no spend), and
 *   the adapter the check started is gone. A provider error in the middle of
 *   a turn is pinned offline in claude-code-mock-endpoint-e2e.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  type DoorRun,
  doorProcesses,
  HAIKU,
  installPinnedClaudeCode,
  launchDoorHank,
  type PinnedClaudeCode,
  processesWith,
  readCodonLog,
  stopQuietly,
  waitForNoDoorProcesses,
} from "../utils/claude-code-door.js";
import { ServerLaunchError } from "../utils/hankweave-server-test-helpers.js";

/**
 * Waits up to `timeoutMs` for `check` to hold. Polls on the real clock: the
 * processes watched are another program's grandchildren, and nothing signals
 * this process when they start or exit.
 */
async function eventually(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) return false;
    await Bun.sleep(250);
  }
  return true;
}

describe("Claude Code door: cancellation and error teardown (live)", () => {
  let door: PinnedClaudeCode;
  let run: DoorRun | undefined;

  beforeAll(async () => {
    door = await installPinnedClaudeCode();
  }, 300_000);

  afterEach(async () => {
    await stopQuietly(run);
    run = undefined;
  }, 60_000);

  afterAll(() => door?.remove());

  test("codon.forceStop mid tool call leaves no tool, Claude Code or adapter process", async () => {
    const marker = `DOOR_STOP_${Date.now().toString(36)}`;
    run = await launchDoorHank(door, {
      name: "cancel",
      codons: [
        {
          id: "long-tool",
          name: "Long Tool",
          harness: "claude-code",
          model: HAIKU,
          continuationMode: "fresh",
          promptText:
            "Use the Bash tool to run exactly this command in the foreground and wait for it to finish: " +
            `node -e "setTimeout(() => {}, 120000) /* ${marker} */"\n` +
            "Then reply with: DONE",
        },
      ],
    });
    await run.server.waitForEvent("server.ready", 60_000);

    // The agent's command is running: Claude Code started it, under the adapter.
    expect(await eventually(() => processesWith(marker).length > 0, 120_000)).toBe(true);
    expect(doorProcesses(door).length).toBeGreaterThan(0);

    const stoppedAt = Date.now();
    run.server.sendCommand({
      id: `stop-${marker}`,
      type: "codon.forceStop",
      data: { reason: "door suite" },
    });

    // Everything the door started is gone. The run then fails and the server
    // exits, but that alone would orphan them: the adapter runs in its own
    // process group, which only the door's kill takes down.
    expect(await eventually(() => processesWith(marker).length === 0, 30_000)).toBe(true);
    expect(await waitForNoDoorProcesses(door, 30_000)).toEqual([]);
    console.log(`[test] door torn down ${Date.now() - stoppedAt} ms after forceStop`);

    const codon = run.server.getState().runs[0]?.codons.find((c) => c.codonId === "long-tool");
    expect(codon?.status).toBe("failed");
    const log = readCodonLog(run.executionDir, "long-tool");
    expect(log.some((r) => r.type === "assistant" && JSON.stringify(r).includes(marker))).toBe(
      true,
    );
    // The log still ends the attempt: an error result for the cancelled turn.
    expect(log.at(-1)).toMatchObject({ type: "result", is_error: true });
  }, 240_000);

  test("an invalid API key is refused before any codon runs, and leaves no adapter behind", async () => {
    // With a key Anthropic rejects, Claude Code's session can't take the model
    // (it stays on 'default'), so the door's model check refuses the hank at
    // startup as refused credentials — no codon, no spend — and the check's
    // adapter is shut down.
    let refused: unknown;
    try {
      run = await launchDoorHank(door, {
        name: "bad-key",
        env: { ANTHROPIC_API_KEY: "sk-ant-api03-door-suite-invalid-key-000000000000" },
        codons: [
          {
            id: "bad-key",
            name: "Bad Key",
            harness: "claude-code",
            model: HAIKU,
            continuationMode: "fresh",
            promptText: "Reply with exactly: UNREACHABLE",
          },
        ],
      });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(ServerLaunchError);
    const stderr = (refused as ServerLaunchError).stderr;
    expect(stderr).toContain(`Can't run '${HAIKU}'`);
    expect(stderr).toContain("API key or token is rejected");
    expect(await waitForNoDoorProcesses(door, 30_000)).toEqual([]);
  }, 240_000);
});
