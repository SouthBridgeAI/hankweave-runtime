import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readRawHankJson, runtimeConfigSchema } from "./config.js";
import {
  AcpModelCheck,
  allDoors,
  configureAcpHarnesses,
  defaultCodonHarness,
  OmpModelCheck,
  ompBinary,
  pi,
} from "./harness/index.js";
import type { HarnessModelCheck, RawModelConfigs } from "./llm/index.js";
import { AiSdkModelCheck } from "./sentinels/model-check.js";

/**
 * The harnesses model validation asks (spec 72, spec 73): a codon model is
 * offered to the check of the harness the codon runs on — pi (when this build
 * has it), omp (when `HANKWEAVE_OMP` names one), or an ACP door (known ones,
 * and hankweave.json's custom ones, configured at startup) — and sentinel
 * models to the AI SDK alone. The default harness's check comes first.
 * Every entry point (run, --validate, replay, cleanup, pack, bundle
 * verification) builds its lists here.
 */
export function codonHarnesses(): HarnessModelCheck[] {
  const omp = ompBinary();
  const checks: HarnessModelCheck[] = [
    ...(omp ? [new OmpModelCheck(omp)] : []),
    ...(pi ? [pi.modelCheck()] : []),
    ...allDoors().map((door) => new AcpModelCheck(door)),
  ];
  const fallback = defaultCodonHarness();
  return [
    ...checks.filter((check) => check.harness === fallback),
    ...checks.filter((check) => check.harness !== fallback),
  ];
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

/** The field prepareHarnesses reads from hankweave.json; the full schema reports anything else. */
const rawRuntimeHarnessesSchema = z.object({ harnesses: z.unknown() }).partial();

/**
 * Before any model check (server/index.ts): hankweave.json's custom ACP
 * harnesses. Hankweave never installs a harness itself: a missing one fails
 * --validate and the model check with the `hankweave harness add` command.
 *
 * A malformed block is left out here; loadRuntimeConfig reports it.
 */
export function prepareHarnesses(runtimeConfig: unknown): void {
  const runtime = rawRuntimeHarnessesSchema.safeParse(runtimeConfig).data ?? {};
  const custom = runtimeConfigSchema.innerType().shape.harnesses.safeParse(runtime.harnesses);
  configureAcpHarnesses({ custom: custom.success ? custom.data : undefined });
}
