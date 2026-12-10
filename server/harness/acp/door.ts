/**
 * ACP doors: the external agents hankweave runs codons on over the Agent
 * Client Protocol (spec 73). A door is everything agent-specific about one
 * ACP agent; the ACP client (process-manager.ts) is the same for all of them.
 *
 * Known doors are checked in here (`claude-code` first). An operator can also
 * declare a custom door in hankweave.json (`harnesses.<id>`), an ACP-speaking
 * command hankweave runs as an untested harness. A hank never names a command:
 * a door's command comes from the operator's environment, hankweave.json, an
 * install made with `hankweave harness add`, or PATH (resolve.ts).
 *
 * Nothing of the agents ships here: the user installs the adapter, and its
 * authentication (API keys, the agent's own login, cloud credentials) stays
 * with the agent. hankweave never reads, copies or stores it.
 */
import path from "node:path";
import { CLAUDE_CODE_HARNESS, HARNESS_ID_PATTERN } from "../../provider-ids.js";

/** What session/new (and session/resume) carry beyond cwd, mcpServers and systemPrompt. */
export interface DoorSessionParams {
  /** `configOptions` entries, in order (the model first: it decides the rest). */
  configOptions: Array<{ configId: string; value: string }>;
  /** The agent's own extension block, or undefined. */
  _meta?: Record<string, unknown>;
}

export interface AcpDoor {
  /** The harness id a codon names: `claude-code`, or a custom id. */
  readonly id: string;
  /** For messages: "Claude Code". */
  readonly label: string;
  /** A known door hankweave certifies (harnesses/tested.json), or an operator's custom one. */
  readonly known: boolean;
  /** Providers whose `<provider>/<model>` spellings this door runs. */
  readonly providers: readonly string[];
  /** The `agentInfo.name` initialize must report; undefined accepts any agent (custom doors). */
  readonly agentName?: string;
  /** The npm package `hankweave harness add` installs; undefined: not installable. */
  readonly adapterPackage?: string;
  /** The adapter's executable name, in an install's `node_modules/.bin` and on PATH. */
  readonly binName?: string;
  /** The environment variable that names the adapter command, overriding every other source. */
  readonly commandEnv?: string;
  /** Session capabilities initialize must advertise (`sessionCapabilities.<name>`). */
  readonly requiredSessionCapabilities: readonly string[];
  /**
   * Claude's extension: the adapter sends every raw Agent SDK message as a
   * `_claude/sdkMessage` notification, in the stream-json shape the codon log
   * came from. When true the client records those (with per-message usage)
   * instead of translating ACP session updates.
   */
  readonly rawMessages: boolean;
  /**
   * Environment the door adds for a codon's agent process. `home` is the
   * door's directory inside the execution (`.hankweave/harnesses/<id>`), so
   * the agent's sessions and temp files stay inside the execution.
   */
  env(args: { home: string; providerId: string; autoCompact: boolean }): Record<string, string>;
  /** session/new and session/resume parameters for a model. */
  sessionParams(args: { providerId: string; modelId: string }): DoorSessionParams;
  /** The value the agent's `model` config option takes for a hankweave model. */
  modelValue(providerId: string, modelId: string): string;
  /**
   * How to give the agent credentials, for `harness add`, `harness check` and
   * the startup check's refusals. Undefined for a custom door.
   */
  readonly signIn?: DoorSignIn;
  /**
   * The `<provider>/<model>` `harness check` asks for when given none: one
   * the agent always offers, by its full id. Not an alias: Claude Code takes
   * an alias even when its key is rejected, which hides a wrong key.
   * Undefined: `harness check` needs `--model`.
   */
  readonly checkModel?: string;
}

/** One way to sign an agent in. */
export interface SignInRoute {
  /** How a person names it: the variables to set. */
  label: string;
  /** What to put there, and how to get it. */
  what: string;
  /** The variables whose presence `harness check` reports (names only, never values). */
  env: readonly string[];
}

export interface DoorSignIn {
  routes: readonly SignInRoute[];
  /** What a person would otherwise get wrong. */
  note?: string;
}

/** A door's sign-in guidance as one sentence, for a refusal; undefined for a door with none. */
export function signInSentence(door: AcpDoor): string | undefined {
  if (!door.signIn) return undefined;
  const routes = door.signIn.routes.map((route) => `${route.label} (${route.what})`);
  const last = routes.pop();
  const list = routes.length > 0 ? `${routes.join(", ")}, or ${last}` : last;
  const note = door.signIn.note ? ` ${door.signIn.note}` : "";
  return `Give ${door.label} credentials in the environment hankweave runs in: ${list}.${note}`;
}

