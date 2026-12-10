/**
 * The harness layer: everything that executes a codon's session and writes
 * the per-codon JSONL log, delivering validated records directly to the runtime.
 *
 * This file is the only import path into `server/harness/` for the rest of
 * `server/` (tests may reach the concrete modules directly; see
 * tests/unit/harness-boundary.test.ts). Each export block names the consumer
 * it exists for. Everything else — the concrete managers, recording,
 * the pi event translation,
 * the env overlay, the credential table — is internal to the layer.
 *
 * The data contract between a harness and the runtime is the codon log
 * (`types/codon-log-schema.ts`); it is owned by `types/`, not here, because
 * it is published through the `@southbridgeai/hankweave/schemas` subpath.
 */

/**
 * ACP doors (spec 73): the registry and hankweave.json's custom harnesses, for
 * startup and validation; install and status, for `hankweave harness`
 * (server/harness-command.ts), --validate and the banner.
 */
export {
  type AcpDoor,
  allDoors,
  configureAcpHarnesses,
  doorFor,
  KNOWN_DOORS,
  signInLines,
  signInSentence,
} from "./acp/door.js";
export {
  type DoorStatus,
  doorStatus,
  type InstallResult,
  installDoor,
} from "./acp/install.js";
export { AcpModelCheck } from "./acp/model-check.js";
export { doorInstallRoot } from "./acp/resolve.js";
export { testedDoor } from "./acp/tested.js";
/**
 * Dispatch: CodonRunner obtains its manager here without naming a class, and
 * asks whether any harness runs a model at all.
 */
export {
  assertCodonRuntime,
  createProcessManager,
  defaultCodonHarness,
  describeHarness,
  harnessUnavailable,
  type ReplayConfig,
  selectHarness,
} from "./dispatch.js";
/**
 * The HANKWEAVE_ env overlay, for the startup model pre-pass, so it checks
 * credentials as a codon sees them.
 */
export { applyEnvOverlay, buildEnvOverlay } from "./environment.js";
/**
 * The codon runtime's answer to startup model validation (server/harnesses.ts):
 * omp's when `HANKWEAVE_OMP` names one, else Pi's.
 */
export { ompBinary } from "./omp/catalog.js";
export { OmpModelCheck } from "./omp/model-check.js";
/**
 * The embedded pi, or undefined in a build without it (scripts/build-bundle.ts):
 * its model check and its version for the banner.
 */
export { pi } from "./pi/index.js";
/** Execution seam: the interface CodonRunner drives and the outcome it receives on exit. */
export type { AttemptOutcome, ProcessManager, SpawnOptions } from "./process-manager.js";
