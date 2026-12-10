/**
 * The inventory of everything `bun scripts/test-suite.ts` knows how to run.
 *
 * Why a manifest instead of globbing test files:
 *
 * - **Nothing drops off silently.** `resolveSuites()` cross-checks the manifest
 *   against what is actually on disk and throws if a test file exists that no
 *   suite claims. Adding `tests/e2e/whatever.test.ts` without classifying it is
 *   a hard error, not a test that quietly never runs. That is precisely how the
 *   e2e tier rotted: `bun run test` named two e2e files explicitly and the other
 *   twenty were invisible.
 * - **Cost and time are declared up front.** `--list` can price a run before
 *   spending anything, and CI can pick a tier that fits its budget.
 * - **Isolation is per-file where it has to be.** Every e2e file spawns real
 *   servers and binds real ports; one wedged suite must not take the rest down.
 *   Unit and integration have no such constraint, so they run as single batches.
 */

import fs from "node:fs";
import path from "node:path";
import type { TestedDoor } from "../server/harness/acp/tested.js";

const ROOT = path.resolve(import.meta.dir, "..");

/**
 * The env var the runner sets for a suite that `certifies` a door: the path
 * where the suite writes the DoorReport of the adapter it installed.
 */
export const DOOR_REPORT_ENV = "HANKWEAVE_TEST_DOOR_REPORT";

/** What a certifying suite installed: the versions its tested.json entry records. */
export type DoorReport = Pick<TestedDoor, "adapter" | "agentSdk" | "agent" | "acpProtocol"> & {
  /** The door's harness id. */
  door: string;
};

/**
 * Cost/isolation classes, cheapest first. Tiers are the unit CI selects on.
 *
 * - `unit`         pure logic, mocks only, no network
 * - `integration`  component wiring against mock LLM providers, no network
 * - `e2e-offline`  full runtime end to end, but driven by replay logs or mocked
 *                  registries — real servers, zero API spend
 * - `e2e-live`     full runtime against real provider APIs
 *                  (pi/openai-codex/gpt-5.6-luna unless noted)
 * - `e2e-heavy`    infrastructure-dependent or frontier-model: npm registry,
 *                  compiled binaries, frontier models. Minutes and cents.
 *
 * There is no "marathon" tier any more: the context-exhaustion suite that
 * justified it now reaches the real boundary in seconds (promptFile
 * injection) and lives in `e2e-live`. `--max-cost` stays a genuine safety
 * brake — the runner treats a limit firing as a failed run, because a suite
 * silently not running is what this whole exercise is about eliminating.
 */
export const ALL_TIERS = ["unit", "integration", "e2e-offline", "e2e-live", "e2e-heavy"] as const;

export type Tier = (typeof ALL_TIERS)[number];

export function isTier(value: string): value is Tier {
  return (ALL_TIERS as readonly string[]).includes(value);
}

/** Tiers that cost nothing and need no credentials — the default `bun run test`. */
export const DEFAULT_TIERS: Tier[] = ["unit", "integration", "e2e-offline"];

export interface SuiteSpec {
  /** Stable id; names the log, junit and report row. Keep it filename-ish. */
  id: string;
  tier: Tier;
  /** Paths passed straight to `bun test`. */
  files: string[];
  /** One line on what breaks if this suite goes red. */
  description: string;
  /**
   * What a red run of this suite MEANS: the contract that broke and where to
   * start looking. Written for triage — human or agent — and emitted into
   * results.jsonl and triage.md by the runner when the suite fails.
   */
  failureMeans: string;
  /**
   * Repo paths this suite most directly exercises — triage starting points,
   * not an exhaustive dependency list.
   */
  suspects?: string[];
  /**
   * Env vars that must be non-empty, or the suite is skipped (not failed).
   *
   * Also a *grant*: the runner strips every `PROVIDER_KEY_ENV_VARS` entry that
   * is not listed here (or in `optionalEnv`) from the suite's environment, so
   * an undeclared provider dependency fails instead of silently spending.
   */
  needsEnv?: string[];
  /**
   * Provider keys passed through when present, without gating the suite on
   * them. For suites where a subset of tests self-skip on a missing key
   * (e.g. provider health pings) — everything else still runs keyless.
   */
  optionalEnv?: string[];
  /**
   * Allow access to the shared pi credential store (PI_CODING_AGENT_DIR or
   * ~/.pi/agent). Independent of provider env keys and suite skip gates.
   * Grants the whole store, which may contain Codex, Anthropic, both, or
   * neither. Omit for keyless suites; they get an empty directory instead.
   */
  usesPiAuthStore?: boolean;
  /** Extra env for the subprocess. */
  env?: Record<string, string>;
  /** `bun test --timeout`, per individual test. */
  perTestTimeoutMs: number;
  /** Wall-clock ceiling for the whole suite before it is SIGKILLed. */
  suiteTimeoutSeconds: number;
  /** Measured wall time, for `--list` planning and `--max-time` budgeting. */
  estSeconds: number;
  /**
   * Estimated billable API spend, used for planning, reservations, and retries.
   * Offline suites are 0, as are suites whose only provider is openai-codex
   * (its usage is not API-billed). Mixed suites budget only billed
   * providers/sentinels; their estimates remain conservative upper bounds
   * until remeasured.
   */
  estCostUsd: number;
  /**
   * The ACP door (harness id) this suite certifies. After a run in which
   * every suite certifying a door passed with no skipped test, the runner
   * rewrites that door's entry in harnesses/tested.json from what the suites
   * installed (scripts/test-suite.ts, certifyDoors), so the new last-tested
   * versions are committed with the run that verified them. A certifying
   * suite writes its install's versions to $HANKWEAVE_TEST_DOOR_REPORT
   * (tests/utils/claude-code-door.ts).
   */
  certifies?: string;
}

/**
 * Every env var that can buy an LLM call, from `PROVIDER_DEFINITIONS`
 * (server/sentinels/provider-config.ts) and `PROVIDER_CREDENTIALS`
 * (server/harness/pi/auth.ts), plus the removed `GOOGLE_API_KEY` alias which is
 * still set in plenty of shells.
 *
 * The runner deletes every one of these from a suite's environment unless the
 * suite names it in `needsEnv`. That turns `needsEnv` from a comment into a
 * control: a suite that quietly reaches for a provider fails where it lies
 * instead of billing a tier advertised as free. Two mis-tiered suites hid here
 * for months — `replay-e2e` ran live models inside `e2e-offline` and deleted
 * its execution directory afterwards, so even the cost meter saw $0.
 */
