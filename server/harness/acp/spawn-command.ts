/**
 * How to start a command with node:child_process.
 *
 * - On Windows, npm's bins (`claude-agent-acp.cmd`, `npm.cmd`) are batch files,
 *   which `spawn` won't start without a shell: they run through cmd.exe, with
 *   the command line quoted for it and passed verbatim.
 * - On Unix, npm/bun JS shims like `claude-agent-acp` start with
 *   `#!/usr/bin/env node`. When `node` isn't on PATH (for example, a Bun-only
 *   container or a standalone compiled Hankweave binary), run that JS shim
 *   with Bun instead (`bun` on PATH, or this executable with `BUN_BE_BUN=1`
 *   when running as a compiled Bun binary).
 * - Everything else starts directly.
 */
import fs from "node:fs";
import { findOnPath, isCompiledExecutable } from "../../utils.js";

export interface SpawnCommand {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
  /** Set when the spawned command needs extra env (e.g. `BUN_BE_BUN=1`). */
  env?: NodeJS.ProcessEnv;
}

/** Whether `bin` is an existing script whose shebang asks for `node`. */
function hasNodeShebang(bin: string): boolean {
  let fd: number | undefined;
  try {
    if (!fs.statSync(bin).isFile()) return false;
    fd = fs.openSync(bin, "r");
    const buf = Buffer.alloc(64);
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    const firstLine = buf.subarray(0, read).toString("utf-8").split(/\r?\n/, 1)[0] ?? "";
    return /^#!\s*\/usr\/bin\/env\s+(?:-\S+\s+)*node\b/.test(firstLine);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Bun executable to run a JS shim when `node` isn't on PATH, or undefined. */
function bunFallbackRuntime(
  env: NodeJS.ProcessEnv,
): { file: string; env?: NodeJS.ProcessEnv } | undefined {
  const onPath = findOnPath("bun", env);
  if (onPath) return { file: onPath };
  if (typeof Bun !== "undefined") {
    return isCompiledExecutable()
      ? { file: process.execPath, env: { ...env, BUN_BE_BUN: "1" } }
      : { file: process.execPath };
  }
  return undefined;
}

export function spawnCommand(
  bin: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  comSpec: string = process.env.ComSpec ?? "cmd.exe",
  env?: NodeJS.ProcessEnv,
): SpawnCommand {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const line = [bin, ...args].map((part) => `"${part.replaceAll('"', '""')}"`).join(" ");
    return { file: comSpec, args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
  }
  if (platform !== "win32" && env && !findOnPath("node", env) && hasNodeShebang(bin)) {
    const bun = bunFallbackRuntime(env);
    if (bun) {
      return {
        file: bun.file,
        args: [bin, ...args],
        ...(bun.env ? { env: bun.env } : {}),
      };
    }
  }
  return { file: bin, args: [...args] };
}
