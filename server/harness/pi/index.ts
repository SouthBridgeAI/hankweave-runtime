/**
 * The embedded pi's one door (`PiHarness`): dispatch, model validation and
 * the banner reach pi only here. A build without pi
 * resolves this file to `absent.ts` instead (scripts/build-bundle.ts), which
 * leaves pi and every provider SDK it loads out of the build.
 */
import { PiModelCheck } from "./model-check.js";
import { runsOnPi } from "./routing.js";
import { PI_VERSION, PiSdkManager } from "./sdk-manager.js";
import type { PiHarness } from "./types.js";

export const pi: PiHarness | undefined = {
  version: PI_VERSION,
  runs: runsOnPi,
  createManager: (spec) =>
    new PiSdkManager(
      spec.executionPath,
      spec.agentRootPath,
      spec.logger,
      spec.logPath,
      spec.shimIdleTimeout,
    ),
  modelCheck: () => new PiModelCheck(),
};