export const PROVIDER_KEY_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  // Anthropic OAuth tokens: pi accepts a subscription token through either
  // variable (and through ANTHROPIC_API_KEY itself) — they buy calls too.
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_AUTH_TOKEN",
  // Claude Code's subscription token (`claude setup-token`), read by the
  // claude-code door's agent from its environment.
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "ZAI_API_KEY",
  // Amazon Bedrock (pi's amazon-bedrock provider). AWS_REGION is not listed:
  // it selects a region but cannot buy a call on its own. BEDROCK_API_KEY is not read by
  // product code, but the bedrock-auth suite maps it to
  // AWS_BEARER_TOKEN_BEDROCK — scrub it like the real thing.
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_PROFILE",
  "BEDROCK_API_KEY",
  // Marker that an openai-codex OAuth credential is provisioned in pi's store
  // (~/.pi/agent/auth.json, written by `pi login`). pi/openai-codex/* models
  // authenticate from that store, never from this variable — suites gate on
  // the marker so they skip cleanly when no credential exists. Stripped from
  // suites that do not declare it, like any key. Access to the shared store
  // is granted separately through usesPiAuthStore.
  "CODEX_AUTH_JSON",
] as const;

const ANTHROPIC = ["ANTHROPIC_API_KEY"];
/** openai-codex credential marker (see the CODEX_AUTH_JSON comment above). */
const CODEX = ["CODEX_AUTH_JSON"];
/** Anthropic-keyed sentinel/AI-SDK calls plus pi/openai-codex codon runs. */
const ANTHROPIC_CODEX = ["ANTHROPIC_API_KEY", "CODEX_AUTH_JSON"];
/**
 * The init template's codon mix (haiku + gemini + pi + gpt) runs on the
 * Anthropic key and the Gemini key; its gpt codon authenticates from pi's
 * store, so the gate for it is the marker only.
 */
const ANTHROPIC_GEMINI_CODEX = ["ANTHROPIC_API_KEY", "GEMINI_API_KEY", "CODEX_AUTH_JSON"];

