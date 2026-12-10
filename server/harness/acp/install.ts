/**
 * `hankweave harness add`: install a known door's adapter into
 * `<cache dir>/harnesses/<id>/<version>/` (resolve.ts reads it back), and the
 * status `harness list`, `--validate` and the banner show.
 *
 * Prefers `npm` when present on PATH and falls back to `bun` (or the compiled
 * Hankweave binary itself with `BUN_BE_BUN=1`) so Bun-only environments and
 * standalone binaries can install adapters without Node/npm.
 *
 * An install goes to a temporary sibling directory and is renamed into place
 * only once the package manager succeeded and the adapter runs, so a failed
 * install leaves nothing behind. Optional dependencies stay in: the Claude
 * Code binary is an optional dependency of the Agent SDK the adapter pins.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CLAUDE_CODE_HARNESS } from "../../provider-ids.js";
import { findOnPath, isCompiledExecutable, type Logger } from "../../utils.js";
import type { AcpDoor } from "./door.js";
import {
  doorInstallRoot,
  installedBin,
  installedVersions,
  type ResolvedCommand,
  resolveDoorCommand,
} from "./resolve.js";
import { spawnCommand } from "./spawn-command.js";
import { type TestedDoor, testedDoor } from "./tested.js";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RunCommand = (
  command: string,
  args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv },
) => Promise<RunResult>;

export interface InstallOptions {
  version?: string;
  env?: NodeJS.ProcessEnv;
  logger?: Pick<Logger, "log">;
  run?: RunCommand;
}

export interface InstallResult {
  version: string;
  /** The installed adapter executable. */
  bin: string;
  /** The agent's version (`<bin> --cli --version` for Claude Code), when it reported one. */
  agentVersion?: string;
}

const defaultRun: RunCommand = (bin, args, options) => {
  const { promise, resolve, reject } = Promise.withResolvers<RunResult>();
  const command = spawnCommand(bin, args, process.platform, process.env.ComSpec, options.env);
  const child = spawn(command.file, command.args, {
    cwd: options.cwd,
    env: command.env ?? options.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsVerbatimArguments: command.windowsVerbatimArguments,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.on("error", reject);
  child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  return promise;
};

function lastLines(text: string, n = 15): string {
  return text.trim().split("\n").slice(-n).join("\n");
}

/** Install a known door's adapter; returns where and which versions. */
export async function installDoor(
  door: AcpDoor,
  options: InstallOptions = {},
): Promise<InstallResult> {
  const env = options.env ?? process.env;
  const run = options.run ?? defaultRun;
  const version = installableVersion(door, options.version);
  const installer = packageInstaller(door, Boolean(options.run), env);

  const root = doorInstallRoot(door.id, env);
  const dest = path.join(root, version);
  fs.mkdirSync(root, { recursive: true });
  const staging = fs.mkdtempSync(path.join(root, `.install-${version}-`));
  const spec = `${door.adapterPackage}@${version}`;
  try {
    options.logger?.log(`Installing ${spec} into ${dest} (via ${installer.label})`);
    const result = await run(installer.command, installer.args(staging, spec), {
      cwd: staging,
      env: installer.env ?? env,
    });
    if (result.code !== 0) {
      throw new Error(
        `${installer.label} install ${spec} failed (exit ${result.code}):\n${lastLines(result.stderr || result.stdout)}`,
      );
    }
    const stagedBin = installedBin(door, staging);
    if (!fs.existsSync(stagedBin))
      throw new Error(`${installer.label} installed ${spec} but ${stagedBin} is missing`);

    const agentVersion = await stagedAgentVersion(door, stagedBin, run, env);

    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(staging, dest);
    return { version, bin: installedBin(door, dest), agentVersion };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** The adapter version to install: the requested one, else the last-tested; known doors only. */
function installableVersion(door: AcpDoor, requested: string | undefined): string {
  if (!door.adapterPackage || !door.binName) {
    throw new Error(
      `Harness '${door.id}' is a custom harness: hankweave can't install it. ` +
        `Give its command in hankweave.json harnesses.${door.id}.command.`,
    );
  }
  const version = requested ?? testedDoor(door.id)?.adapter.version;
  if (!version) throw new Error(`No tested version recorded for '${door.id}': pass --version.`);
  if (!/^[0-9A-Za-z.+-]+$/.test(version)) throw new Error(`Invalid version '${version}'`);
  return version;
}

interface PackageInstaller {
  label: "npm" | "bun";
  command: string;
  args: (staging: string, spec: string) => string[];
  env?: NodeJS.ProcessEnv;
}

/**
 * Pick npm on PATH, else bun on PATH, else the compiled binary's embedded Bun
 * (`BUN_BE_BUN=1`). A caller-supplied runner gets plain "npm" for tests.
 */
function packageInstaller(
  door: AcpDoor,
  customRunner: boolean,
  env: NodeJS.ProcessEnv,
): PackageInstaller {
  const npm = customRunner
    ? "npm"
    : findOnPath(process.platform === "win32" ? "npm.cmd" : "npm", env);
  if (npm) {
    return {
      label: "npm",
      command: npm,
      args: (staging, spec) => [
        "install",
        "--prefix",
        staging,
        "--no-audit",
        "--no-fund",
        "--omit=dev",
        spec,
      ],
    };
  }
  const bun = findOnPath(process.platform === "win32" ? "bun.exe" : "bun", env);
  if (bun) {
    return {
      label: "bun",
      command: bun,
      args: (staging, spec) => ["add", "--cwd", staging, "--no-save", spec],
    };
  }
  if (typeof Bun !== "undefined" && isCompiledExecutable()) {
    return {
      label: "bun",
      command: process.execPath,
      args: (staging, spec) => ["add", "--cwd", staging, "--no-save", spec],
      env: { ...env, BUN_BE_BUN: "1" },
    };
  }
  const alt = door.commandEnv
    ? ` Alternatively, set ${door.commandEnv} to an adapter installed another way.`
    : "";
  throw new Error(
    `Installing ${door.label} needs npm (Node.js) or bun on PATH, and neither was found.${alt}`,
  );
}

/** Claude Code's version from the staged adapter (`--cli --version`); other doors report none. */
async function stagedAgentVersion(
  door: AcpDoor,
  stagedBin: string,
  run: RunCommand,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  if (door.id !== CLAUDE_CODE_HARNESS) return undefined;
  const check = await run(stagedBin, ["--cli", "--version"], { env });
  if (check.code !== 0) {
    throw new Error(
      `${door.label} installed but '${door.binName} --cli --version' failed (exit ${check.code}):\n` +
        lastLines(check.stderr || check.stdout),
    );
  }
  return check.stdout.trim().match(/\d+\.\d+\.\d+\S*/)?.[0];
}

export interface DoorStatus {
  /** The command that would run, or undefined. */
  resolved: ResolvedCommand | undefined;
  /** Versions `harness add` installed, newest first. */
  installed: string[];
  tested: TestedDoor | undefined;
  /** An install would run, and it isn't the last-tested adapter version. */
  differsFromTested: boolean;
}

export function doorStatus(door: AcpDoor, env: NodeJS.ProcessEnv = process.env): DoorStatus {
  const resolved = resolveDoorCommand(door, env);
  const tested = testedDoor(door.id);
  const installed = installedVersions(door, env).map((entry) => entry.version);
  const differsFromTested =
    tested !== undefined &&
    resolved?.installedVersion !== undefined &&
    resolved.installedVersion !== tested.adapter.version;
  return { resolved, installed, tested, differsFromTested };
}
