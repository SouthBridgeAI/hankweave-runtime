import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configureAcpHarnesses, KNOWN_DOORS } from "../../server/harness/acp/door.js";
import type { RunCommand } from "../../server/harness/acp/install.js";
import { installedBin } from "../../server/harness/acp/resolve.js";
import { testedDoor } from "../../server/harness/acp/tested.js";
import {
  HarnessUsageError,
  parseHarnessArgs,
  runHarnessCommand,
} from "../../server/harness-command.js";

const tested = testedDoor("claude-code");
const door = KNOWN_DOORS.get("claude-code");
if (!tested || !door) throw new Error("the claude-code door and its tested.json entry must exist");
let cache: string;
let env: NodeJS.ProcessEnv;
let out: string[];
let err: string[];

const run: RunCommand = async (command, args) => {
  if (command === "npm") {
    const bin = installedBin(door, args[args.indexOf("--prefix") + 1]);
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, "");
    return { code: 0, stdout: "", stderr: "" };
  }
  return { code: 0, stdout: `${tested.agent.version} (Claude Code)`, stderr: "" };
};

const cmd = (args: string[]) =>
  runHarnessCommand(args, { env, run, out: (l) => out.push(l), err: (l) => err.push(l) });

beforeEach(() => {
  cache = fs.mkdtempSync(path.join(os.tmpdir(), "hw-harness-cmd-"));
  env = { HANKWEAVE_CACHE_DIR: cache, PATH: "" };
  out = [];
  err = [];
  configureAcpHarnesses({});
});
afterEach(() => {
  fs.rmSync(cache, { recursive: true, force: true });
  configureAcpHarnesses({});
});

describe("parseHarnessArgs", () => {
  test("parses commands", () => {
    expect(parseHarnessArgs([])).toEqual({ command: "help" });
    expect(parseHarnessArgs(["add", "--help"])).toEqual({ command: "help" });
    expect(parseHarnessArgs(["list"])).toEqual({ command: "list" });
    expect(parseHarnessArgs(["add", "claude-code"])).toEqual({
      command: "add",
      id: "claude-code",
      version: undefined,
    });
    expect(parseHarnessArgs(["add", "claude-code", "--version", "1.2.3"])).toEqual({
      command: "add",
      id: "claude-code",
      version: "1.2.3",
    });
    expect(parseHarnessArgs(["add", "--version=1.2.3", "x"])).toEqual({
      command: "add",
      id: "x",
      version: "1.2.3",
    });
  });

  test("parses check, with and without a model", () => {
    expect(parseHarnessArgs(["check", "claude-code"])).toEqual({
      command: "check",
      id: "claude-code",
      model: undefined,
    });
    expect(parseHarnessArgs(["check", "mine", "--model=mocklocal/mock-1"])).toEqual({
      command: "check",
      id: "mine",
      model: "mocklocal/mock-1",
    });
  });

  test("rejects bad usage", () => {
    for (const bad of [
      ["nope"],
      ["add"],
      ["add", "a", "b"],
      ["add", "a", "--version"],
      ["add", "a", "--x"],
      ["check"],
      ["check", "a", "--version", "1"],
      ["check", "a", "--model"],
      ["list", "x"],
    ]) {
      expect(() => parseHarnessArgs(bad)).toThrow(HarnessUsageError);
    }
  });
});