export const SUITES: SuiteSpec[] = [
  // ── unit ────────────────────────────────────────────────────────────
  {
    id: "unit",
    tier: "unit",
    // tests/utils is included because env-test-helpers.test.ts lived there
    // unrun for months — `bun run test` only ever named unit/integration/e2e.
    files: ["tests/unit", "tests/utils"],
    description: "All pure-logic unit tests (mocks only, no network).",
    failureMeans:
      "A pure-logic contract broke — no servers or network involved. The failing test names " +
      "the module (config/schema validation, budget math, state reducers, parsers, error " +
      "classification, checkpoint-git). Suspect the last change to that server/ module, not " +
      "the environment; these are deterministic.",
    perTestTimeoutMs: 15_000,
    // Windows CI took 550s for a completed run; allow headroom for runner variance.
    suiteTimeoutSeconds: process.platform === "win32" ? 900 : 600,
    estSeconds: 80,
    estCostUsd: 0,
  },

  // ── integration ─────────────────────────────────────────────────────
  {
    id: "integration",
    tier: "integration",
    files: ["tests/integration"],
    description: "Component wiring against mock LLM providers. Keyless by construction.",
    failureMeans:
      "Harness wiring broke offline. The local-mock suites (pi-local-mock, " +
      "pi-compaction-mock) pin the embedded pi runtime's REAL live " +
      "path against a local provider: a red usually means a manager/translation regression, or " +
      "a pi dependency bump changed wire behavior — check whether the failing assertion is " +
      "about what the mock RECEIVED (our side) or what pi SURFACED (their side). Sentinel " +
      "files here exercise sentinel-manager event routing against mock LLMs.",
    suspects: [
      "server/harness/pi/sdk-manager.ts",
      "server/harness/pi/translation.ts",
      "server/sentinels",
    ],
    perTestTimeoutMs: 60_000,
    suiteTimeoutSeconds: 900,
    estSeconds: 100,
    estCostUsd: 0,
  },

  // ── e2e-offline ─────────────────────────────────────────────────────
  {
    id: "e2e-runtime-lock-agents",
    tier: "e2e-offline",
    files: ["tests/e2e/runtime-lock-agents-e2e.test.ts"],
    description: "Lease takeover stops Pi Bash commands; offline writers.",
    failureMeans:
      "A compromised runtime kept its agent's tool subprocess alive or released the successor's " +
      "lock. Check the Pi lease-loss abort hook and the command-scoped lease-loss exit path.",
    suspects: ["server/runtime-lock.ts", "server/harness/pi/sdk-manager.ts"],
    perTestTimeoutMs: 90_000,
    suiteTimeoutSeconds: 120,
    estSeconds: 20,
    estCostUsd: 0,
  },
  {
    id: "e2e-budget",
    tier: "e2e-offline",
    files: ["tests/e2e/budget.test.ts"],
    description:
      "Budget allocation, exceeded policies and loop budgets — all via replay fixtures, no spend. " +
      "The one carry-over-on-resume test that needs real spending lives in e2e-budget-resume.",
    failureMeans:
      "Budget ENFORCEMENT through the real runtime broke (the math itself is unit-tested): " +
      "Budget exceeded → SIGTERM → onExceeded status wiring, allocation modes, or loop budget " +
      "shares. Replay-driven, so a red is a runtime change, not a provider.",
    suspects: ["server/budget.ts", "server/hankweave-runtime.ts", "server/execution-planner.ts"],
    // Fixtures strip their timestamps, so replay runs at the per-line floor;
    // collapsing it to 0 cut the suite 302s → 253s with 16/16 still green. The
    // remaining minutes are genuine work (16 server boots, checkpointing).
    env: { HANKWEAVE_REPLAY_SPEED_MS: "0" },
    perTestTimeoutMs: 180_000,
    suiteTimeoutSeconds: 900,
    estSeconds: 120,
    estCostUsd: 0,
  },
  {
    id: "e2e-replay",
    // Live, not offline: both describe blocks *record* a run with real models
    // in beforeAll (the init template's haiku/gemini/pi/gpt mix; the happy-path
    // default config is all gpt-5.6-luna), then replay it. That round trip is
    // the point — it proves current recordings replay — but it spends, and it
    // sat in e2e-offline declaring $0 while deleting the execution dirs that
    // would have shown the spend. The free tier's replay coverage comes from
    // the checked-in and built fixtures in the four suites below.
    tier: "e2e-live",
    files: ["tests/e2e/replay-e2e.test.ts"],
    description: "Records a live run, then proves replay reproduces it without a provider.",
    failureMeans:
      "The record-then-replay round trip broke. A failure while RECORDING is a live runtime " +
      "issue; a failure on the REPLAY half means fresh recordings no longer replay — usually a " +
      "log-format or session-schema change that the checked-in fixtures (older recordings) " +
      "don't catch. Check which half failed first.",
    suspects: [
      "server/replay.ts",
      "server/harness/replay-process-manager.ts",
      "server/harness/codon-log-parser.ts",
    ],
    needsEnv: ANTHROPIC_GEMINI_CODEX,
    usesPiAuthStore: true,
    // Recorded logs carry the original run's inter-message gaps, which replay
    // faithfully re-waits; the cap collapses them. This suite keeps timestamped
    // pacing exercised — it asserts replay duration tracks the recording.
    env: { HANKWEAVE_REPLAY_MAX_DELAY_MS: "25" },
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 900,
    estSeconds: 160,
    estCostUsd: 0.04,
  },
  {
    id: "e2e-budget-resume",
    tier: "e2e-live",
    files: ["tests/e2e/budget-resume-e2e.test.ts"],
    description:
      "Budget spending carries over into a continuation run. Needs real spend by construction.",
    failureMeans:
      "Budget carry-over on resume broke: spending from the first run no longer counts against " +
      "the continuation run's limits, or the carried total is wrong. Asserts real cost " +
      "magnitude by construction.",
    suspects: ["server/budget.ts", "server/execution-thread.ts", "server/execution-setup.ts"],
    needsEnv: CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 600_000,
    suiteTimeoutSeconds: 1200,
    estSeconds: 30,
    estCostUsd: 0,
  },
  {
    id: "e2e-replay-plan-gen",
    tier: "e2e-offline",
    files: ["tests/e2e/replay-plan-gen-e2e.test.ts"],
    description: "Replay of the production plan-gen hank fixture (timestamps stripped at setup).",
    failureMeans:
      "The 17-codon production fixture no longer replays to the same terminal state — a state " +
      "machine, planner, or checkpointing behavior change surfaced at production scale. Diff " +
      "the failing codon's transitions in the log against the fixture's recorded flow.",
    suspects: [
      "server/hankweave-runtime.ts",
      "server/state-manager.ts",
      "server/workspace/git-storage.ts",
    ],
    env: { HANKWEAVE_REPLAY_SPEED_MS: "0" },
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 900,
    estSeconds: 20,
    estCostUsd: 0,
  },
  {
    id: "e2e-replay-output-token-exceeded",
    tier: "e2e-offline",
    files: ["tests/e2e/replay-output-token-exceeded-e2e.test.ts"],
    description: "Output-token budget termination, driven from a replay log.",
    failureMeans:
      "The completion-drain canary fired. This suite has caught two real runtime regressions " +
      "(the codon-completion drain and a running→completed transition skip) — treat a red as a " +
      "runtime signal, not test noise, and look at codon completion/exit handling first.",
    suspects: [
      "server/hankweave-runtime.ts",
      "server/budget.ts",
      "server/harness/replay-process-manager.ts",
    ],
    env: { HANKWEAVE_REPLAY_SPEED_MS: "0" },
    perTestTimeoutMs: 180_000,
    suiteTimeoutSeconds: 600,
    estSeconds: 6,
    estCostUsd: 0,
  },
  {
    id: "e2e-noop-resume",
    tier: "e2e-offline",
    files: ["tests/e2e/noop-resume-e2e.test.ts"],
    description:
      "Rerunning an already-completed execution prints the 'nothing to do' notice once and " +
      "exits 0 (issue #231). Real headless CLI runs against the local mock provider — keyless.",
    failureMeans:
      "The no-op rerun console contract broke: a resumed, fully-completed execution stopped " +
      "announcing itself on stdout (or prints it more than once / on fresh runs too), or the " +
      "rerun stopped exiting 0. Look at the isStartupNoop branch in announceAllCodonsCompleted " +
      "(server/hankweave-runtime.ts) and the resume continuation-run wiring.",
    suspects: ["server/hankweave-runtime.ts", "server/execution-setup.ts"],
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 900,
    estSeconds: 30,
    estCostUsd: 0,
  },
  {
    id: "e2e-harness-resume-refusal",
    tier: "e2e-offline",
    files: ["tests/e2e/harness-resume-refusal-e2e.test.ts"],
    description:
      "An execution started on the default harness (pi), interrupted mid-codon, refuses to " +
      "resume with --harness on another (a custom ACP harness over tests/utils/mock-acp-agent.ts), " +
      "and still resumes on the harness it started on (spec 73). Real CLI against the local " +
      "mock provider — keyless.",
    failureMeans:
      "A resumed execution no longer keeps its harnesses: the plan stopped pinning each codon's " +
      "harness (pinCodonHarnesses in server/index.ts), the startup check stopped refusing a " +
      "change (assertHarnessesUnchanged in server/hankweave-runtime.ts), or the refusal's message " +
      "or exit code changed. Left unrefused, such a resume splits the plan across harnesses and " +
      "fails at the first continuation that crosses.",
    suspects: [
      "server/execution-planner.ts",
      "server/hankweave-runtime.ts",
      "server/index.ts",
      "server/harness/dispatch.ts",
    ],
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 900,
    estSeconds: 15,
    estCostUsd: 0,
  },
  {
    id: "e2e-codon-runtimes",
    tier: "e2e-offline",
    files: ["tests/e2e/codon-runtimes-e2e.test.ts"],
    description:
      "The same two-codon hank through the real headless CLI on pi and on omp " +
      "(HANKWEAVE_OMP): a scripted local mock drives each runtime's own write/read/edit tools. " +
      "Keyless. The omp half and the comparison need HANKWEAVE_TEST_OMP (CI's setup-omp sets " +
      "it); without it they report as skipped and the pi half still runs.",
    failureMeans:
      "pi and omp stopped behaving alike for a hank author. Read the failing test's name: " +
      "validation refusing the model (OmpModelCheck reading a different env than codons), the " +
      "edit not landing or not journaled as file.updated (omp's hashline edit → file_paths, " +
      "or the tracker's created/modified call for a runtime that reports a tool after running " +
      "it), a continue-previous codon not resuming its session, or the codon log's tool names " +
      "or usage diverging. A red on omp only after an omp bump: compare the mock's request " +
      "tools (schema of edit/read/write) with the new release.",
    suspects: [
      "server/harness/omp/rpc-manager.ts",
      "server/harness/omp/model-check.ts",
      "server/codon-file-tracker.ts",
      "server/harness/pi/sdk-manager.ts",
    ],
    perTestTimeoutMs: 240_000,
    suiteTimeoutSeconds: 600,
    estSeconds: 20,
    estCostUsd: 0,
  },
  {
    id: "e2e-error-classification",
    tier: "e2e-offline",
    files: ["tests/e2e/error-classification-replay-e2e.test.ts"],
    description:
      "API-error classification → failure-policy routing (retry/ignore/abort) through replay.",
    failureMeans:
      "An API error classifies differently (retriable flipped, or a new wording fell into the " +
      "wrong bucket) or resolveFailurePolicy routes the classified reason to the wrong action " +
      "(retry/ignore/abort). Start at classifyApiErrorText and the failing error's exact text.",
    suspects: [
      "server/harness/failure-classification.ts",
      "server/error-classification.ts",
      "server/hankweave-runtime.ts",
    ],
    env: { HANKWEAVE_REPLAY_SPEED_MS: "0" },
    perTestTimeoutMs: 180_000,
    suiteTimeoutSeconds: 600,
    estSeconds: 15,
    estCostUsd: 0,
  },
  {
    id: "e2e-llm-provider-fallback",
    tier: "e2e-offline",
    files: ["tests/e2e/llm-provider-fallback.e2e.test.ts"],
    description: "Provider fallback and degradation against a mocked registry.",
    failureMeans:
      "Provider fallback/degradation order broke against a mocked registry — sentinel provider " +
      "health, model lookup or fallback selection logic, deterministic and offline.",
    suspects: ["server/sentinels/provider-health.ts", "server/llm"],
    perTestTimeoutMs: 30_000,
    suiteTimeoutSeconds: 300,
    estSeconds: 1,
    estCostUsd: 0,
  },
  // ── e2e-live ────────────────────────────────────────────────────────
  {
    id: "e2e-events-journal-integrity",
    tier: "e2e-live",
    files: ["tests/e2e/events-journal-integrity-e2e.test.ts"],
    description:
      "Live Haiku codons: file.updated journal integrity — tool-path matching follows resolution " +
      "semantics, Read fabricates nothing, watched patterns stay scoped to their codon.",
    failureMeans:
      "A file.updated event landed in (or vanished from) the journal wrongly: the tool-call " +
      "matcher diverged from checkpoint resolution (basename magic or an ignored gitignore " +
      "verdict), a Read was journaled as a mutation, or per-codon watched-file state leaked " +
      "across the completion/start overlap into a codon with no checkpointedFiles.",
    suspects: [
      "server/codon-file-tracker.ts",
      "server/workspace",
      "server/codon-runner.ts",
      "server/hankweave-runtime.ts",
    ],
    needsEnv: ANTHROPIC,
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 1_200,
    estSeconds: 120,
    estCostUsd: 0.06,
  },
  {
    id: "e2e-output-copy-exit",
    tier: "e2e-live",
    files: ["tests/e2e/output-copy-exit-code-e2e.test.ts"],
    description:
      "Headless process exit codes when outputFiles beforeCopy fails vs passes — real CLI, " +
      "live gpt-5.6-luna codon.",
    failureMeans:
      "An output-stage failure no longer fails the headless run: a beforeCopy/copy error " +
      "stopped exiting 1 (the run silently reads as green), or a passing run stopped exiting 0. " +
      "Look at the outputFiles catch in handleCodonComplete and computeExitCode's run-status " +
      "fallback in shutdown().",
    suspects: ["server/hankweave-runtime.ts"],
    needsEnv: CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 900,
    estSeconds: 60,
    estCostUsd: 0,
  },
  {
    id: "e2e-server",
    tier: "e2e-live",
    files: ["tests/e2e/hankweave-server.test.ts"],
    description: "Server lifecycle: start, run codons, history sync, rollback, stop.",
    failureMeans:
      "Live server lifecycle broke: startup, websocket command handling, history sync, KILL " +
      "recovery, or stop. First distinguish assertion failures (regression) from provider-call " +
      "timeouts (outage) — this suite runs real models and reddens on both.",
    suspects: ["server/index.ts", "server/hankweave-runtime.ts", "server/workspace/git-storage.ts"],
    // The default test config's codons all run pi/openai-codex/gpt-5.6-luna
    // (credential from pi's store), and several tests run them to completion;
    // its anthropic-modeled sentinels also need the Anthropic key.
    needsEnv: ANTHROPIC_CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 1200,
    estSeconds: 220,
    estCostUsd: 0.2,
  },
  {
    id: "e2e-happy-path",
    tier: "e2e-live",
    files: ["tests/e2e/happy-path-e2e.test.ts"],
    description:
      "The broad sweep: checkpoints, events, file tracking, cost, cleanup (43 test groups).",
    failureMeans:
      "The broad live contract sweep failed — check WHICH group: checkpoints/events/files/cost " +
      "groups are runtime contracts (real regressions); model-output groups are quarantined " +
      "behind isNonAnthropicModel hatches, so 'model produced X' flakes should already be " +
      "impossible. The most model-quality-coupled suite in the tier.",
    suspects: ["server/hankweave-runtime.ts", "server/workspace/git-storage.ts"],
    needsEnv: ANTHROPIC_CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 600_000,
    suiteTimeoutSeconds: 2400,
    estSeconds: 60,
    estCostUsd: 0.05,
  },
  {
    id: "e2e-rollback",
    tier: "e2e-live",
    files: ["tests/e2e/rollback-comprehensive-e2e.test.ts"],
    description: "Rollback across checkpoints, runs and rig cleanup.",
    failureMeans:
      "Rollback broke: checkpoint selection, shadow-git restore, run truncation, or rig " +
      "archive/cleanup on rollback. The shadow repo in .hankweavecheckpoints is the mechanism " +
      "under test.",
    suspects: [
      "server/workspace/git-storage.ts",
      "server/hankweave-runtime.ts",
      "server/cleanup-command.ts",
    ],
    needsEnv: ANTHROPIC_CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 600_000,
    suiteTimeoutSeconds: 2400,
    estSeconds: 85,
    // Measured $0.286 on the last full paid run — the old 0.08 was fiction.
    estCostUsd: 0.3,
  },
  {
    id: "e2e-loop",
    tier: "e2e-live",
    files: ["tests/e2e/loop-test-e2e.test.ts"],
    description: "Loop expansion, rig failures, iteration events, archive/restore on rollback.",
    failureMeans:
      "Loop machinery broke live: iteration expansion, rig-failure policy inside loops, " +
      "iteration events, or archive/restore interaction with rollback. The critical live " +
      "path (~6 min). Expansion/planning reds → execution-planner/state-manager; rig reds → " +
      "runtime rig setup.",
    suspects: [
      "server/execution-planner.ts",
      "server/state-manager.ts",
      "server/hankweave-runtime.ts",
    ],
    needsEnv: ANTHROPIC_CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 600_000,
    suiteTimeoutSeconds: 2400,
    estSeconds: 450,
    estCostUsd: 0.5,
  },
  {
    id: "e2e-codon-extension",
    tier: "e2e-live",
    files: ["tests/e2e/codon-extension-e2e.test.ts"],
    description: "exhaustWithPrompt extension loop and maxExtensions ceiling.",
    failureMeans:
      "exhaustWithPrompt extension broke: extension re-prompting, the maxExtensions ceiling, or " +
      "stopping at context exhaustion. shouldExtendCodon (codon-runner) and pi session resume " +
      "are the moving parts.",
    suspects: ["server/codon-runner.ts", "server/harness/pi/sdk-manager.ts"],
    needsEnv: ANTHROPIC_CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 600_000,
    suiteTimeoutSeconds: 1800,
    estSeconds: 115,
    estCostUsd: 0.12,
  },
  {
    id: "e2e-sentinel-integration",
    tier: "e2e-live",
    files: ["tests/e2e/sentinel-integration-e2e.test.ts"],
    description: "Sentinel load/trigger/output/unload lifecycle against a live codon.",
    failureMeans:
      "Sentinel lifecycle against a live codon broke: load/unload ordering, trigger firing, or " +
      "output writing. Event routing between the runtime and sentinel-manager is the usual " +
      "culprit; sentinel LLM calls themselves are real and can also fail on provider outage.",
    suspects: ["server/sentinels", "server/hankweave-runtime.ts"],
    needsEnv: ANTHROPIC_CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 600_000,
    suiteTimeoutSeconds: 1800,
    estSeconds: 30,
    estCostUsd: 0.13,
  },
  {
    id: "e2e-sentinel-structured-output",
    tier: "e2e-live",
    files: ["tests/e2e/sentinel-structured-output-e2e.test.ts"],
    description: "Sentinel structured output (object/array/enum) with real model calls.",
    failureMeans:
      "Sentinel structured output broke: generateObject wiring, schema handling for " +
      "object/array/enum shapes, or a provider changed structured-output behavior. The " +
      "OpenAI-keyed tests self-skip without the key.",
    suspects: ["server/sentinels", "server/llm"],
    needsEnv: ANTHROPIC,
    // Two tests additionally spend a little OpenAI money when a key is around;
    // they self-skip without one, so the key is a pass-through, not a gate.
    optionalEnv: ["OPENAI_API_KEY"],
    perTestTimeoutMs: 600_000,
    suiteTimeoutSeconds: 1800,
    estSeconds: 35,
    estCostUsd: 0.05,
  },
  {
    id: "e2e-env-in-rig-setup",
    tier: "e2e-live",
    files: ["tests/e2e/env-in-rig-setup-e2e.test.ts"],
    description: "Codon `env` reaches rigSetup shell commands.",
    failureMeans:
      "codon.env stopped reaching rigSetup shell commands — the env overlay plumbing between " +
      "codon config and rig command execution regressed.",
    suspects: ["server/hankweave-runtime.ts", "server/utils.ts"],
    needsEnv: CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 900,
    estSeconds: 10,
    estCostUsd: 0,
  },
  {
    id: "e2e-data-mismatch",
    tier: "e2e-live",
    files: ["tests/e2e/data-mismatch-ignore-flag-e2e.test.ts"],
    description: "--ignore-data-mismatch relinks read_only_data_source on resume.",
    failureMeans:
      "--ignore-data-mismatch resume relinking broke: data-source hashing or the resume-time " +
      "relink of read_only_data_source.",
    suspects: ["server/data-hasher.ts", "server/execution-setup.ts"],
    // The default config's codons run pi/openai-codex/gpt-5.6-luna: even with
    // no codon awaited, the startup self-test pings the model through pi's
    // store, so the CODEX_AUTH_JSON marker must be present. Verified the hard
    // way — this suite failed under enforcement with only ANTHROPIC declared.
    needsEnv: CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 900,
    estSeconds: 10,
    estCostUsd: 0,
  },
  {
    id: "e2e-resume-auto-managed",
    tier: "e2e-live",
    files: ["tests/e2e/resume-auto-managed-e2e.test.ts"],
    description: "Resume/guard rails for executions inside ~/.hankweave-executions.",
    failureMeans:
      "Managed-executions guard rails broke: resume/list behavior inside the managed root " +
      "(HANKWEAVE_RUNTIME_EXECUTION_BASE_DIR sandbox). A red often means execution-setup path " +
      "resolution changed.",
    suspects: ["server/execution-setup.ts", "server/index.ts"],
    needsEnv: CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 1200,
    estSeconds: 30,
    estCostUsd: 0,
  },
  {
    id: "e2e-start-new-force-wipe",
    // Offline, not live: every launch passes --no-autostart, so no codon ever
    // runs and no provider is touched. It sat in e2e-live declaring $0.01 —
    // backwards on both axes.
    tier: "e2e-offline",
    files: ["tests/e2e/start-new-force-wipe-agentroot-e2e.test.ts"],
    description: "--start-new --force wipes agentRoot/, and --no-wipe preserves it. No LLM calls.",
    failureMeans:
      "--start-new --force agentRoot wipe wiring broke (or --no-wipe stopped preserving). CLI " +
      "flag plumbing through execution-setup; no LLM involved despite living in tests/e2e.",
    suspects: ["server/execution-setup.ts", "server/index.ts"],
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 1200,
    estSeconds: 10,
    estCostUsd: 0,
  },
  {
    id: "e2e-event-journal-torn-line",
    tier: "e2e-offline",
    files: ["tests/e2e/event-journal-torn-line-e2e.test.ts"],
    description:
      "WS handshake with history survives a torn/corrupt events.jsonl line. Keyless, no codons.",
    failureMeans:
      "A corrupt journal line breaks client connection again: the tolerant tail reader in " +
      "FileEventStorage stopped skipping unparseable lines, or torn-tail healing on initialize " +
      "regressed. Before the fd/tail rework this was a real SyntaxError inside the handshake.",
    suspects: ["server/storage/file-event-storage.ts", "server/event-journal.ts"],
    perTestTimeoutMs: 180_000,
    suiteTimeoutSeconds: 600,
    estSeconds: 15,
    estCostUsd: 0,
  },
  {
    id: "e2e-journal-diet-restore",
    tier: "e2e-offline",
    files: ["tests/e2e/journal-diet-restore-e2e.test.ts"],
    description:
      "Journal diet CLI round-trip: --diet-journal compresses a finished execution, the runtime " +
      "refuses to boot on it with the restore remedy, --restore-journal rebuilds events.jsonl " +
      "byte-for-byte (SHA-256 proven), and the restored dir boots again. Keyless, no codons.",
    failureMeans:
      "The finalize diet's offline surface broke: dietJournal/restoreJournal lost byte-identity " +
      "or crash-safe sequencing, the CLI wiring in index.ts/cli-parser.ts regressed, or the " +
      "dieted-dir resume guard (runtime start / execution-setup) stopped refusing.",
    suspects: [
      "server/storage/journal-diet.ts",
      "server/index.ts",
      "server/execution-setup.ts",
      "server/hankweave-runtime.ts",
    ],
    perTestTimeoutMs: 180_000,
    suiteTimeoutSeconds: 600,
    estSeconds: 20,
    estCostUsd: 0,
  },
  {
    id: "e2e-hw-trace-resume",
    tier: "e2e-live",
    files: ["tests/e2e/hw-trace-resume-e2e.test.ts"],
    description: "Trace upload fires on SIGTERM and again when the resumed run completes.",
    failureMeans:
      "Trace upload stopped firing on SIGTERM or on resumed-run completion — " +
      "shutdown-path wiring or resume detection regressed.",
    suspects: ["server/hankweave-runtime.ts"],
    needsEnv: ANTHROPIC_CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 900,
    estSeconds: 85,
    estCostUsd: 0.05,
  },
  {
    id: "e2e-pi-session",
    // Moved out of the integration tier, where this file ran real sessions
    // under a banner of "mock providers, no network" — on every CI push, on
    // three OSes. Was e2e-sdk-session until the Claude Agent SDK half was
    // removed (intermediates/71).
    tier: "e2e-live",
    files: ["tests/e2e/pi-sdk-session-e2e.test.ts"],
    description: "Pi manager session contracts (continuation ids, teardown) against live APIs.",
    failureMeans:
      "Pi session contracts broke against live APIs: continuation/session id capture, resume, " +
      "or teardown. If the offline local-mock suites are green, the LIVE session semantics " +
      "drifted (pi bump or provider change).",
    suspects: ["server/harness/pi/sdk-manager.ts"],
    // Runs pi/openai-codex/gpt-5.6-luna sessions from pi's store.
    needsEnv: CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 1200,
    estSeconds: 15,
    estCostUsd: 0,
  },
  {
    id: "e2e-anthropic-oauth-session",
    // Local-only by policy (intermediates/71 §A12): CI carries no Anthropic
    // OAuth credential, because pi refreshes a token within five minutes of
    // expiry and that rotation invalidates every other copy of the refresh
    // token. The file self-skips unless HW_TEST_ANTHROPIC_OAUTH=1.
    tier: "e2e-live",
    files: ["tests/e2e/anthropic-oauth-session-e2e.test.ts"],
    description:
      "Anthropic codons on pi with NO API key: a stored pi OAuth credential, and ANTHROPIC_OAUTH_TOKEN " +
      "via codon.env, each running a fresh + continueFromPrevious pair. Gated on HW_TEST_ANTHROPIC_OAUTH=1.",
    failureMeans:
      "The pi OAuth path for Anthropic broke: checkAuth preflight, OAuth-token injection from the " +
      "codon env, or session resume across the pair. Red with HW_TEST_ANTHROPIC_OAUTH set and a " +
      "valid pi login means a pi-sdk-manager auth regression (or a revoked/expired login).",
    suspects: ["server/harness/pi/sdk-manager.ts"],
    optionalEnv: ["ANTHROPIC_OAUTH_TOKEN"],
    usesPiAuthStore: true,
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 1200,
    estSeconds: 60,
    estCostUsd: 0,
  },

  // ── e2e-live: the Claude Code door (ACP) ────────────────────────────
  // Each installs the adapter tested.json pins (~460 MB, npm) into a temp
  // cache dir once per file, then runs real codons through the real CLI on
  // claude-haiku-4-5. Together with e2e-claude-code-mock-endpoint they
  // certify the door: a run where all of them pass rewrites
  // harnesses/tested.json.
  {
    id: "e2e-claude-code-sessions",
    tier: "e2e-live",
    files: ["tests/e2e/claude-code-sessions-e2e.test.ts"],
    description:
      "Claude Code door, live: the pinned install is what `harness list` and `--validate` find " +
      "(model check: initialize, --cli --version, session/new, auth status), and fresh / " +
      "continue-previous / fresh codons get a new session id, keep the id and the context, " +
      "and bill each turn once.",
    failureMeans:
      "The claude-code door's session contract broke against the real adapter: install " +
      "resolution, the model check, session/new vs session/resume, the session's home inside " +
      "the execution, or per-codon billing of a resumed session (total_cost_usd is cumulative). " +
      "Check the adapter version first: a new tested.json pin or Claude Code release can move it.",
    suspects: [
      "server/harness/acp/process-manager.ts",
      "server/harness/acp/model-check.ts",
      "server/harness/acp/resolve.ts",
      "server/harness/acp/install.ts",
    ],
    certifies: "claude-code",
    needsEnv: ANTHROPIC,
    perTestTimeoutMs: 400_000,
    suiteTimeoutSeconds: 900,
    // Measured 2026-12-02 (door-cert-2): 51s, $0.022 — three haiku turns
    // (~22k-token Claude Code prompt each, the first a cache write).
    estSeconds: 50,
    estCostUsd: 0.03,
  },
  {
    id: "e2e-claude-code-exhaustion",
    tier: "e2e-live",
    files: ["tests/e2e/claude-code-exhaustion-e2e.test.ts"],
    description:
      "Claude Code door at the real 200k window: compaction OFF (default) — a ~250k-token " +
      "prompt is refused and terminates a contextExceeded loop with no compact_boundary; " +
      "autoCompact ON — Claude Code compacts (shrunk window via codon env) and an " +
      "iterationLimit loop runs through it.",
    failureMeans:
      "The live exhaustion shapes drifted: Claude Code's 'Prompt is too long' result, the " +
      "door's DISABLE_AUTO_COMPACT default, or compact_boundary on autoCompact. If " +
      "e2e-claude-code-mock-endpoint is green, the real API or Claude Code changed — re-probe " +
      "before touching runtime code.",
    suspects: [
      "server/harness/acp/door.ts",
      "server/harness/acp/process-manager.ts",
      "server/harness/acp/translation.ts",
      "server/codon-runner.ts",
    ],
    certifies: "claude-code",
    needsEnv: ANTHROPIC,
    perTestTimeoutMs: 420_000,
    suiteTimeoutSeconds: 1200,
    // Measured: 109s, $0.16. Test 1's refused prompt is unbilled; test 2's
    // three growing turns and Claude Code's compaction call are most of it.
    estSeconds: 115,
    estCostUsd: 0.2,
  },
  {
    id: "e2e-claude-code-extension",
    tier: "e2e-live",
    files: ["tests/e2e/claude-code-extension-e2e.test.ts"],
    description:
      "Claude Code door, live: exhaustWithPrompt extends a codon by resuming its session " +
      "(maxExtensions), without re-processing or double-billing earlier turns.",
    failureMeans:
      "Codon extension on the claude-code door broke: the extension's session/resume, the " +
      "appended codon log, or cost accounting across resumed attempts.",
    suspects: ["server/harness/acp/process-manager.ts", "server/codon-runner.ts"],
    certifies: "claude-code",
    needsEnv: ANTHROPIC,
    perTestTimeoutMs: 600_000,
    suiteTimeoutSeconds: 1200,
    // Measured: 59s, $0.038 — three turns with a Write each, the final codon.
    estSeconds: 60,
    estCostUsd: 0.05,
  },
  {
    id: "e2e-claude-code-teardown",
    tier: "e2e-live",
    files: ["tests/e2e/claude-code-teardown-e2e.test.ts"],
    description:
      "Claude Code door, live: codon.forceStop mid tool call cancels the turn and leaves no " +
      "adapter, Claude Code or tool process behind; an invalid API key fails the codon as a " +
      "permanent error and tears the adapter down.",
    failureMeans:
      "The door's kill or error teardown leaks processes or hangs: session/cancel → stdin → " +
      "SIGTERM → SIGKILL of the process group, or the failure classification of Claude Code's " +
      "authentication error.",
    suspects: [
      "server/harness/acp/process-manager.ts",
      "server/harness/acp/connection.ts",
      "server/harness/failure-classification.ts",
    ],
    certifies: "claude-code",
    needsEnv: ANTHROPIC,
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 900,
    // Measured: 38s, $0.011 — one turn before the stop; the invalid key is free.
    estSeconds: 40,
    estCostUsd: 0.02,
  },
  {
    id: "e2e-claude-code-bedrock",
    tier: "e2e-live",
    files: ["tests/e2e/claude-code-bedrock-e2e.test.ts"],
    description:
      "Claude Code door on Amazon Bedrock: amazon-bedrock/us.anthropic.claude-haiku-4-5-" +
      "20251001-v1:0 with the AWS key pair only (no Anthropic key, ~/.aws hidden), a headless " +
      "tool call included.",
    failureMeans:
      "Bedrock on the claude-code door broke: CLAUDE_CODE_USE_BEDROCK from the door, the model " +
      "taking effect through _meta options.model, or headless tool use on Bedrock. Check the " +
      "key pair hasn't expired before suspecting code.",
    suspects: ["server/harness/acp/door.ts", "server/harness/acp/model-check.ts"],
    certifies: "claude-code",
    needsEnv: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
    perTestTimeoutMs: 400_000,
    suiteTimeoutSeconds: 900,
    // Measured: 29-36s, $0.032 — one turn with a Write. Billed to AWS.
    estSeconds: 40,
    estCostUsd: 0.04,
  },
  {
    id: "e2e-claude-code-subscription",
    tier: "e2e-live",
    files: ["tests/e2e/claude-code-subscription-e2e.test.ts"],
    description:
      "Claude Code door on a Claude subscription: CLAUDE_CODE_OAUTH_TOKEN (from `claude " +
      "setup-token`) alone, with every Anthropic key and endpoint unset, passes the startup " +
      "check and runs a codon.",
    failureMeans:
      "The subscription route to the claude-code door broke: the token didn't reach Claude " +
      "Code, or the adapter's auth status stopped counting it. Tokens last a year: check the " +
      "CLAUDE_CODE_OAUTH_TOKEN secret hasn't expired (scripts/sync-claude-oauth-token.ts " +
      "replaces it) before suspecting code.",
    suspects: ["server/harness/acp/door.ts", "server/harness/acp/model-check.ts"],
    needsEnv: ["CLAUDE_CODE_OAUTH_TOKEN"],
    perTestTimeoutMs: 400_000,
    suiteTimeoutSeconds: 900,
    // One short Haiku turn. Claude Code still reports an estimated cost, which the
    // runner meters; the subscription is what pays, not an API account.
    estSeconds: 40,
    estCostUsd: 0.01,
  },

  // ── e2e-heavy ───────────────────────────────────────────────────────
  {
    id: "e2e-claude-code-mock-endpoint",
    // Heavy, not live: $0 and keyless (a local mock Anthropic endpoint through
    // ANTHROPIC_BASE_URL, a fake key), but it downloads the pinned adapter
    // from the npm registry (~460 MB).
    tier: "e2e-heavy",
    files: ["tests/e2e/claude-code-mock-endpoint-e2e.test.ts"],
    description:
      "The real Claude Code adapter and binary against a local mock Anthropic endpoint: a codon " +
      "end to end (SSE, usage, cost, log), the prompt-too-long 400 in a contextExceeded loop, " +
      "compaction on/off on the same overflow, the idle watchdog on a stalled stream, and a " +
      "provider error's text reaching the codon's failure.",
    failureMeans:
      "The claude-code door's live path broke offline. Check whether the assertion is about " +
      "what the mock RECEIVED (our side: env, model, base URL) or what Claude Code SURFACED " +
      "(their side: a new adapter or Claude Code changed its error, retry or compaction " +
      "behaviour). ACP wiring alone is covered by process-manager-contract (integration).",
    suspects: [
      "server/harness/acp/process-manager.ts",
      "server/harness/acp/translation.ts",
      "server/harness/acp/door.ts",
    ],
    certifies: "claude-code",
    perTestTimeoutMs: 300_000,
    suiteTimeoutSeconds: 900,
    // Measured: 83s (six server boots on one install).
    estSeconds: 85,
    estCostUsd: 0,
  },
  {
    id: "e2e-model-override",
    tier: "e2e-heavy",
    files: ["tests/e2e/model-override-e2e.test.ts"],
    description:
      "--model pi/openai-codex/gpt-5.6-luna overrides every codon model; asserts each log's " +
      "init model string.",
    failureMeans:
      "--model override stopped rewriting every codon's model (asserted via each log's init " +
      "model string) — model validation/override path in config loading.",
    suspects: ["server/config.ts", "server/config-validation"],
    needsEnv: CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 600_000,
    suiteTimeoutSeconds: 1800,
    estSeconds: 60,
    estCostUsd: 0,
  },
  {
    id: "e2e-llm-provider-health",
    tier: "e2e-heavy",
    files: ["tests/e2e/llm-provider-health.e2e.test.ts"],
    description:
      "Live health checks against every provider with a key; skips the rest. Keylessly checks " +
      "that every provider whose health check lists models still refuses that list without a " +
      "valid key.",
    failureMeans:
      "A provider health ping failed. Check WHICH provider before suspecting hankweave: an " +
      "invalid key or provider outage reddens this without any code change. Only a failure " +
      "across all providers points at the provider-health plumbing itself. A 'refuses its " +
      "model list' failure means the provider changed: its list went public (the health check " +
      "proves nothing for it any more) or moved; the failure message names the fix.",
    suspects: ["server/sentinels/provider-health.ts", "server/provider-probe.ts"],
    needsEnv: ANTHROPIC,
    // Pings whichever of these are configured; each skips cleanly when absent.
    optionalEnv: ["OPENAI_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY", "DEEPSEEK_API_KEY"],
    perTestTimeoutMs: 60_000,
    suiteTimeoutSeconds: 600,
    estSeconds: 15,
    estCostUsd: 0.005,
  },
  {
    id: "e2e-bedrock-auth",
    tier: "e2e-live",
    files: ["tests/e2e/bedrock-auth-e2e.test.ts"],
    description:
      "AWS Bedrock acceptance matrix: the 3-codon bedrock hank (haiku unprefixed, haiku via " +
      "the explicit pi/ spelling, DeepSeek V3.2 — all on pi's amazon-bedrock provider) under " +
      "each auth scheme — key pair, AWS_PROFILE (derived), bearer token — plus a " +
      "no-credentials negative control. Scheme cells self-skip when their source credential " +
      "is absent.",
    failureMeans:
      "A Bedrock auth scheme or routing broke. Check WHICH cell: one scheme failing with the " +
      "others green points at that credential path (or an expired/rotated key); every codon " +
      "failing points at the pi bedrock provider registration; the negative control PASSING " +
      "means credential isolation leaked and every green cell is meaningless.",
    suspects: [
      "server/config-validation/model-validator.ts",
      "server/harness/pi/sdk-manager.ts",
      "server/harness/failure-classification.ts",
    ],
    // Cells self-skip on missing creds; nothing is hard-required.
    optionalEnv: [
      "AWS_BEARER_TOKEN_BEDROCK",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "BEDROCK_API_KEY",
    ],
    perTestTimeoutMs: 900_000,
    suiteTimeoutSeconds: 3600,
    estSeconds: 420,
    estCostUsd: 0.3,
  },
  {
    id: "e2e-init-command",
    tier: "e2e-heavy",
    files: ["tests/e2e/init-command-e2e.test.ts"],
    description:
      "`hankweave init` scaffolding, direct execution, then pack and positional bundle execution. Needs Anthropic + Gemini + Codex.",
    failureMeans:
      "`hankweave init` scaffolding or the generated hank stopped running end to end — init " +
      "templates, packaging/registry surface, or the scaffolded config drifted from current " +
      "schema requirements; bundle verification, extraction, metadata or byte preservation regressed.",
    suspects: [
      "server/init-command.ts",
      "server/pack",
      "server/bundle-resolver.ts",
      "server/index.ts",
      "schemas",
    ],
    needsEnv: ANTHROPIC_GEMINI_CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 900_000,
    suiteTimeoutSeconds: 2400,
    estSeconds: 150,
    estCostUsd: 0.16,
  },
  {
    id: "e2e-context-exhaustion",
    tier: "e2e-live",
    files: ["tests/e2e/context-exhaustion-e2e.test.ts"],
    description:
      "Ground truth at the real context boundary of pi/openai-codex/gpt-5.6-luna (~1M input " +
      "tokens, not the catalog's 272k), and the live half of the compaction on/off pair " +
      "(intermediates/55): test 1 runs the default (compaction OFF) and must terminate its " +
      "contextExceeded loop on the provider overflow with zero compact_boundary lines; test 2 " +
      "opts in (autoCompact: true) and its iterationLimit loop must cross pi's compaction " +
      "threshold via real compaction. Bulk is injected through a ~520k/150k-token promptFile, " +
      "so each test is two or three requests.",
    failureMeans:
      "The real boundary stopped behaving as pinned. If the offline compaction/overflow " +
      "mocks are green, the LIVE provider/pi shape drifted from the pinned wording (pi bump, " +
      "API change) — re-probe before touching runtime code. Test 1 red → default-off overflow " +
      "termination; test 2 red → autoCompact opt-in absorption. Spend is subscription usage " +
      "valued at gpt-5.6-luna token prices (~2.5M prompt tokens).",
    suspects: [
      "server/harness/process-manager.ts",
      "server/harness/pi/sdk-manager.ts",
      "server/codon-runner.ts",
    ],
    needsEnv: CODEX,
    usesPiAuthStore: true,
    perTestTimeoutMs: 600_000,
    suiteTimeoutSeconds: 1200,
    estSeconds: 60,
    // Codex-only: subscription usage, no API budget (the runner values it at
    // gpt-5.6-luna token prices after the fact, ~$0.5 over ~2.5M prompt tokens).
    estCostUsd: 0,
  },
];