/** A door's sign-in guidance as aligned lines, for the terminal; undefined for a door with none. */
export function signInLines(door: AcpDoor): string[] | undefined {
  if (!door.signIn) return undefined;
  const width = Math.max(...door.signIn.routes.map((route) => route.label.length));
  return [
    `Give ${door.label} credentials in the environment hankweave runs in, one of:`,
    ...door.signIn.routes.map((route) => `  ${route.label.padEnd(width)}  ${route.what}`),
    ...(door.signIn.note ? [door.signIn.note] : []),
  ];
}

/** The directory of a door's agent state inside an execution. */
export function doorHome(executionPath: string, doorId: string): string {
  return path.join(executionPath, ".hankweave", "harnesses", doorId);
}

/**
 * Claude Code through `@agentclientprotocol/claude-agent-acp`. Every setting
 * here was found necessary by the ACP vetting
 * (intermediates/73-embeddable-hankweave/acp-vetting.md):
 * - CLAUDE_CONFIG_DIR inside the execution keeps ~/.claude out and the
 *   sessions in the execution (items 3, 8). It also hides an interactive
 *   `claude login`: the subscription route is `CLAUDE_CODE_OAUTH_TOKEN`
 *   (`claude setup-token`), which the agent reads from its environment.
 * - CLAUDE_CODE_TMPDIR keeps background output out of /tmp, and
 *   CLAUDE_CODE_DISABLE_BACKGROUND_TASKS keeps a turn from ending while a
 *   command it started runs on (item 3).
 * - DISABLE_AUTO_COMPACT turns compaction off on every Claude Code version;
 *   the settings route needs 2.1.328 or newer (item 7).
 * - The `mode` config option is the only permission switch the adapter
 *   honours; `_meta…options.permissionMode` is ignored (item 3).
 * - `settingSources: []` keeps user and project settings, hooks, MCP servers
 *   and CLAUDE.md out (item 3).
 * - `options.model` as well as the `model` option: a Bedrock model id is not
 *   among the offered values and takes effect only there (item 12).
 */
const claudeCode: AcpDoor = {
  id: CLAUDE_CODE_HARNESS,
  label: "Claude Code",
  known: true,
  providers: ["anthropic", "amazon-bedrock"],
  agentName: "@agentclientprotocol/claude-agent-acp",
  adapterPackage: "@agentclientprotocol/claude-agent-acp",
  binName: "claude-agent-acp",
  commandEnv: "HANKWEAVE_CLAUDE_ACP",
  requiredSessionCapabilities: ["resume", "systemPrompt"],
  rawMessages: true,
  signIn: {
    routes: [
      { label: "ANTHROPIC_API_KEY", what: "an Anthropic API key", env: ["ANTHROPIC_API_KEY"] },
      {
        label: "CLAUDE_CODE_OAUTH_TOKEN",
        what: "a Claude subscription: run `claude setup-token` and copy the token it prints",
        env: ["CLAUDE_CODE_OAUTH_TOKEN"],
      },
      {
        label: "AWS credentials + AWS_REGION",
        what: "Claude on Amazon Bedrock, for models spelled amazon-bedrock/…",
        env: ["AWS_REGION", "AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_BEARER_TOKEN_BEDROCK"],
      },
    ],
    note:
      "Your own `claude login` isn't used: hankweave runs Claude Code with a configuration " +
      "folder of its own, which also keeps your settings, hooks and MCP servers out.",
  },
  // Claude Code's current Haiku by its full id, among the offered models of the tested adapter.
  // A rejected key keeps the session on 'default' for a full id; it takes the alias 'haiku' anyway.
  checkModel: "anthropic/claude-haiku-4-5",
  env({ home, providerId, autoCompact }) {
    return {
      CLAUDE_CONFIG_DIR: path.join(home, "config"),
      CLAUDE_CODE_TMPDIR: path.join(home, "tmp"),
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      ...(autoCompact ? {} : { DISABLE_AUTO_COMPACT: "1" }),
      ...(providerId === "amazon-bedrock" ? { CLAUDE_CODE_USE_BEDROCK: "1" } : {}),
    };
  },
  sessionParams({ providerId, modelId }) {
    const model = this.modelValue(providerId, modelId);
    return {
      configOptions: [
        { configId: "model", value: model },
        { configId: "mode", value: "bypassPermissions" },
      ],
      _meta: {
        claudeCode: {
          emitRawSDKMessages: [
            { type: "system" },
            { type: "assistant" },
            { type: "user" },
            { type: "result" },
          ],
          options: { settingSources: [], model },
        },
      },
    };
  },
  modelValue(_providerId, modelId) {
    return modelId;
  },
};

