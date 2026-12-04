import fs from "node:fs";
import path from "node:path";
import { readRawHankJson } from "./config.js";
import { OmpModelCheck, ompBinary, pi } from "./harness/index.js";
import type { HarnessModelCheck, RawModelConfigs } from "./llm/index.js";
import { AiSdkModelCheck } from "./sentinels/model-check.js";

/**
 * The harnesses model validation asks (spec 72): codon models are offered
 * to the one codon runtime (omp when `HANKWEAVE_OMP` names one, else Pi, when
 * this build has it), and sentinel models to the AI SDK alone.
 * Every entry point (run, --validate, replay, cleanup, pack, bundle
 * verification) builds its lists here.
 */
export function codonHarnesses(): HarnessModelCheck[] {
  const omp = ompBinary();
  if (omp) return [new OmpModelCheck(omp)];
  // A build without pi and no omp: none (a run refuses at startup, server/index.ts).
  return pi ? [pi.modelCheck()] : [];
}

export function sentinelHarnesses(): HarnessModelCheck[] {
  return [new AiSdkModelCheck()];
}

export function modelHarnesses(): {
  codon: HarnessModelCheck[];
  sentinel: HarnessModelCheck[];
} {
  return { codon: codonHarnesses(), sentinel: sentinelHarnesses() };
}

function readJson(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch {
    return undefined; // missing or invalid: loadRuntimeConfig owns reporting
  }
}

/**
 * The raw configs model validation reads: the hank (missing or unparseable
 * is validateHank's to report) and hankweave.json (default: the working
 * directory's, like loadRuntimeConfig).
 */
export function readModelConfigs(hankPath: string, runtimeConfigPath?: string): RawModelConfigs {
  let hank: unknown;
  try {
    hank = readRawHankJson(hankPath);
  } catch {
    hank = undefined;
  }
  return {
    hank,
    runtime: readJson(runtimeConfigPath ?? path.join(process.cwd(), "hankweave.json")),
    hankDir: path.dirname(path.resolve(hankPath)),
  };
}
