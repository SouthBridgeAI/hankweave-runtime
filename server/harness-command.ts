/**
 * `hankweave harness` — install, check and inspect ACP harnesses (spec 73).
 *
 *   hankweave harness add <id> [--version <v>]
 *   hankweave harness check <id> [--model <provider>/<model>]
 *   hankweave harness list
 *
 * The parser owns its whole flag namespace (nothing here touches the
 * run-mode parser). Exit codes: 0 = success · 1 = failure · 2 = usage error.
 */
import {
  type AcpDoor,
  AcpModelCheck,
  allDoors,
  type DoorStatus,
  doorFor,
  doorInstallRoot,
  doorStatus,
  type InstallResult,
  installDoor,
  KNOWN_DOORS,
  signInLines,
  signInSentence,
  testedDoor,
} from "./harness/index.js";
import type { HarnessCheckResult, HarnessCheckStep } from "./llm/index.js";

export class HarnessUsageError extends Error {}

const HARNESS_USAGE = `Usage: hankweave harness <command> [options]

Install and inspect the external agents hankweave runs codons on over the
Agent Client Protocol (ACP).

Commands:
  add <id> [--version <v>]  Install a harness's adapter (default: the last-tested version)
  check <id> [--model <provider>/<model>]
                            Check it starts, takes a model and is signed in, spending
                            nothing. Default model for claude-code:
                            anthropic/claude-haiku-4-5
  list                      Show installed versions, the command that would run, and
                            the last-tested versions

Options:
  -h, --help                Show this help

Known harnesses: ${[...KNOWN_DOORS.keys()].join(", ")}`;

/** The terms an adapter runs its agent under, per known door. */
const DOOR_TERMS: Record<string, string[]> = {
  "claude-code": [
    "https://www.anthropic.com/legal/commercial-terms",
    "https://code.claude.com/docs/en/legal-and-compliance",
  ],
};

export type HarnessArgs =
  | { command: "help" }
  | { command: "list" }
  | { command: "add"; id: string; version?: string }
  | { command: "check"; id: string; model?: string };

type AddArgs = Extract<HarnessArgs, { command: "add" }>;
type CheckArgs = Extract<HarnessArgs, { command: "check" }>;

export function parseHarnessArgs(args: string[]): HarnessArgs {
  if (args.length === 0 || args.includes("-h") || args.includes("--help"))
    return { command: "help" };
  const [command, ...rest] = args;
  if (command === "list") {
    if (rest.length > 0)
      throw new HarnessUsageError(`'harness list' takes no arguments (got '${rest[0]}')`);
    return { command: "list" };
  }
  if (command === "add") {
    const { id, value } = parseIdArgs("add", "--version", rest);
    return { command: "add", id, version: value };
  }
  if (command === "check") {
    const { id, value } = parseIdArgs("check", "--model", rest);
    return { command: "check", id, model: value };
  }
  throw new HarnessUsageError(`Unknown harness command: ${command}`);
}

/** `harness <command> <id> [<flag> <value>]`, after the command word. */
function parseIdArgs(
  command: string,
  flag: string,
  rest: string[],
): { id: string; value?: string } {
  let id: string | undefined;
  let value: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === flag) {
      value = requireValue(flag, rest[++i]);
    } else if (arg.startsWith(`${flag}=`)) {
      value = requireValue(flag, arg.slice(flag.length + 1));
    } else if (arg.startsWith("-")) {
      throw new HarnessUsageError(`Unknown option for 'harness ${command}': ${arg}`);
    } else if (id === undefined) {
      id = arg;
    } else {
      throw new HarnessUsageError(
        `'harness ${command}' takes one harness id (got '${id}' and '${arg}')`,
      );
    }
  }
  if (!id) throw new HarnessUsageError(`'harness ${command}' needs a harness id`);
  return { id, value };
}

/** Both spellings of a flag reject an empty value. */
function requireValue(flag: string, value: string | undefined): string {
  if (!value) throw new HarnessUsageError(`${flag} needs a value`);
  return value;
}

export interface HarnessCommandDeps {
  env?: NodeJS.ProcessEnv;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** npm runner, for tests (see installDoor). */
  run?: NonNullable<Parameters<typeof installDoor>[1]>["run"];
}

