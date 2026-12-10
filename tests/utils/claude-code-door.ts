/**
 * Shared setup for the Claude Code door suites (tests/e2e/claude-code-*.test.ts):
 * the real `@agentclientprotocol/claude-agent-acp` adapter, installed at the
 * version harnesses/tested.json pins, driven through the real hankweave CLI.
 *
 * Each suite installs the adapter once (beforeAll) into a temporary
 * HANKWEAVE_CACHE_DIR with the product's own installer (`installDoor`, what
 * `hankweave harness add claude-code` runs), so the server under test finds
 * it the way a user's would: as an install under `<cache>/harnesses/`, not
 * through HANKWEAVE_CLAUDE_ACP. The install is ~460 MB (the Agent SDK's
 * Claude Code binary) and is deleted in afterAll.
 *
 * Certification: when the suite runner sets HANKWEAVE_TEST_DOOR_REPORT, the
 * install writes what it installed there (adapter, Agent SDK, Claude Code,
 * ACP protocol). After a run in which every certifying suite passed, the
 * runner rewrites the door's entry in harnesses/tested.json from those
 * reports (scripts/test-suite.ts, certifyDoors).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AcpConnection,
  type InitializeResult,
  initializeParams,
} from "../../server/harness/acp/connection.js";
import { type AcpDoor, KNOWN_DOORS } from "../../server/harness/acp/door.js";
import { installDoor } from "../../server/harness/acp/install.js";
import { CLAUDE_CODE_HARNESS } from "../../server/provider-ids.js";
import { DOOR_REPORT_ENV, type DoorReport } from "../suite-manifest.js";
import { type LaunchedServer, launchHankweave } from "./hankweave-server-test-helpers.js";
import { generateTestTimestamp, getFreePort } from "./test-helpers.js";

const PROJECT_ROOT = path.resolve(import.meta.dir, "../..");
const TEST_AREA = path.join(PROJECT_ROOT, "tests", "test-area");

/**
 * Ambient variables that would steer the server or Claude Code away from the
 * install under test or the credential the suite grants: an adapter override,
 * another harness, the caller's own Claude Code session (this suite may be
 * run from inside one), its config, endpoint and login.
 */
const AMBIENT_UNSET = [
  "HANKWEAVE_CLAUDE_ACP",
  "HANKWEAVE_OMP",
  "HANKWEAVE_RUNTIME_HARNESS",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECUTABLE",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
];

function knownDoor(): AcpDoor {
  const door = KNOWN_DOORS.get(CLAUDE_CODE_HARNESS);
  if (!door?.adapterPackage) throw new Error("no installable claude-code door");
  return door;
}

/** The Claude Code door, as server/harness/acp/door.ts declares it. */
const CLAUDE_CODE = knownDoor();
export const HAIKU = "anthropic/claude-haiku-4-5";

/** The Anthropic key a live suite runs on: the bare key, or the runner's sentinel alias. */
function anthropicKey(): string | undefined {
  return (
    process.env.ANTHROPIC_API_KEY?.trim() ||
    process.env.HANKWEAVE_SENTINEL_ANTHROPIC_API_KEY?.trim() ||
    undefined
  );
}

export interface PinnedClaudeCode {
  /** The temporary HANKWEAVE_CACHE_DIR holding the install. */
  cacheDir: string;
  /** The installed adapter executable. */
  bin: string;
  /** The install prefix: every door process's command line contains it. */
  prefix: string;
  report: DoorReport;
  /** Delete the install. */
  remove(): void;
}

/** The installed Agent SDK's version: the adapter's own copy, else the hoisted one. */
function agentSdkVersion(prefix: string): string | undefined {
  const candidates = [
    "node_modules/@agentclientprotocol/claude-agent-acp/node_modules/@anthropic-ai/claude-agent-sdk/package.json",
    "node_modules/@anthropic-ai/claude-agent-sdk/package.json",
  ];
  for (const candidate of candidates) {
    const file = path.join(prefix, candidate);
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf-8")).version;
  }
  return undefined;
}

/** The ACP protocol the adapter answers initialize with (no session, no spend). */
async function acpProtocol(bin: string, cwd: string): Promise<number> {
  const connection = AcpConnection.spawn({
    command: [bin],
    cwd,
    env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(cwd, "claude-config") },
  });
  try {
    const init = await connection.request<InitializeResult>(
      "initialize",
      initializeParams(),
      60_000,
    );
    if (init?.agentInfo?.name !== CLAUDE_CODE.agentName) {
      throw new Error(`The installed adapter answered as ${JSON.stringify(init?.agentInfo)}`);
    }
    return Number(init.protocolVersion);
  } finally {
    await connection.shutdown(5_000);
  }
}