describe("runHarnessCommand", () => {
  test("usage errors exit 2", async () => {
    expect(await cmd(["bogus"])).toBe(2);
    expect(err.join("\n")).toContain("Unknown harness command");
  });

  test("unknown id lists known ids", async () => {
    expect(await cmd(["add", "nope"])).toBe(2);
    expect(err.join("\n")).toContain("Known harnesses: claude-code");
  });

  test("--help exits 0", async () => {
    expect(await cmd(["--help"])).toBe(0);
    expect(out.join("\n")).toContain("Usage: hankweave harness");
  });

  test("add prints terms first, then where and versions", async () => {
    expect(await cmd(["add", "claude-code"])).toBe(0);
    const text = out.join("\n");
    expect(text.indexOf("commercial-terms")).toBeLessThan(text.indexOf("Installed"));
    expect(text).toContain("https://code.claude.com/docs/en/legal-and-compliance");
    expect(text).toContain("matches the last-tested versions");
    expect(text).toContain(path.join(cache, "harnesses", "claude-code"));
  });

  test("add ends with how to sign in, and how to check it", async () => {
    expect(await cmd(["add", "claude-code"])).toBe(0);
    const text = out.join("\n");
    const signIn = text.indexOf("Give Claude Code credentials");
    expect(signIn).toBeGreaterThan(text.indexOf("Installed"));
    expect(text).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(text).toContain("`claude login` isn't used");
    expect(text.trimEnd().endsWith("hankweave harness check claude-code")).toBe(true);
  });

  test("list with nothing installed", async () => {
    expect(await cmd(["list"])).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("claude-code (Claude Code)");
    expect(text).toContain("installed: none");
    expect(text).toContain("hankweave harness add claude-code");
    expect(text).toContain(`adapter ${tested.adapter.version}`);
  });

  test("list marks the version that would run and warns when it differs", async () => {
    await cmd(["add", "claude-code", "--version", "0.200.0"]);
    out = [];
    expect(await cmd(["list"])).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("* 0.200.0  (would run)");
    expect(text).toContain("(from installed)");
    expect(text).toContain("warning:");
  });

  test("list shows custom doors", async () => {
    configureAcpHarnesses({
      custom: { mine: { command: ["my-acp", "--x"], providers: ["anthropic"] } },
    });
    await cmd(["list"]);
    const text = out.join("\n");
    expect(text).toContain("mine (mine, custom, untested)");
    expect(text).toContain("my-acp --x  (from hankweave.json)");
  });
});

describe("harness check", () => {
  const MOCK = path.join(import.meta.dir, "../utils/mock-acp-agent.ts");
  let wrapperDir: string;
  let wrapper: string;

  beforeAll(() => {
    // The mock as Claude Code's adapter, through HANKWEAVE_CLAUDE_ACP as an operator's path would be.
    wrapperDir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-harness-check-"));
    if (process.platform === "win32") {
      wrapper = path.join(wrapperDir, "claude-agent-acp.cmd");
      fs.writeFileSync(wrapper, `@"${process.execPath}" "${MOCK}" %*\r\n`);
    } else {
      wrapper = path.join(wrapperDir, "claude-agent-acp");
      fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${MOCK}" "$@"\n`);
      fs.chmodSync(wrapper, 0o755);
    }
  });
  afterAll(() => fs.rmSync(wrapperDir, { recursive: true, force: true }));

  const check = (knobs: Record<string, string>, args: string[] = []) => {
    env = { ...env, HOME: wrapperDir, HANKWEAVE_CLAUDE_ACP: wrapper, ...knobs };
    return cmd(["check", "claude-code", ...args]);
  };

  test("signed in: exit 0, naming the credential variable but never its value", async () => {
    expect(await check({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-secret-value" })).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("Checking Claude Code with anthropic/claude-haiku-4-5");
    expect(text).toContain("✓ signed in");
    expect(text).toContain("credentials set: CLAUDE_CODE_OAUTH_TOKEN");
    expect(text).toContain("Claude Code is ready.");
    expect(text).not.toContain("sk-ant-oat-secret-value");
  }, 20_000);

  test("not signed in: exit 1, with every way to sign in and the claude login caveat", async () => {
    expect(await check({ MOCK_ACP_AUTH: "unauthenticated" })).toBe(1);
    const text = out.join("\n");
    expect(text).toContain("✗ signed in");
    expect(text).toContain("credentials set: none");
    for (const route of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "claude setup-token"]) {
      expect(text).toContain(route);
    }
    expect(text).toContain("`claude login` isn't used");
  }, 20_000);

  test("a session kept on 'default' is reported as refused credentials, not a model", async () => {
    expect(await check({ ANTHROPIC_API_KEY: "sk-ant-bad", MOCK_ACP_IGNORE_MODEL: "1" })).toBe(1);
    const text = out.join("\n");
    expect(text).toContain("✗ credentials");
    expect(text).toContain("API key or token is rejected");
    expect(text).not.toContain("✗ model");
  }, 20_000);

  test("nothing installed: exit 1, naming harness add", async () => {
    expect(await cmd(["check", "claude-code"])).toBe(1);
    expect(out.join("\n")).toContain("hankweave harness add claude-code");
  });

  test("a custom harness needs --model, in one of its providers", async () => {
    configureAcpHarnesses({
      custom: { mine: { command: [process.execPath, MOCK], providers: ["mocklocal"] } },
    });
    expect(await cmd(["check", "mine"])).toBe(2);
    expect(err.join("\n")).toContain("needs --model <provider>/<model>");
    expect(await cmd(["check", "mine", "--model", "anthropic/x"])).toBe(2);
    expect(err.join("\n")).toContain("runs mocklocal models, not 'anthropic'");
  });
});
