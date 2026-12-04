/**
 * What a build without pi has for `pi/index.ts` (scripts/build-bundle.ts,
 * `--without-pi`): no pi. Codons then run only on omp (`HANKWEAVE_OMP`), and
 * every place that would have asked pi says it isn't in this build.
 */
import type { PiHarness } from "./types.js";

export const pi: PiHarness | undefined = undefined;
