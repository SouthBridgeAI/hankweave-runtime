/**
 * Harness dispatch: the only place that names a concrete process manager.
 *
 * CodonRunner asks for a ProcessManager with a spec and never learns which
 * class it got. Adding a runtime means adding a branch here (and,
 * for a runner plugin, resolving its id to a command), nothing elsewhere.
 */
import type { ModelInfo } from "../llm/index.js";
import { type Harness, PI_HARNESS } from "../provider-ids.js";
import type { CodonId } from "../types/branded-types.js";
import type { Codon } from "../types/types.js";
import type { Logger } from "../utils.js";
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
 * The single late-bound harness-selection rule, computed at dispatch time from
 * the model's REAL identity, with the same predicate model validation routes
 * by (spec 72). With `HANKWEAVE_OMP` set, omp runs every codon (it answers for
 * the "pi/…" spelling, and validation has asked it); otherwise Pi, when this
 * build has it. `harnessOverride` records an explicit "pi/…" spelling.
 * Undefined when nothing runs the provider (a plan persisted by an older
 * version, or a build without pi and no omp).
 */
export function selectHarness(
  model: Pick<ModelInfo, "providerId" | "modelId" | "harnessOverride">,
): Harness | undefined {
  if (ompBinary()) return PI_HARNESS;
  if (!pi) return undefined;
  if (model.harnessOverride === PI_HARNESS) return PI_HARNESS;
  return pi.runs(model.providerId) ? PI_HARNESS : undefined;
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
 * requested; every live codon runs on omp when `HANKWEAVE_OMP` names one,
 * else on the in-process pi SDK, when this build has it. Both derive their
 * routing string from the model's real (providerId, modelId) at launch.
 */
export function createProcessManager(spec: ProcessManagerSpec): ProcessManager {
  if (spec.replayConfig) {
    spec.logger.log(
      `Using ReplayProcessManager for codon ${spec.codonId} (source: ${spec.replayConfig.sourceLogPath})`,
      "info",
    );
    return new ReplayProcessManager(
      spec.executionPath,
      spec.logger,
      spec.logPath,
      spec.replayConfig.sourceLogPath,
      spec.replayConfig.replaySpeed,
    );
  }

  const modelInfo = spec.codon.model;
  const omp = ompBinary();
  if (omp) {
    spec.logger.log(
      `Using omp for model: ${modelInfo.name} (${modelInfo.providerId}/${modelInfo.modelId})`,
      "info",
    );
    return new OmpRpcManager(
      omp,
      spec.executionPath,
      spec.agentRootPath,
      spec.logger,
      spec.logPath,
      spec.shimIdleTimeout,
    );
  }
  if (!pi) throw new Error(NO_CODON_RUNTIME);
  if (!selectHarness(modelInfo)) {
    throw new Error(
      `No harness runs '${modelInfo.providerId}/${modelInfo.modelId}' (a model recorded by an earlier ` +
        "hankweave). Start a new run with the model written as '<provider>/<model>' for a provider " +
        "Pi runs.",
    );
  }
  spec.logger.log(
    `Using in-process agent runtime for model: ${modelInfo.name} (${modelInfo.providerId}/${modelInfo.modelId})`,
    "info",
  );
  return pi.createManager(spec);
}
