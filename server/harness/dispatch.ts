/**
 * Harness dispatch: the only place that names a concrete process manager.
 *
 * CodonRunner asks for a ProcessManager with a spec and never learns which
 * class it got. A codon runs on its harness (`codon.harness`, which
 * loadHankFile resolved from the operator's override, the codon, its loop and
 * the hank), else the run's default. Adding a runtime means adding a branch
 * here, nothing elsewhere; an ACP agent needs only a door (acp/door.ts).
 */
import type { ModelInfo } from "../llm/index.js";
import { type Harness, OMP_HARNESS, PI_HARNESS } from "../provider-ids.js";
import type { CodonId } from "../types/branded-types.js";
import type { Codon } from "../types/types.js";
import type { Logger } from "../utils.js";
import { doorFor } from "./acp/door.js";
import { AcpProcessManager } from "./acp/process-manager.js";
import { missingDoorMessage, resolveDoorCommand } from "./acp/resolve.js";
import { ompBinary } from "./omp/catalog.js";
import { OmpRpcManager } from "./omp/rpc-manager.js";
import { pi } from "./pi/index.js";
import type { ProcessManager } from "./process-manager.js";
import { ReplayProcessManager } from "./replay-process-manager.js";

/**
 * Why no codon can run: this hankweave was built without pi
 * (scripts/build-bundle.ts) and no omp is named to run codons on instead.
 */
const NO_CODON_RUNTIME =
  "This hankweave was built without pi, so its codons run only on omp: set HANKWEAVE_OMP to an " +
  "omp binary.";

/** Refuse a run nothing in this build can run a codon of: no pi, and no omp named. */
export function assertCodonRuntime(): void {
  if (!pi && !ompBinary()) throw new Error(NO_CODON_RUNTIME);
}

/**
 * The harness a codon that names none runs on: omp when `HANKWEAVE_OMP` names
 * one (or this build has no pi), else pi. `HANKWEAVE_OMP` replaces only this
 * default, never a harness a codon names. A run pins it into its plan
 * (pinCodonHarnesses), so a resumed execution keeps the harness it started
 * on; dispatch falls back to it only for a codon a plan left without one.
 */
export function defaultCodonHarness(): Harness {
  return ompBinary() || !pi ? OMP_HARNESS : PI_HARNESS;
}

/**
 * The harness that runs a codon here, or undefined when none can: no omp
 * named, no pi in this build, an unknown harness id, or a provider its harness
 * doesn't run (only a plan persisted by an older version can hold one). The
 * same predicate model validation routes by (spec 72); `harnessOverride`
 * records an explicit "pi/…" spelling, which omp answers for too.
 */
export function selectHarness(
  model: Pick<ModelInfo, "providerId" | "modelId" | "harnessOverride">,
  named?: string,
): Harness | undefined {
  const harness = named ?? defaultCodonHarness();
  if (harness === OMP_HARNESS) return ompBinary() ? OMP_HARNESS : undefined;
  if (harness === PI_HARNESS) {
    if (!pi) return undefined;
    if (model.harnessOverride === PI_HARNESS) return PI_HARNESS;
    return pi.runs(model.providerId) ? PI_HARNESS : undefined;
  }
  return doorFor(harness)?.providers.includes(model.providerId) ? harness : undefined;
}

/**
 * Why a harness a hank requires (`requirements.harnesses`) isn't available
 * here, or undefined when it is: pi in this build, `HANKWEAVE_OMP` for omp, a
 * resolvable command for an ACP door.
 */
export function harnessUnavailable(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (id === PI_HARNESS) return pi ? undefined : "this hankweave was built without pi";
  if (id === OMP_HARNESS) {
    return ompBinary(env) ? undefined : "set HANKWEAVE_OMP to an omp binary to run codons on omp";
  }
  const door = doorFor(id);
  if (!door) {
    return `no harness '${id}': the harnesses are pi, omp, claude-code and those hankweave.json declares under \`harnesses\``;
  }
  return resolveDoorCommand(door, env) ? undefined : missingDoorMessage(door);
}

/**
 * A harness as the startup lines name it: its id, then what will run: pi's
 * version, omp's binary, an ACP door's installed adapter version or command.
 */