/**
 * Install the adapter version tested.json pins into a fresh temporary cache
 * dir, the way `hankweave harness add claude-code` does, and record what
 * landed. Call once per test file, in beforeAll.
 */
export async function installPinnedClaudeCode(): Promise<PinnedClaudeCode> {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hw-door-claude-code-"));
  const env = { ...process.env, HANKWEAVE_CACHE_DIR: cacheDir };
  const started = Date.now();
  const installed = await installDoor(CLAUDE_CODE, {
    env,
    logger: { log: (message: string) => console.log(`[door] ${message}`) },
  });
  const prefix = path.dirname(path.dirname(path.dirname(installed.bin)));
  const agentSdk = agentSdkVersion(prefix);
  if (!installed.agentVersion) throw new Error("The install reported no Claude Code version");
  const report: DoorReport = {
    door: CLAUDE_CODE.id,
    adapter: { package: CLAUDE_CODE.adapterPackage ?? "", version: installed.version },
    ...(agentSdk ? { agentSdk } : {}),
    agent: { name: CLAUDE_CODE.label, version: installed.agentVersion },
    acpProtocol: await acpProtocol(installed.bin, cacheDir),
  };
  console.log(
    `[door] installed ${JSON.stringify(report)} in ${((Date.now() - started) / 1000).toFixed(1)}s`,
  );
  const reportPath = process.env[DOOR_REPORT_ENV];
  if (reportPath) {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  return {
    cacheDir,
    bin: installed.bin,
    prefix,
    report,
    remove: () => fs.rmSync(cacheDir, { recursive: true, force: true }),
  };
}

/** Command lines of every live process started from the install (the adapter, Claude Code). */
export function doorProcesses(door: PinnedClaudeCode): string[] {
  return processesWith(door.prefix);
}

/** Wait until no process started from the install is left; returns what remains at the deadline. */
export async function waitForNoDoorProcesses(
  door: PinnedClaudeCode,
  timeoutMs = 20_000,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let left = doorProcesses(door);
  while (left.length > 0 && Date.now() < deadline) {
    await Bun.sleep(250);
    left = doorProcesses(door);
  }
  return left;
}

/** Processes whose command line carries a marker (a tool command the agent started). */
export function processesWith(marker: string): string[] {
  if (process.platform === "win32") return [];
  const ps = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf-8" });
  return ps.stdout
    .split("\n")
    .filter((line) => line.includes(marker) && !line.includes("ps -axo"))
    .map((line) => line.trim());
}

interface DoorEnvOptions {
  /** Env for the server (on top of the door's). */
  env?: Record<string, string>;
  /** Extra variables to remove from the server's env. */
  unsetEnv?: string[];
  /** Run on the Anthropic key (default true); false leaves ANTHROPIC_API_KEY unset. */
  anthropic?: boolean;
}

/** The server's env: the pinned install as its only Claude Code, and the granted key. */
function doorServerEnv(
  door: PinnedClaudeCode,
  options: DoorEnvOptions,
): { env: Record<string, string>; unsetEnv: string[] } {
  const key = options.anthropic === false ? undefined : anthropicKey();
  const unsetEnv = [...AMBIENT_UNSET, ...(options.unsetEnv ?? [])];
  if (!key) unsetEnv.push("ANTHROPIC_API_KEY");
  const env = {
    HANKWEAVE_CACHE_DIR: door.cacheDir,
    ...(key ? { ANTHROPIC_API_KEY: key } : {}),
    ...options.env,
  };
  return { env, unsetEnv: unsetEnv.filter((name) => !(name in env)) };
}

/** Run the CLI to completion (`--validate`, `harness list`): exit code and output. */
export function runCli(
  door: PinnedClaudeCode,
  args: string[],
  options: DoorEnvOptions = {},
): { exitCode: number; output: string } {
  const { env, unsetEnv } = doorServerEnv(door, options);
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  for (const name of unsetEnv) delete childEnv[name];
  // process.execPath, not "bun": a caller may narrow PATH to hide adapters on it.
  const entry = path.join(PROJECT_ROOT, "server/index.ts");
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: PROJECT_ROOT,
    env: childEnv,
    encoding: "utf-8",
    timeout: 120_000,
  });
  return { exitCode: result.status ?? 1, output: `${result.stdout}\n${result.stderr}` };
}

