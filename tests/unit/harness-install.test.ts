import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configureAcpHarnesses, doorFor, KNOWN_DOORS } from "../../server/harness/acp/door.js";
import { doorStatus, installDoor, type RunCommand } from "../../server/harness/acp/install.js";
import { doorInstallRoot, installedBin } from "../../server/harness/acp/resolve.js";
import { testedDoor } from "../../server/harness/acp/tested.js";

const maybeDoor = KNOWN_DOORS.get("claude-code");
const tested = testedDoor("claude-code");
if (!maybeDoor || !tested) {
  throw new Error("the claude-code door and its tested.json entry must exist");
}
const door = maybeDoor;
let cache: string;
let env: NodeJS.ProcessEnv;

/** A fake npm: writes the adapter bin into --prefix; `--cli --version` reports 2.1.333. */
function fakeRun(calls: Array<{ command: string; args: string[] }>, npmCode = 0): RunCommand {
  return async (command, args) => {
    calls.push({ command, args });
    if (command === "npm") {
      const bin = installedBin(door, args[args.indexOf("--prefix") + 1]);
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, "#!/bin/sh\n");
      return npmCode === 0
        ? { code: 0, stdout: "added 3 packages", stderr: "" }
        : { code: npmCode, stdout: "", stderr: "npm ERR! 404 Not Found" };
    }
    return { code: 0, stdout: "2.1.333 (Claude Code)\n", stderr: "" };
  };
}

beforeEach(() => {
  cache = fs.mkdtempSync(path.join(os.tmpdir(), "hw-install-"));
  env = { HANKWEAVE_CACHE_DIR: cache, PATH: "" };
  configureAcpHarnesses({});
});
afterEach(() => {
  fs.rmSync(cache, { recursive: true, force: true });
  configureAcpHarnesses({});
});

describe("installDoor", () => {
  test("installs the tested version by default and verifies the agent", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const result = await installDoor(door, { env, run: fakeRun(calls) });
    const version = tested.adapter.version;
    expect(result.version).toBe(version);
    expect(result.agentVersion).toBe("2.1.333");
    expect(result.bin).toBe(
      installedBin(door, path.join(doorInstallRoot("claude-code", env), version)),
    );
    expect(fs.existsSync(result.bin)).toBe(true);
    expect(calls[0].args).toContain(`@agentclientprotocol/claude-agent-acp@${version}`);
    expect(calls[0].args).toContain("--omit=dev");
    expect(calls[0].args).not.toContain("--omit=optional");
    expect(calls[1].args).toEqual(["--cli", "--version"]);
    // Only the final version dir remains.
    expect(fs.readdirSync(doorInstallRoot("claude-code", env))).toEqual([version]);
    const status = doorStatus(door, env);
    expect(status.resolved?.source).toBe("installed");
    expect(status.installed).toEqual([version]);
    expect(status.differsFromTested).toBe(false);
  });

  test("an explicit version that differs from tested is flagged", async () => {
    await installDoor(door, { env, version: "0.200.0", run: fakeRun([]) });
    const status = doorStatus(door, env);
    expect(status.resolved?.installedVersion).toBe("0.200.0");
    expect(status.differsFromTested).toBe(true);
  });

  test("a failed npm leaves nothing behind", async () => {
    await expect(installDoor(door, { env, run: fakeRun([], 1) })).rejects.toThrow(
      /npm install .* failed.*404/s,
    );
    expect(fs.readdirSync(doorInstallRoot("claude-code", env))).toEqual([]);
  });

  test("refuses a custom door", async () => {
    configureAcpHarnesses({ custom: { mine: { command: ["x"], providers: ["anthropic"] } } });
    const mine = doorFor("mine");
    if (!mine) throw new Error("the custom door was not configured");
    await expect(installDoor(mine, { env, run: fakeRun([]) })).rejects.toThrow(/custom harness/);
  });

  test("names npm and the env override when npm is missing", async () => {
    await expect(installDoor(door, { env })).rejects.toThrow(
      /npm \(Node\.js\).*HANKWEAVE_CLAUDE_ACP/s,
    );
  });

  test("falls back to bun add when npm is absent from PATH", async () => {
    if (process.platform === "win32") return;
    const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-fake-bun-"));
    try {
      const version = tested.adapter.version;
      const fakeBun = path.join(fakeBinDir, "bun");
      // Fake bun: creates node_modules/.bin/claude-agent-acp on `add` and prints version when invoked on it.
      fs.writeFileSync(
        fakeBun,
        `#!/bin/sh
if [ "$1" = "add" ]; then
  shift
  while [ $# -gt 0 ]; do
    if [ "$1" = "--cwd" ]; then shift; STAGING="$1"; fi
    shift
  done
  mkdir -p "$STAGING/node_modules/.bin"
  printf '#!/bin/sh\\necho "2.1.333 (Claude Code)"\\n' > "$STAGING/node_modules/.bin/claude-agent-acp"
  chmod +x "$STAGING/node_modules/.bin/claude-agent-acp"
  exit 0
fi
exit 1
`,
      );
      fs.chmodSync(fakeBun, 0o755);

      const bunOnlyEnv = { HANKWEAVE_CACHE_DIR: cache, PATH: `${fakeBinDir}:/bin:/usr/bin` };
      const result = await installDoor(door, { env: bunOnlyEnv });
      expect(result.version).toBe(version);
      expect(result.agentVersion).toBe("2.1.333");
      expect(fs.existsSync(result.bin)).toBe(true);
    } finally {
      fs.rmSync(fakeBinDir, { recursive: true, force: true });
    }
  });
});