/** Known doors, by harness id. */
export const KNOWN_DOORS: ReadonlyMap<string, AcpDoor> = new Map([[claudeCode.id, claudeCode]]);

/**
 * A custom ACP harness as hankweave.json declares it (`harnesses.<id>`).
 *
 * Reference contract for docs and agent skills (how to wire a custom ACP adapter):
 * - Where it lives: `hankweave.json` only (operator-controlled). A `hank.json` or
 *   `.hank` bundle can select the harness by id (`"harness": "<id>"`) and declare
 *   it in `requirements.harnesses`, but can never name a command.
 * - Transport: newline-delimited JSON-RPC 2.0 over stdio speaking ACP v1
 *   (`protocolVersion: 1`). Non-JSON stdout lines are ignored.
 * - Required capabilities today: `sessionCapabilities.resume` (agents that only
 *   advertise `loadSession` without `sessionCapabilities.resume` are currently
 *   rejected at `initialize`).
 * - Model & permission options: Hankweave sends `configOptions` entries for
 *   `model` (and `mode: fullAccessMode` when configured) on `session/new` and
 *   `session/resume`, and approves any `session/request_permission` request with
 *   the first `allow_always` / `allow_*` option. Agents that ignore `configOptions`
 *   (e.g., older ACP v1 agents using `models` / `session/set_model`) will not
 *   confirm model selection during `harness check`.
 * - Plain-door behavior vs. `claude-code`: plain custom doors do not stream raw
 *   Agent SDK messages, so (1) tool calls are recorded to the codon log when they
 *   complete rather than when they open, (2) token usage arrives only when a
 *   codon finishes (so a codon will not be stopped mid-run for exceeding dollar
 *   or token budgets, though loops, extensions, and subsequent codons still
 *   enforce reported cost at codon boundaries), and (3) ACP v1 has no standard
 *   switch to disable auto-compaction.
 * - Verification: run `hankweave harness check <id> --model <provider>/<model>`
 *   (spends $0) to verify startup, ACP version, capabilities, model echo, and
 *   auth status before running a hank.
 */
export interface CustomDoorConfig {
  /** The command and its arguments. */
  command: string[];
  /** Providers whose spellings it runs. */
  providers: string[];
  /** The permission mode config option that approves every tool, if the agent has one. */
  fullAccessMode?: string;
}

/**
 * A custom door: plain ACP, no agent extension. Its session updates are
 * translated into the codon log; its command is the one hankweave.json gives.
 */
function customDoor(id: string, config: CustomDoorConfig): AcpDoor {
  return {
    id,
    label: id,
    known: false,
    providers: config.providers,
    requiredSessionCapabilities: ["resume"],
    rawMessages: false,
    env: () => ({}),
    sessionParams({ providerId, modelId }) {
      const configOptions = [{ configId: "model", value: this.modelValue(providerId, modelId) }];
      if (config.fullAccessMode)
        configOptions.push({ configId: "mode", value: config.fullAccessMode });
      return { configOptions };
    },
    modelValue: (_providerId, modelId) => modelId,
  };
}

/**
 * The ACP configuration of this run, set once at startup from hankweave.json
 * (server/index.ts) before any model check or codon: its custom doors.
 */
interface AcpConfiguration {
  custom: ReadonlyMap<string, { door: AcpDoor; command: string[] }>;
}

let configuration: AcpConfiguration = { custom: new Map() };

export function configureAcpHarnesses(options: {
  custom?: Record<string, CustomDoorConfig>;
}): void {
  const custom = new Map<string, { door: AcpDoor; command: string[] }>();
  for (const [id, config] of Object.entries(options.custom ?? {})) {
    if (!HARNESS_ID_PATTERN.test(id))
      throw new Error(`Invalid harness id '${id}' in hankweave.json harnesses`);
    if (KNOWN_DOORS.has(id) || id === "pi" || id === "omp") {
      throw new Error(
        `hankweave.json harnesses.${id}: '${id}' is a built-in harness and can't be redefined`,
      );
    }
    custom.set(id, { door: customDoor(id, config), command: config.command });
  }
  configuration = { custom };
}

/** The door a harness id names: a known one, or a custom one hankweave.json declared. */
export function doorFor(id: string): AcpDoor | undefined {
  return KNOWN_DOORS.get(id) ?? configuration.custom.get(id)?.door;
}

/** Every door this run can name: the known ones, then hankweave.json's. */
export function allDoors(): AcpDoor[] {
  return [
    ...KNOWN_DOORS.values(),
    ...[...configuration.custom.values()].map((entry) => entry.door),
  ];
}

/** hankweave.json's command for a custom door. */
export function customDoorCommand(id: string): string[] | undefined {
  return configuration.custom.get(id)?.command;
}