export function describeHarness(id: string, env: NodeJS.ProcessEnv = process.env): string {
  if (id === PI_HARNESS) return `pi ${pi?.version ?? "(not in this build)"}`;
  if (id === OMP_HARNESS) return `omp ${ompBinary(env) ?? "(HANKWEAVE_OMP not set)"}`;
  const door = doorFor(id);
  if (!door) return `${id} (unknown)`;
  const resolved = resolveDoorCommand(door, env);
  if (!resolved) return `${id} (not installed)`;
  return resolved.installedVersion
    ? `${id} (adapter ${resolved.installedVersion})`
    : `${id} (${resolved.command.join(" ")})`;
}

/** Replay a recorded codon log instead of running a live session. */
export interface ReplayConfig {
  /** Absolute path to the source JSONL log file to replay */
  sourceLogPath: string;
  /** Delay in ms between writing lines (default: 5) */
  replaySpeed?: number;
}

/** What a process manager needs to run one codon. */
export interface ProcessManagerSpec {
  codon: Codon;
  codonId: CodonId;
  executionPath: string;
  /** Agent workspace directory (where agents work). */
  agentRootPath: string;
  logger: Logger;
  /** Recording target owned by the runtime. */
  logPath: string;
  shimIdleTimeout?: number;
  /** When set, the recorded log is replayed instead of a live session. */
  replayConfig?: ReplayConfig;
}

/**
 * Select and construct the process manager for a codon. Replay wins when
 * requested; a live codon runs on its harness (selectHarness): the in-process
 * pi SDK, omp over RPC, or an ACP door over the command resolve.ts finds.
 * Each derives its routing string from the model's real (providerId,
 * modelId) at launch.
 */
export function createProcessManager(spec: ProcessManagerSpec): ProcessManager {
  if (spec.replayConfig) return replayManager(spec, spec.replayConfig);

  const modelInfo = spec.codon.model;
  const named = spec.codon.harness ?? defaultCodonHarness();
  const harness = selectHarness(modelInfo, spec.codon.harness);
  if (!harness) throw unrunnableHarness(named, modelInfo);
  const model = `${modelInfo.name} (${modelInfo.providerId}/${modelInfo.modelId})`;
  if (harness === OMP_HARNESS) {
    spec.logger.log(`Using omp for model: ${model}`, "info");
    return new OmpRpcManager(
      ompBinary() as string,
      spec.executionPath,
      spec.agentRootPath,
      spec.logger,
      spec.logPath,
      spec.shimIdleTimeout,
    );
  }
  if (harness === PI_HARNESS && pi) {
    spec.logger.log(`Using in-process agent runtime for model: ${model}`, "info");
    return pi.createManager(spec);
  }
  return acpManager(spec, harness, model);
}

/** The replay manager for a codon whose recorded log is replayed instead of run. */
function replayManager(spec: ProcessManagerSpec, replayConfig: ReplayConfig): ProcessManager {
  spec.logger.log(
    `Using ReplayProcessManager for codon ${spec.codonId} (source: ${replayConfig.sourceLogPath})`,
    "info",
  );
  return new ReplayProcessManager(
    spec.executionPath,
    spec.logger,
    spec.logPath,
    replayConfig.sourceLogPath,
    replayConfig.replaySpeed,
  );
}

/** Why the codon's `named` harness can't run its model here. */
function unrunnableHarness(named: string, modelInfo: Codon["model"]): Error {
  if (!pi && named === PI_HARNESS) return new Error(NO_CODON_RUNTIME);
  return new Error(
    `Harness '${named}' can't run '${modelInfo.providerId}/${modelInfo.modelId}' here` +
      (named === OMP_HARNESS ? " (HANKWEAVE_OMP names no omp binary)." : ".") +
      " Start a new run with a model and harness that go together.",
  );
}

/** The ACP door `harness` names, over the command resolve.ts finds for it. */
function acpManager(spec: ProcessManagerSpec, harness: Harness, model: string): ProcessManager {
  const door = doorFor(harness);
  const resolved = door ? resolveDoorCommand(door) : undefined;
  if (!door || !resolved)
    throw new Error(door ? missingDoorMessage(door) : `No harness '${harness}'.`);
  spec.logger.log(
    `Using ${door.label} over ACP for model: ${model} (${resolved.command.join(" ")}, from ${resolved.source})`,
    "info",
  );
  return new AcpProcessManager({
    door,
    command: resolved.command,
    executionPath: spec.executionPath,
    agentRootPath: spec.agentRootPath,
    logger: spec.logger,
    logPath: spec.logPath,
    defaultIdleTimeout: spec.shimIdleTimeout,
  });
}