export async function runHarnessCommand(
  args: string[],
  deps: HarnessCommandDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const out = deps.out ?? ((line: string) => console.log(line));
  const err = deps.err ?? ((line: string) => console.error(line));

  const parsed = parseOrReport(args, err);
  if (!parsed) return 2;

  if (parsed.command === "help") {
    out(HARNESS_USAGE);
    return 0;
  }
  if (parsed.command === "list") {
    for (const line of listLines(allDoors(), env)) out(line);
    return 0;
  }
  const io = { env, out, err, run: deps.run };
  return parsed.command === "check" ? checkHarness(parsed, io) : addHarness(parsed, io);
}

/** The parsed arguments, or undefined once a usage error is reported. */
function parseOrReport(args: string[], err: (line: string) => void): HarnessArgs | undefined {
  try {
    return parseHarnessArgs(args);
  } catch (error) {
    if (!(error instanceof HarnessUsageError)) throw error;
    err(`hankweave harness: ${error.message}`);
    err("Run 'hankweave harness --help' for usage.");
    return undefined;
  }
}

interface HarnessIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  run: HarnessCommandDeps["run"];
}

/** `harness add`: show the door's terms, install it, report what landed. */
async function addHarness(parsed: AddArgs, io: HarnessIo): Promise<number> {
  const { env, out, err } = io;
  const door = KNOWN_DOORS.get(parsed.id);
  if (!door) {
    err(
      `hankweave harness: unknown harness '${parsed.id}'. Known harnesses: ${[...KNOWN_DOORS.keys()].join(", ")}`,
    );
    return 2;
  }
  const terms = DOOR_TERMS[door.id] ?? [];
  out(`The ${door.adapterPackage} adapter runs ${door.label} under its maker's terms:`);
  for (const link of terms) out(`  ${link}`);
  out("");
  try {
    const result = await installDoor(door, {
      version: parsed.version,
      env,
      run: io.run,
      logger: { log: out },
    });
    const verdict = testedVerdict(door, result);
    out(`Installed ${door.adapterPackage}@${result.version}`);
    out(`  where:   ${doorInstallRoot(door.id, env)}/${result.version}`);
    out(`  command: ${result.bin}`);
    out(
      `  agent:   ${result.agentVersion ? `${door.label} ${result.agentVersion}` : "version unknown"}`,
    );
    out(verdict);
    out("");
    for (const line of signInLines(door) ?? []) out(line);
    out(`Then check it, spending nothing: hankweave harness check ${door.id}`);
    return 0;
  } catch (error) {
    err(`hankweave harness add: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Step names of the check, as `harness check` prints them. */
const STEP_LABELS: Record<string, string> = {
  adapter_command: "adapter",
  initialize: "protocol",
  agent_version: "agent",
  session: "session",
  model: "model",
  auth: "signed in",
  credentials: "credentials",
};
const STEP_LABEL_WIDTH = Math.max(...Object.values(STEP_LABELS).map((label) => label.length));

/**
 * `harness check`: run the startup check (start the adapter, open a session
 * on a model, ask whether it is signed in) without a hank, spending nothing.
 */
async function checkHarness(parsed: CheckArgs, io: HarnessIo): Promise<number> {
  const target = checkTarget(parsed);
  if (typeof target === "string") {
    io.err(`hankweave harness check: ${target}`);
    return 2;
  }
  const { door, provider, modelId } = target;
  io.out(`Checking ${door.label} with ${provider}/${modelId} (nothing is spent)`);
  const result = await new AcpModelCheck(door).check(provider, modelId, io.env, {
    network: true,
    timeoutMs: 60_000,
    knownToCatalog: () => true,
  });
  for (const line of checkLines(door, result, io.env)) io.out(line);
  return result.ok ? 0 : 1;
}

/** The door and model `harness check` asks about, or why it can't. */
function checkTarget(
  parsed: CheckArgs,
): { door: AcpDoor; provider: string; modelId: string } | string {
  const door = doorFor(parsed.id);
  if (!door) {
    return `unknown harness '${parsed.id}'. Harnesses: ${allDoors()
      .map((d) => d.id)
      .join(", ")}`;
  }
  const spelling = parsed.model ?? door.checkModel;
  if (!spelling) {
    return `'${door.id}' needs --model <provider>/<model>, one of its providers: ${door.providers.join(", ")}`;
  }
  const slash = spelling.indexOf("/");
  if (slash <= 0 || slash === spelling.length - 1)
    return `'${spelling}' isn't '<provider>/<model>'`;
  const provider = spelling.slice(0, slash);
  if (!door.providers.includes(provider)) {
    return `${door.label} runs ${door.providers.join(", ")} models, not '${provider}'`;
  }
  return { door, provider, modelId: spelling.slice(slash + 1) };
}

/**
 * The check's report: each step; once the agent answered about sign-in,
 * which credential variables are set (names only); and the verdict, with
 * every way to sign in when it isn't signed in.
 */
function checkLines(door: AcpDoor, result: HarnessCheckResult, env: NodeJS.ProcessEnv): string[] {
  const lines = (result.steps ?? []).map((step) => stepLine(door, step));
  if (!result.ok && result.kind !== "no-credentials") return lines;
  lines.push(...credentialsLine(door, env));
  if (result.ok) return [...lines, `${door.label} is ready.`];
  return [...lines, "", ...(signInLines(door) ?? [])];
}

/** One step, its sign-in sentence left out: the report prints that once, as lines. */
function stepLine(door: AcpDoor, step: HarnessCheckStep): string {
  const sentence = signInSentence(door);
  const message = sentence ? step.message.replace(` ${sentence}`, "") : step.message;
  const label = (STEP_LABELS[step.name] ?? step.name).padEnd(STEP_LABEL_WIDTH);
  return `  ${step.passed ? "✓" : "✗"} ${label}  ${message}`;
}

/** The door's credential variables that are set, by name; nothing for a door with none. */
function credentialsLine(door: AcpDoor, env: NodeJS.ProcessEnv): string[] {
  const names = (door.signIn?.routes ?? []).flatMap((route) => route.env);
  if (names.length === 0) return [];
  const seen = names.filter((name) => env[name]?.trim());
  return [`  credentials set: ${seen.length > 0 ? seen.join(", ") : "none"}`];
}

/** The installed versions against the last-tested ones. */
function testedVerdict(door: AcpDoor, result: InstallResult): string {
  const tested = testedDoor(door.id);
  if (!tested) return "  no tested versions are recorded for this harness";
  const adapterOk = tested.adapter.version === result.version;
  const agentOk = result.agentVersion === undefined || tested.agent.version === result.agentVersion;
  return adapterOk && agentOk
    ? `  matches the last-tested versions (${tested.date})`
    : `  warning: differs from the last-tested adapter ${tested.adapter.version} / ${tested.agent.name} ${tested.agent.version} (${tested.date})`;
}

/** `harness list` output: one block per door. */
function listLines(doors: AcpDoor[], env: NodeJS.ProcessEnv): string[] {
  return doors.flatMap((door) => doorLines(door, doorStatus(door, env)));
}

function doorLines(door: AcpDoor, status: DoorStatus): string[] {
  return [
    `${door.id} (${door.label}${door.known ? "" : ", custom, untested"})`,
    ...(door.known ? installedLines(status) : []),
    status.resolved
      ? `  command:   ${status.resolved.command.join(" ")}  (from ${status.resolved.source})`
      : `  command:   none — run 'hankweave harness add ${door.id}'`,
    ...testedLines(status),
    "",
  ];
}

/** A known door's installed versions, marking the one that would run. */
function installedLines(status: DoorStatus): string[] {
  if (status.installed.length === 0) return ["  installed: none"];
  return [
    "  installed:",
    ...status.installed.map((version) => {
      const running =
        status.resolved?.source === "installed" && status.resolved.installedVersion === version;
      return `    ${running ? "*" : " "} ${version}${running ? "  (would run)" : ""}`;
    }),
  ];
}

/** The last-tested versions, and whether the command that would run matches them. */
function testedLines(status: DoorStatus): string[] {
  const lines: string[] = [];
  if (status.tested) {
    lines.push(
      `  tested:    adapter ${status.tested.adapter.version}, ${status.tested.agent.name} ${status.tested.agent.version} (${status.tested.date})`,
    );
  }
  if (status.differsFromTested) {
    lines.push(
      `  warning:   would run adapter ${status.resolved?.installedVersion}, not the tested ${status.tested?.adapter.version}`,
    );
  } else if (status.tested && status.resolved && status.resolved.source !== "installed") {
    lines.push(
      `  note:      the ${status.resolved.source} command's version is not checked against tested.json`,
    );
  }
  return lines;
}