/**
 * Test files the manifest deliberately does not run as their own suite.
 * Anything here needs a reason, so the coverage-gap check below stays honest.
 */
const UNCLAIMED_ALLOWLIST: Record<string, string> = {
  "tests/info.test.ts": "One-line notice that tests are standalone scripts; carries no coverage.",
  // These use node:assert and a top-level main(), not bun:test, because the
  // whole point is running the same file under bun, node and deno. `bun test`
  // would load them and report zero tests. Driven by `bun run test:cross-runtime:*`.
  "tests/cross-runtime/dynamic-port.test.ts": "Standalone script; run by test:cross-runtime:*.",
  "tests/cross-runtime/runtime-metadata.test.ts": "Standalone script; run by test:cross-runtime:*.",
  "tests/cross-runtime/pack-bundle-hash.test.ts":
    "Standalone script; run manually under bun AND node (tsx) and compare the identity lines.",
};

/**
 * Directories under tests/ that hold data rather than suites. `test-area` and
 * `test-results` are scratch space, and `fixtures` contains recorded runs whose
 * filenames can look like tests.
 */
const NON_SUITE_DIRS: Record<string, true> = {
  "test-area": true,
  "test-results": true,
  fixtures: true,
  node_modules: true,
};

/** Every test file the manifest is responsible for accounting for. */
function discoverTestFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (NON_SUITE_DIRS[entry.name]) continue;
        walk(full);
      } else if (entry.name.endsWith(".test.ts")) {
        found.push(path.relative(ROOT, full).replaceAll(path.sep, "/"));
      }
    }
  };
  walk(path.join(ROOT, "tests"));
  return found.sort();
}

