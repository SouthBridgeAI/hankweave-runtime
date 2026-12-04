import type { HarnessModelCheck } from "../../llm/index.js";
import type { ProcessManagerSpec } from "../dispatch.js";
import type { ProcessManager } from "../process-manager.js";

/**
 * The embedded pi, as the rest of hankweave reaches it: everything that
 * needs pi's runtime goes through this one object (`pi/index.ts`), which a
 * build without pi replaces with `undefined` (`pi/absent.ts`,
 * scripts/build-bundle.ts). Types only, so neither module imports the other.
 */
export interface PiHarness {
  /** The pi coding agent's version, for the banner and self-test. */
  version: string;
  /** Pi's routing predicate: Pi runs any model of a provider it has. */
  runs(provider: string): boolean;
  /** A process manager running one codon on the in-process pi SDK. */
  createManager(spec: ProcessManagerSpec): ProcessManager;
  /** Pi's answer to startup model validation. */
  modelCheck(): HarnessModelCheck;
}
