import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnCommand } from "../../server/harness/acp/spawn-command.js";

describe("spawnCommand", () => {
  test("an executable starts directly, on any platform", () => {
    expect(spawnCommand("/usr/bin/claude-agent-acp", ["--cli"], "darwin")).toEqual({
      file: "/usr/bin/claude-agent-acp",
      args: ["--cli"],
    });
    expect(spawnCommand("C:\\tools\\agent.exe", ["--cli"], "win32")).toEqual({
      file: "C:\\tools\\agent.exe",
      args: ["--cli"],
    });
  });

  test("a .cmd on Windows runs through cmd.exe, each part quoted, passed verbatim", () => {
    const bin =
      "C:\\Users\\me\\.hankweave\\harnesses\\claude-code\\0.114.0\\node_modules\\.bin\\claude-agent-acp.cmd";
    expect(
      spawnCommand(bin, ["--cli", "--version"], "win32", "C:\\Windows\\system32\\cmd.exe"),
    ).toEqual({
      file: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/s", "/c", `""${bin}" "--cli" "--version""`],
      windowsVerbatimArguments: true,
    });
  });

  test("a quote inside an argument is doubled for cmd.exe", () => {
    const { args } = spawnCommand("npm.CMD", ['say "hi"'], "win32", "cmd.exe");
    expect(args.at(-1)).toBe(`""npm.CMD" "say ""hi""""`);
  });

  // A Unix fallback (spawnCommand never takes it on win32): on Windows the fake
  // extension-less `bun` and `node` aren't executables PATH lookup can find.
  test.skipIf(process.platform === "win32")(
    "a #!/usr/bin/env node script falls back to bun when node is absent from PATH",
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-spawn-cmd-"));
      try {
        const script = path.join(dir, "claude-agent-acp");
        fs.writeFileSync(script, "#!/usr/bin/env node\nconsole.log('ok');\n");
        fs.chmodSync(script, 0o755);
        const fakeBun = path.join(dir, "bun");
        fs.writeFileSync(fakeBun, "#!/bin/sh\n");
        fs.chmodSync(fakeBun, 0o755);

        const noNode = spawnCommand(script, ["--cli", "--version"], "darwin", "cmd.exe", {
          PATH: dir,
        });
        expect(noNode).toEqual({
          file: fakeBun,
          args: [script, "--cli", "--version"],
        });

        // When node IS on PATH, the script runs directly as before.
        const fakeNode = path.join(dir, "node");
        fs.writeFileSync(fakeNode, "#!/bin/sh\n");
        fs.chmodSync(fakeNode, 0o755);
        const withNode = spawnCommand(script, ["--cli", "--version"], "darwin", "cmd.exe", {
          PATH: dir,
        });
        expect(withNode).toEqual({
          file: script,
          args: ["--cli", "--version"],
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