export interface ResolveOptions {
  tiers: Tier[];
  filter?: string;
}

/**
 * Select suites for a run, after proving the manifest still covers the tree.
 *
 * The coverage check is the point: a test file nobody classified is a test
 * nobody runs, and that failure mode is silent by nature.
 */
export function resolveSuites(options: ResolveOptions): SuiteSpec[] {
  const claimed = new Set<string>();
  for (const suite of SUITES) {
    for (const entry of suite.files) {
      if (entry.endsWith(".test.ts")) {
        claimed.add(entry);
        if (!fs.existsSync(path.join(ROOT, entry))) {
          throw new Error(`Suite '${suite.id}' names a missing file: ${entry}`);
        }
      } else {
        // Directory entry: claims everything beneath it.
        const dir = path.join(ROOT, entry);
        if (!fs.existsSync(dir)) {
          throw new Error(`Suite '${suite.id}' names a missing directory: ${entry}`);
        }
        for (const file of discoverTestFiles()) {
          if (file.startsWith(`${entry}/`)) claimed.add(file);
        }
      }
    }
  }

  const unclaimed = discoverTestFiles().filter(
    (f) => !claimed.has(f) && !(f in UNCLAIMED_ALLOWLIST),
  );
  if (unclaimed.length > 0) {
    throw new Error(
      `These test files are not in any suite, so nothing would run them:\n` +
        unclaimed.map((f) => `  - ${f}`).join("\n") +
        `\n\nAdd them to tests/suite-manifest.ts (or to UNCLAIMED_ALLOWLIST with a reason).`,
    );
  }

  const ids = new Set<string>();
  for (const suite of SUITES) {
    if (ids.has(suite.id)) throw new Error(`Duplicate suite id: ${suite.id}`);
    ids.add(suite.id);
  }

  const wanted = new Set(options.tiers);
  // Comma is OR: "--filter a,b" selects suites matching either substring.
  // A comma can never appear in a suite id or file path, so this only changes
  // the meaning of filters that previously matched nothing. CI's smoke job
  // leans on this to name its exact suite pair in one invocation.
  const needles = (options.filter ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return SUITES.filter((s) => wanted.has(s.tier)).filter(
    (s) =>
      needles.length === 0 ||
      needles.some((n) => s.id.includes(n) || s.files.some((f) => f.includes(n))),
  );
}
