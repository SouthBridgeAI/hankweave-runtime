/**
 * Where a door's adapter command comes from, in a fixed order, so the same
 * answer reaches the model check and the codon:
 *
 *   1. the door's environment variable (`HANKWEAVE_CLAUDE_ACP`), a path to the
 *      adapter: the operator's explicit choice;
 *   2. hankweave.json's `harnesses.<id>.command`, for a custom door;
 *   3. an install made with `hankweave harness add`, under
 *      `<cache dir>/harnesses/<id>/<version>/` (the cache dir is
 *      $HANKWEAVE_CACHE_DIR or ~/.hankweave): the last-tested version when it
 *      is installed, else the newest installed;
 *   4. the adapter's executable on PATH.
 *
 * Never a command a hank or a `.hank` bundle names.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findOnPath } from "../../utils.js";
import { type AcpDoor, customDoorCommand } from "./door.js";
import { compareVersions, testedDoor } from "./tested.js";

export type CommandSource = "env" | "hankweave.json" | "installed" | "path";

export interface ResolvedCommand {
  /** The executable and its arguments. */
  command: string[];
  source: CommandSource;
  /** The installed adapter version, for an install made with `harness add`. */
  installedVersion?: string;
}

/** `<cache dir>/harnesses/<id>`: every version `harness add` installed for a door. */
export function doorInstallRoot(doorId: string, env: NodeJS.ProcessEnv = process.env): string {
  const cacheDir = env.HANKWEAVE_CACHE_DIR || path.join(os.homedir(), ".hankweave");
  return path.join(cacheDir, "harnesses", doorId);
}

/** The adapter executable inside one installed version's prefix. */
export function installedBin(door: AcpDoor, prefix: string): string {
  const dir = path.join(prefix, "node_modules", ".bin");
  if (process.platform !== "win32") return path.join(dir, door.binName ?? "");
  const cmd = path.join(dir, `${door.binName}.cmd`);
  if (fs.existsSync(cmd)) return cmd;
  const exe = path.join(dir, `${door.binName}.exe`);
  if (fs.existsSync(exe)) return exe;
  return cmd;
}

/** The versions installed for a door, newest first, each with its executable. */
export function installedVersions(
  door: AcpDoor,
  env: NodeJS.ProcessEnv = process.env,
): Array<{ version: string; bin: string }> {
  if (!door.binName) return [];
  const root = doorInstallRoot(door.id, env);
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names
    .map((version) => ({ version, bin: installedBin(door, path.join(root, version)) }))
    .filter((entry) => fs.existsSync(entry.bin))
    .sort((a, b) => compareVersions(b.version, a.version));
}

/** The command a door runs with here, or undefined when none of the four sources has one. */
export function resolveDoorCommand(
  door: AcpDoor,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedCommand | undefined {
  const fromEnv = door.commandEnv ? env[door.commandEnv]?.trim() : undefined;
  if (fromEnv) return { command: [fromEnv], source: "env" };

  const custom = customDoorCommand(door.id);
  if (custom) return { command: custom, source: "hankweave.json" };

  const installed = installedVersions(door, env);
  const tested = testedDoor(door.id)?.adapter.version;
  const chosen = installed.find((entry) => entry.version === tested) ?? installed[0];
  if (chosen)
    return { command: [chosen.bin], source: "installed", installedVersion: chosen.version };

  const onPath = door.binName ? findOnPath(door.binName, env) : null;
  if (onPath) return { command: [onPath], source: "path" };
  return undefined;
}

/** The message for a door no source has: what to run, and whose terms apply. */
export function missingDoorMessage(door: AcpDoor): string {
  if (!door.known) {
    return `Harness '${door.id}' has no command: add harnesses.${door.id}.command to hankweave.json.`;
  }
  const looked = [door.commandEnv, `hankweave harness add ${door.id}`, `${door.binName} on PATH`]
    .filter(Boolean)
    .join(", ");
  return (
    `${door.label} isn't installed (looked for ${looked}). Install it with ` +
    `'hankweave harness add ${door.id}'. It runs ${door.label} under its maker's terms.`
  );
}