export interface DoorRunOptions extends DoorEnvOptions {
  /** Names the work directory and log prefix. */
  name: string;
  /** The hank's `hank` array. */
  codons: unknown[];
  /** Extra top-level hank fields. */
  hank?: Record<string, unknown>;
  /** Extra files next to hank.json (relative path → content), for promptFile. */
  files?: Record<string, string>;
}

export interface DoorRun {
  server: LaunchedServer;
  workDir: string;
  executionDir: string;
}

/**
 * Launch the real CLI (`bun server/index.ts`) on a hank, with the pinned
 * install as its only Claude Code. The execution lives under tests/test-area,
 * where the runner's spend meter reads its state.json.
 */
export async function launchDoorHank(
  door: PinnedClaudeCode,
  options: DoorRunOptions,
): Promise<DoorRun> {
  fs.mkdirSync(TEST_AREA, { recursive: true });
  const workDir = path.join(TEST_AREA, `claude-code-${options.name}-${generateTestTimestamp()}`);
  fs.mkdirSync(workDir, { recursive: true });
  const configPath = path.join(workDir, "hank.json");
  fs.writeFileSync(configPath, JSON.stringify({ ...options.hank, hank: options.codons }, null, 2));
  for (const [relative, content] of Object.entries(options.files ?? {})) {
    fs.writeFileSync(path.join(workDir, relative), content);
  }
  const dataPath = path.join(workDir, "input.txt");
  fs.writeFileSync(dataPath, "claude-code door suite input\n");
  const executionDir = path.join(workDir, "execution");

  const { env, unsetEnv } = doorServerEnv(door, options);
  const server = await launchHankweave({
    port: await getFreePort(),
    configPath,
    dataDir: dataPath,
    executionDir,
    reuseTestDirectory: true,
    logPrefix: `[claude-code-${options.name}]`,
    extraArgs: ["--force"],
    env,
    unsetEnv,
  });
  return { server, workDir, executionDir };
}

export interface CodonLogRecord {
  type: string;
  subtype?: string;
  session_id?: string;
  model?: string;
  is_error?: boolean;
  result?: string;
  num_turns?: number;
  total_cost_usd?: number;
  trigger?: string;
  compact_metadata?: { trigger?: string };
  message?: {
    id?: string;
    usage?: Record<string, number>;
    content?: Array<{ type: string; text?: string; name?: string; input?: unknown }>;
  };
}

/** A codon's JSONL log (`<codon id>-codon.log`, `#` as `-`), from whichever run holds it. */
export function readCodonLog(executionDir: string, codonId: string): CodonLogRecord[] {
  const runsDir = path.join(executionDir, ".hankweave", "runs");
  if (!fs.existsSync(runsDir)) return [];
  const name = `${codonId.replace("#", "-")}-codon.log`;
  const file = fs
    .readdirSync(runsDir)
    .map((run) => path.join(runsDir, run, name))
    .find((candidate) => fs.existsSync(candidate));
  if (!file) return [];
  return fs
    .readFileSync(file, "utf-8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

/** The text of every assistant message in a codon log. */
export function assistantText(records: CodonLogRecord[]): string {
  return records
    .filter((record) => record.type === "assistant")
    .flatMap((record) => record.message?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

/** Count compact_boundary records across every codon log of an execution. */
export function countCompactBoundaries(executionDir: string): number {
  const runsDir = path.join(executionDir, ".hankweave", "runs");
  if (!fs.existsSync(runsDir)) return 0;
  let count = 0;
  for (const run of fs.readdirSync(runsDir)) {
    for (const file of fs.readdirSync(path.join(runsDir, run))) {
      if (!file.endsWith("-codon.log")) continue;
      for (const line of fs.readFileSync(path.join(runsDir, run, file), "utf-8").split("\n")) {
        if (line.includes('"compact_boundary"')) count++;
      }
    }
  }
  return count;
}

/** Stop a server if it still runs; never throws. */
export async function stopQuietly(run: DoorRun | undefined): Promise<void> {
  const server = run?.server;
  if (!server) return;
  if (server.process.exitCode === null && server.process.signalCode === null) {
    await server.stop(15_000).catch(() => {});
  }
}
