import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  codonSentinelEntrySchema,
  sentinelConfigSchema,
} from "./config-validation/sentinel.schema.js";
import { describeIgnoredEntries, HankConfigFile, HankDir, type HankRef } from "./hank-dir.js";
import { hankweaveEnvEntries } from "./hankweave-env.js";
import { defaultCodonHarness, doorFor, harnessUnavailable } from "./harness/index.js";
import {
  type ModelCheck,
  type ModelInfo,
  Models,
  modelsBlockSchema,
  type PriceStatus,
} from "./llm/index.js";
import { HARNESS_ID_PATTERN } from "./provider-ids.js";
import { CodonId } from "./types/branded-types.js";
import type { AllocationMode, OnExceededPolicy } from "./types/budget-types.js";
import type { ModelName } from "./types/types.js";
import {
  checkRegularFile,
  codonOwnRefs,
  deepMerge,
  findOnPath,
  getMetadata,
  type Logger,
  normalizeRefField,
  refFieldSchema,
  refStringSchema,
  refViolationMessage,
  sentinelOwnRefs,
  toPosix,
} from "./utils.js";
import { workspaceMutationPath } from "./workspace/paths.js";

// Get version from package metadata
const PACKAGE_VERSION = getMetadata().version;

// -------------
// Constants
// -------------

export const TIMEOUTS = {
  RESULT_MESSAGE_MS: 30000, // 30 seconds to wait for result message
  CODON_CLEANUP_DELAY_MS: 100, // 100ms delay for codon cleanup
  SELF_TEST_TIMEOUT_MS: process.platform === "win32" ? 60000 : 30000, // 60s on Windows, 30s elsewhere
  // Backstop for graceful shutdown: if any awaited shutdown step (process kill,
  // sentinel flush, pending state transitions, event-journal drain)
  // wedges, force-exit the process after this bound so a detected-fatal run can
  // never hang forever. Allow for the harness's two 5-second cancellation
  // grace periods (cooperative abort, then recording finalization) plus flushes.
  SHUTDOWN_WATCHDOG_MS: 30000, // 30 seconds
} as const;

/** Maximum allowed shimIdleTimeout in seconds */
export const SHIM_IDLE_TIMEOUT_MAX_SECONDS = 1800;
const SHIM_IDLE_TIMEOUT_MAX_MINUTES = SHIM_IDLE_TIMEOUT_MAX_SECONDS / 60;

/**
 * Common typos/mistakes mapped to correct field names.
 * Used to provide helpful "Did you mean X?" suggestions.
 */
export const FIELD_TYPO_MAP: Record<string, string> = {
  // System prompt typos
  systemPromptFile: "appendSystemPromptFile",
  systemPromptText: "appendSystemPromptText",
  systemPrompt: "appendSystemPromptFile or appendSystemPromptText",

  // Prompt typos
  prompt: "promptFile or promptText",
  prompts: "promptFile",
  promptFiles: "promptFile",

  // Checkpointing typos
  trackedFiles: "checkpointedFiles",
  tracking: "checkpointedFiles",
  tracked: "checkpointedFiles",
  watchedFiles: "checkpointedFiles",
  fileTracking: "checkpointedFiles",

  // Rig typos
  rig: "rigSetup",
  setup: "rigSetup",
  preSetup: "rigSetup",

  // Archive typos
  archiveRigs: "archiveOnSuccess",
  rigTeardown: "archiveOnSuccess",
  teardown: "archiveOnSuccess",
  archive: "archiveOnSuccess",
  cleanup: "archiveOnSuccess",
  archiveRig: "archiveOnSuccess",
  archiving: "archiveOnSuccess",
  archives: "archiveOnSuccess",

  // Other typos
  environment: "env",
  envVars: "env",
  outputs: "outputFiles",
  output: "outputFiles",
  continuation: "continuationMode",
  mode: "continuationMode",

  // Budget typos
  costLimit: "budget.maxDollars",
  maxBudget: "budget.maxDollars",
  maxCost: "budget.maxDollars",
  maxDollars: "budget.maxDollars",
  maxDuration: "budget.maxTimeSeconds",
  maxDurationSeconds: "budget.maxTimeSeconds",
  maxTimeSeconds: "budget.maxTimeSeconds",
  timeLimit: "budget.maxTimeSeconds",
  maxTokens: "budget.maxOutputTokens",
  maxOutputTokens: "budget.maxOutputTokens",
  tokenLimit: "budget.maxOutputTokens",
};

// -------------
// Error Formatting
// -------------

/**
 * Format Zod validation errors into a user-friendly message.
 * Provides context about which codon has the error and what field is affected.
 *
 * Handles both:
 * - Direct codon array validation (path: [0, "field"])
 * - Hank file validation (path: ["hank", 0, "field"])
 */
function formatZodErrors(error: z.ZodError, rawConfig: unknown): string {
  const errors: string[] = [];

  for (const issue of error.issues) {
    // Clone the path to avoid mutation
    let adjustedPath = [...issue.path];
    let errorMsg = "";

    // Handle paths that start with "hank" (from hankFileSchema)
    // Convert ["hank", 0, "field"] to [0, "field"] and extract the hank array
    let hankArray: unknown[] | null = null;
    if (adjustedPath[0] === "hank") {
      const hankFile = rawConfig as { hank?: unknown[] };
      if (hankFile?.hank && Array.isArray(hankFile.hank)) {
        hankArray = hankFile.hank;
      }
      adjustedPath = adjustedPath.slice(1); // Remove "hank" prefix
    } else if (Array.isArray(rawConfig)) {
      hankArray = rawConfig;
    }

    // Determine if this is a codon-level error
    if (adjustedPath[0] === undefined && issue.code === "too_small") {
      errorMsg = `  - ${issue.message}`;
    } else if (typeof adjustedPath[0] === "number") {
      // This is an error in a specific codon/loop
      const codonIndex = adjustedPath[0];
      const codonData = hankArray ? hankArray[codonIndex] : null;
      const codonId = (codonData as Record<string, unknown>)?.id || `index ${codonIndex}`;
      const codonName = (codonData as Record<string, unknown>)?.name || "unnamed";
      const isLoop = (codonData as Record<string, unknown>)?.type === "loop";
      const itemType = isLoop ? "Loop" : "Codon";

      if (isLoop && adjustedPath[1] === "codons" && typeof adjustedPath[2] === "number") {
        const nestedIndex = adjustedPath[2];
        const nestedCodons = (codonData as Record<string, unknown>)?.codons;
        const nestedData = Array.isArray(nestedCodons)
          ? (nestedCodons[nestedIndex] as Record<string, unknown> | undefined)
          : undefined;
        const nestedId = nestedData?.id || `index ${nestedIndex}`;
        const nestedName = nestedData?.name || "unnamed";

        if (adjustedPath.length === 3) {
          errorMsg = `  - ${itemType} "${codonName}" (${codonId}) -> Codon "${nestedName}" (${nestedId}): ${issue.message}`;
        } else {
          const fieldPath = adjustedPath.slice(3).join(".");
          errorMsg = `  - ${itemType} "${codonName}" (${codonId}) -> Codon "${nestedName}" (${nestedId}) - ${fieldPath}: ${issue.message}`;
        }
      } else if (adjustedPath.length === 1) {
        // Top-level codon/loop error
        errorMsg = `  - ${itemType} "${codonName}" (${codonId}): ${issue.message}`;
      } else {
        // Field-specific error
        const fieldPath = adjustedPath.slice(1).join(".");
        errorMsg = `  - ${itemType} "${codonName}" (${codonId}) - ${fieldPath}: ${issue.message}`;
      }
    } else if (issue.code === "unrecognized_keys") {
      // Handle unrecognized keys specially
      const keys = (issue as z.ZodIssue & { keys?: string[] }).keys?.join(", ");
      const codonIndex = typeof adjustedPath[0] === "number" ? adjustedPath[0] : undefined;
      const codonData = codonIndex !== undefined && hankArray ? hankArray[codonIndex] : null;
      const codonId =
        (codonData as Record<string, unknown>)?.id ||
        (codonIndex !== undefined ? `index ${codonIndex}` : "");
      const codonName = (codonData as Record<string, unknown>)?.name || "unnamed";

      if (codonIndex !== undefined) {
        const isLoop = (codonData as Record<string, unknown>)?.type === "loop";
        const itemType = isLoop ? "Loop" : "Codon";
        const validFields = isLoop ? VALID_LOOP_FIELDS.join(", ") : VALID_CODON_FIELDS.join(", ");
        errorMsg = `  - ${itemType} "${codonName}" (${codonId}) has unrecognized field(s): ${keys}. Fix: Remove these fields or check for typos. Valid fields are: ${validFields}.`;
      } else {
        // Root-level unrecognized key — check if it's a codon field that was misplaced
        const unrecognizedKeys = (issue as z.ZodIssue & { keys?: string[] }).keys || [];
        const codonFieldHints = unrecognizedKeys.filter((k) =>
          VALID_CODON_FIELDS.includes(k as (typeof VALID_CODON_FIELDS)[number]),
        );
        if (codonFieldHints.length > 0) {
          errorMsg = `  - Unrecognized field(s) at hank root: ${keys}. "${codonFieldHints.join('", "')}" is a per-codon field — move it inside a codon in the "hank" array.`;
        } else {
          const validRootFields =
            "$schema, meta, overrides, requirements, globalSystemPromptFile, globalSystemPromptText, hank";
          errorMsg = `  - Unrecognized field(s) at hank root: ${keys}. Valid root fields are: ${validRootFields}.`;
        }
      }
    } else {
      // Generic error
      const fieldPath = issue.path.join(".");
      errorMsg = `  - ${fieldPath || "Configuration"}: ${issue.message}`;
    }

    errors.push(errorMsg);
  }

  return errors.join("\n");
}

// -------------
// Configuration Schema
// -------------

const shellCommandWorkingDirectory = ["project"] as const;

// when running rig setup commands, it's useful to have "lastCopied" option
// to coordinate with copy commands
const rigSetupCommandWorkingDirectory = [...shellCommandWorkingDirectory, "lastCopied"] as const;

export const shellCommandSchema = z.object({
  type: z.literal("command").describe("Type of setup operation"),
  command: z.object({
    run: z.string().min(1, "Command cannot be empty").describe("Shell command to execute"),
    workingDirectory: z
      .enum(shellCommandWorkingDirectory)
      .optional()
      .default("project")
      .describe("Working directory for command execution (default: 'project')"),
  }),
});

export const rigShellCommandSchema = shellCommandSchema.extend({
  command: shellCommandSchema.shape.command.extend({
    workingDirectory: z
      .enum(rigSetupCommandWorkingDirectory)
      .optional()
      .default("project")
      .describe("Working directory for command execution (default: 'project')"),
  }),
});

export const rigSetupItemSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("copy").describe("Type of setup operation"),
    copy: z.object({
      from: refStringSchema("copy.from").describe(
        "Source path, relative to the hank directory and inside it, using '/' separators; absolute paths, '..' escapes, and symlinks are rejected.",
      ),
      to: z
        .string()
        .min(1, "Target path cannot be empty")
        .describe(
          "Target path relative to projectPath (parent directory must exist). Always specifies the full target path including name. Examples: from: 'templates/foo', to: 'src/foo' → copies directory foo to src/foo; from: 'templates/foo', to: 'src/bar' → copies directory foo as src/bar; from: 'templates/config.json', to: 'src/config.json' → copies file; from: 'templates/config.json', to: 'src/settings.json' → copies file with rename",
        ),
    }),
    allowFailure: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "If true, failure of this operation won't fail the codon (default: false). Recommended for rig setup in loop codons where operations might fail in some iterations (e.g., copying files that don't exist yet).",
      ),
  }),
  rigShellCommandSchema.extend({
    allowFailure: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "If true, failure of this operation won't fail the codon (default: false). Recommended for rig setup in loop codons where operations might fail in some iterations (e.g., running commands that might not succeed initially).",
      ),
  }),
]);

// Output copy item schema (array of these under codon.outputFiles)
const codonOutputItemSchema = z
  .object({
    copy: z
      .array(z.string())
      .min(1, "The 'copy' array cannot be empty.")
      .describe("Glob patterns to copy from execution directory to output directory"),
    beforeCopy: z
      .array(shellCommandSchema)
      .optional()
      .describe("Optional commands to run before copying (run in executionPath)"),
  })
  .strict();

const codonOutputSchema = z.array(codonOutputItemSchema).optional();

// -------------
// Loop Termination Conditions
// -------------

/**
 * Loop termination conditions define when a loop should stop iterating.
 * - iterationLimit: Stop after a fixed number of iterations
 * - contextExceeded: Stop when Claude signals context exhaustion
 */
export const loopTerminationSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("iterationLimit"),
    limit: z.number().int().min(1, "Iteration limit must be at least 1"),
  }),
  z.object({
    type: z.literal("contextExceeded"),
  }),
]);

// -------------
// Model Validation Helpers
// -------------

/**
 * Reusable model validation refinement: a codon model spelling the model
 * pre-pass confirmed (spec 72; Models.load ran stages 0–3 before any config
 * was parsed). Returns true if model is valid or undefined.
 */
function modelValidationRefinement(model: string | undefined): boolean {
  if (!model) return true;
  return Models.current().check(model, "codon").ok;
}

/**
 * A rejected model's message, headed by what is wrong: the spelling ("Invalid
 * model"), or running it here ("Can't run": no credentials, the harness
 * unreachable or unavailable), so a sign-in problem never reads as a typo.
 */
function modelIssueMessage(model: string, result: ModelCheck): string {
  if (result.ok) return `Invalid model '${model}'`;
  const cannotRun =
    result.kind === "no-credentials" ||
    result.kind === "unreachable" ||
    result.kind === "harness-unavailable";
  return `${cannotRun ? "Can't run" : "Invalid model"} '${model}': ${result.message}`;
}

/**
 * Reusable model validation error message generator.
 * Used in Zod refinements to provide consistent error messages.
 */
function modelValidationError(model: string | undefined) {
  if (!model) throw new Error("Unreachable");
  return {
    message: modelIssueMessage(model, Models.current().check(model, "codon")),
    path: ["model"],
  };
}

// -------------
// Reusable Budget Schemas
// -------------

/**
 * Reusable Zod schemas for container-level budget blocks (used by hank overrides and loops).
 */
const allocationModeSchema = z
  .enum(["shared", "proportional", "proportional-strict"])
  .default("shared")
  .optional()
  .describe(
    "How the dollar budget is distributed among children. " +
      "'shared': first-past-the-post (default). " +
      "'proportional': pre-allocate shares, unspent flows back. " +
      "'proportional-strict': pre-allocate shares, unspent evaporates.",
  );

const budgetSharesSchema = z
  .record(z.string(), z.number().gt(0).lte(1))
  .optional()
  .describe("Map of child codon/loop ID to fraction (0-1) of the budget.");

const containerBudgetSchema = z
  .object({
    maxDollars: z.number().positive().optional().describe("Total cost budget in USD."),
    maxTimeSeconds: z.number().positive().optional().describe("Wall-clock time limit in seconds."),
    allocation: allocationModeSchema,
    shares: budgetSharesSchema,
    onExceeded: z
      .enum(["complete", "fail"])
      .optional()
      .describe(
        "What happens when budget is exceeded. 'complete' = graceful completion (default). 'fail' = codon failure, triggers onFailure policy.",
      ),
  })
  .strict();

/**
 * Refinement helpers for container-level budget validation.
 */
function budgetSharesRequiresProportional(budget?: {
  shares?: Record<string, number>;
  allocation?: string;
}): boolean {
  if (budget?.shares && (!budget?.allocation || budget.allocation === "shared")) {
    return false;
  }
  return true;
}

function budgetProportionalRequiresMaxDollars(budget?: {
  allocation?: string;
  maxDollars?: number;
}): boolean {
  if (budget?.allocation && budget.allocation !== "shared" && !budget?.maxDollars) {
    return false;
  }
  return true;
}

function budgetSharesSumValid(budget?: { shares?: Record<string, number> }): boolean {
  if (budget?.shares) {
    const sum = Object.values(budget.shares).reduce((a, b) => a + b, 0);
    return sum <= 1.0;
  }
  return true;
}

const BUDGET_SHARES_REQUIRES_PROPORTIONAL_MSG =
  "budget.shares requires allocation mode 'proportional' or 'proportional-strict'. " +
  "Fix: Set budget.allocation to 'proportional' or 'proportional-strict'.";

const BUDGET_PROPORTIONAL_REQUIRES_MAX_DOLLARS_MSG =
  "Proportional allocation requires budget.maxDollars. " +
  "Fix: Set budget.maxDollars to a positive number.";

const BUDGET_SHARES_SUM_MSG =
  "budget.shares values must sum to at most 1.0. " +
  "Fix: Reduce share fractions so their total does not exceed 100%.";

// -------------
// Budget Preflight Warnings
// -------------

type HankBudgetInput =
  | {
      maxDollars?: number;
      maxTimeSeconds?: number;
      allocation?: AllocationMode;
      shares?: Record<string, number>;
      onExceeded?: OnExceededPolicy;
    }
  | undefined;

/**
 * A model's price status for budgets: the catalog's verdict when the record
 * carries provenance, else derived from the listed cost (records built
 * without the catalog, e.g. in tests).
 */
function budgetPriceStatus(model: ModelInfo): PriceStatus {
  if (model.provenance) return model.provenance.priceStatus;
  const cost = model.cost;
  if (!cost || (cost.input === undefined && cost.output === undefined)) return "unknown";
  return (cost.input ?? 0) === 0 && (cost.output ?? 0) === 0 ? "zero" : "known";
}

/**
 * Every codon (loop children included) that any dollar budget applies to:
 * its own, its loop's, the hank's, or the run-wide ceiling from the runtime
 * config or CLI.
 */
function codonsUnderDollarBudget(
  hankBudget: HankBudgetInput,
  codons: CodonConfig[],
  options: { ceilingMaxDollars?: number } = {},
): Codon[] {
  const global = hankBudget?.maxDollars !== undefined || options.ceilingMaxDollars !== undefined;
  return codons.flatMap((config) =>
    config.type === "loop"
      ? config.codons.filter(
          (codon) =>
            global ||
            config.budget?.maxDollars !== undefined ||
            codon.budget?.maxDollars !== undefined,
        )
      : global || config.budget?.maxDollars !== undefined
        ? [config]
        : [],
  );
}

/**
 * W11: Plain ACP doors (non-Claude-Code custom harnesses) report usage only
 * when a codon finishes, not mid-codon. Warn when a dollar or token budget
 * applies to one so operators know it won't stop mid-codon on overbudget.
 */
function plainAcpBudgetWarnings(
  hankBudget: HankBudgetInput,
  codons: CodonConfig[],
  options: { ceilingMaxDollars?: number } = {},
): string[] {
  const dollarCapped = new Set(
    codonsUnderDollarBudget(hankBudget, codons, options).map((codon) => codon.id),
  );
  const allCodons = codons.flatMap((config) => (config.type === "loop" ? config.codons : [config]));
  const warnings: string[] = [];
  for (const codon of allCodons) {
    if (!codon.harness || !isCodonUnderUsageCap(codon, dollarCapped)) continue;
    const door = doorFor(codon.harness);
    if (!door || door.rawMessages) continue;
    warnings.push(
      `Budget: '${codon.id}' runs on ACP harness '${door.id}', which reports usage only when a ` +
        "codon finishes — it will not be stopped mid-codon if it goes over budget, though loops, " +
        "extensions, and subsequent codons still check the reported cost at codon boundaries.",
    );
  }
  return warnings;
}

function isCodonUnderUsageCap(codon: Codon, dollarCapped: ReadonlySet<string>): boolean {
  if (dollarCapped.has(codon.id)) return true;
  const budget = codon.budget;
  return (
    budget !== undefined &&
    (budget.maxOutputTokens !== undefined || budget.maxContextTokens !== undefined)
  );
}

/**
 * Compute non-blocking budget warnings for valid-but-suspicious configurations.
 * These warn about things like codon caps that can never be reached, loop budgets
 * that exceed their allocation, and unallocated budget fractions.
 */
export function computeBudgetWarnings(
  hankBudget: HankBudgetInput,
  codons: CodonConfig[],
  options: { ceilingMaxDollars?: number } = {},
): string[] {
  const warnings: string[] = [];

  // W1 & W2: Codon/loop cap exceeds proportional allocation (requires hank budget)
  if (
    hankBudget?.maxDollars &&
    hankBudget?.shares &&
    (hankBudget.allocation === "proportional" || hankBudget.allocation === "proportional-strict")
  ) {
    for (const config of codons) {
      const share = hankBudget.shares[config.id];
      if (share === undefined) continue;
      const allocation = share * hankBudget.maxDollars;
      const configMaxDollars =
        config.type === "loop" ? config.budget?.maxDollars : config.budget?.maxDollars;
      if (configMaxDollars !== undefined && configMaxDollars > allocation) {
        warnings.push(
          `Budget: '${config.id}' has maxDollars $${configMaxDollars.toFixed(2)} but its proportional allocation is only $${allocation.toFixed(2)} (${(share * 100).toFixed(0)}% of $${hankBudget.maxDollars.toFixed(2)}). The cap will never be reached.`,
        );
      }
    }
  }

  // W3: Unallocated budget
  if (hankBudget?.shares && hankBudget.maxDollars) {
    const totalShared = Object.values(hankBudget.shares).reduce((a, b) => a + b, 0);
    if (totalShared < 1.0) {
      // Count top-level children that have neither a share nor an explicit maxDollars cap.
      // Must match runtime logic (budget.ts computeHankAllocationForLoop): codons with
      // explicit maxDollars are excluded from uniform remainder distribution.
      const unsharedCount = codons.filter((c) => {
        const hasShare = c.id in (hankBudget.shares ?? {});
        const hasExplicit = c.type !== "loop" ? c.budget?.maxDollars !== undefined : false;
        return !hasShare && !hasExplicit;
      }).length;
      if (unsharedCount === 0) {
        const unallocatedPct = ((1.0 - totalShared) * 100).toFixed(0);
        const unallocatedDollars = ((1.0 - totalShared) * hankBudget.maxDollars).toFixed(2);
        warnings.push(
          `Budget: Shares sum to ${(totalShared * 100).toFixed(0)}%, leaving ${unallocatedPct}% ($${unallocatedDollars}) unallocated with no unshared codons to absorb it.`,
        );
      }
    }
  }

  // W4: Loop-scoped warnings for loops with their own proportional budget
  for (const config of codons) {
    if (config.type !== "loop" || !config.budget) continue;
    const loopBudget = config.budget;
    if (
      !loopBudget.maxDollars ||
      !loopBudget.shares ||
      (loopBudget.allocation !== "proportional" && loopBudget.allocation !== "proportional-strict")
    ) {
      continue;
    }

    // W4a: Child cap exceeds loop allocation
    for (const codon of config.codons) {
      const share = loopBudget.shares[codon.id];
      if (share === undefined) continue;
      const allocation = share * loopBudget.maxDollars;
      if (codon.budget?.maxDollars !== undefined && codon.budget.maxDollars > allocation) {
        warnings.push(
          `Budget: '${codon.id}' (in loop '${config.id}') has maxDollars $${codon.budget.maxDollars.toFixed(2)} but its loop allocation is only $${allocation.toFixed(2)} (${(share * 100).toFixed(0)}% of $${loopBudget.maxDollars.toFixed(2)}). The cap will never be reached.`,
        );
      }
    }

    // W4b: Unallocated loop budget
    const totalShared = Object.values(loopBudget.shares).reduce((a, b) => a + b, 0);
    if (totalShared < 1.0) {
      const unsharedCount = config.codons.filter((c) => {
        const hasShare = c.id in (loopBudget.shares ?? {});
        const hasExplicit = c.budget?.maxDollars !== undefined;
        return !hasShare && !hasExplicit;
      }).length;
      if (unsharedCount === 0) {
        const unallocatedPct = ((1.0 - totalShared) * 100).toFixed(0);
        const unallocatedDollars = ((1.0 - totalShared) * loopBudget.maxDollars).toFixed(2);
        warnings.push(
          `Budget: Loop '${config.id}' shares sum to ${(totalShared * 100).toFixed(0)}%, leaving ${unallocatedPct}% ($${unallocatedDollars}) unallocated with no unshared codons to absorb it.`,
        );
      }
    }
  }

  // W5: exhaustWithPrompt + time budget may cause interruption
  for (const config of codons) {
    if (config.type === "loop") {
      for (const codon of config.codons) {
        if (codon.exhaustWithPrompt) {
          const hasTime =
            codon.budget?.maxTimeSeconds !== undefined ||
            config.budget?.maxTimeSeconds !== undefined ||
            hankBudget?.maxTimeSeconds !== undefined;
          if (hasTime) {
            warnings.push(
              `Budget: '${codon.id}' has exhaustWithPrompt but is subject to a time budget. ` +
                `Time enforcement may interrupt the exhaust prompt before it completes.`,
            );
          }
        }
      }
    } else if (config.exhaustWithPrompt) {
      const hasTime =
        config.budget?.maxTimeSeconds !== undefined || hankBudget?.maxTimeSeconds !== undefined;
      if (hasTime) {
        warnings.push(
          `Budget: '${config.id}' has exhaustWithPrompt but is subject to a time budget. ` +
            `Time enforcement may interrupt the exhaust prompt before it completes.`,
        );
      }
    }
  }

  // W6: A dollar budget over a model whose price is unknown or listed as $0.
  // Under the default unpricedModels policy an unknown price is counted at the
  // catalog's flagged ceiling estimate; without an estimate it counts as $0.
  for (const codon of codonsUnderDollarBudget(hankBudget, codons, options)) {
    const model = codon.model;
    const status = budgetPriceStatus(model);
    const budgetCost = model.provenance?.budgetCost;
    if (status === "unknown") {
      warnings.push(
        budgetCost
          ? `Budget: '${codon.id}' is subject to a dollar budget but no catalog source prices ` +
              `model '${model.providerId}/${model.modelId}'; its tokens count at a ceiling ` +
              `estimate of $${budgetCost.input}/$${budgetCost.output} per M ` +
              `(${model.provenance?.budgetCostBasis ?? "estimate"}).`
          : `Budget: '${codon.id}' is subject to a dollar budget but model ` +
              `'${model.providerId}/${model.modelId}' has no pricing data and no estimate; ` +
              "its cost counts as $0. Declare its price in a 'models' block.",
      );
    } else if (status === "zero") {
      warnings.push(
        `Budget: '${codon.id}' is subject to a dollar budget but model ` +
          `'${model.providerId}/${model.modelId}' is listed at $0 per token, so the budget ` +
          "cannot bind on it. If it is not free, declare its price in a 'models' block.",
      );
    }
  }

  // W7: Zero effective budget at startup (codon has no share in proportional mode)
  if (
    hankBudget?.maxDollars &&
    hankBudget.shares &&
    (hankBudget.allocation === "proportional" || hankBudget.allocation === "proportional-strict")
  ) {
    const totalShared = Object.values(hankBudget.shares).reduce((a, b) => a + b, 0);
    for (const config of codons) {
      if (config.type === "loop") continue;
      const hasShare = config.id in hankBudget.shares;
      const hasExplicit = config.budget?.maxDollars !== undefined;
      if (!hasShare && !hasExplicit && totalShared >= 1.0) {
        warnings.push(
          `Budget: '${config.id}' has no share and shares sum to 100%. It will start with $0 budget and immediately exceed.`,
        );
      }
    }
  }

  // W8: onExceeded: "fail" + onFailure: "retry" can cause costly retry loops
  for (const config of codons) {
    if (config.type === "loop") {
      for (const codon of config.codons) {
        const exceededPolicy = codon.budget?.onExceeded ?? hankBudget?.onExceeded ?? "complete";
        if (exceededPolicy === "fail" && codon.onFailure === "retry") {
          warnings.push(
            `Budget: '${codon.id}' has onExceeded: "fail" and onFailure: "retry". Budget-exceeded retries will likely fail again with the same budget.`,
          );
        }
      }
    } else {
      const exceededPolicy = config.budget?.onExceeded ?? hankBudget?.onExceeded ?? "complete";
      if (exceededPolicy === "fail" && config.onFailure === "retry") {
        warnings.push(
          `Budget: '${config.id}' has onExceeded: "fail" and onFailure: "retry". Budget-exceeded retries will likely fail again with the same budget.`,
        );
      }
    }
  }

  // W9: Fail-policy codon late in shared pool (earlier codons can starve it)
  if (hankBudget?.maxDollars && (!hankBudget.allocation || hankBudget.allocation === "shared")) {
    let seenNonFirst = false;
    for (const config of codons) {
      const exceededPolicy =
        config.type === "loop"
          ? (config.budget?.onExceeded ?? hankBudget?.onExceeded ?? "complete")
          : (config.budget?.onExceeded ?? hankBudget?.onExceeded ?? "complete");
      if (seenNonFirst && exceededPolicy === "fail") {
        warnings.push(
          `Budget: '${config.id}' has onExceeded: "fail" but is not first in a shared pool. Earlier codons may exhaust the budget before it runs.`,
        );
      }
      seenNonFirst = true;
    }
  }

  // W10: Codon time cap > loop time cap (unreachable)
  for (const config of codons) {
    if (config.type !== "loop" || !config.budget?.maxTimeSeconds) continue;
    const loopTime = config.budget.maxTimeSeconds;
    for (const codon of config.codons) {
      if (codon.budget?.maxTimeSeconds !== undefined && codon.budget.maxTimeSeconds > loopTime) {
        warnings.push(
          `Budget: '${codon.id}' (in loop '${config.id}') has maxTimeSeconds ${codon.budget.maxTimeSeconds}s but loop limit is ${loopTime}s. The codon cap will never be reached.`,
        );
      }
    }
  }

  warnings.push(...plainAcpBudgetWarnings(hankBudget, codons, options));

  return warnings;
}

// -------------
// Codon and Loop Schemas
// -------------

/**
 * A harness id: `pi`, `omp`, `claude-code`, or a custom harness hankweave.json
 * declares. The grammar is checked here; whether the id names a harness this
 * run has is the model check's (server/llm/models.ts) and `--validate`'s.
 */
const harnessIdSchema = z
  .string()
  .regex(
    HARNESS_ID_PATTERN,
    "A harness id is lowercase letters, digits and hyphens, e.g. 'pi', 'omp' or 'claude-code'",
  );

/**
 * Base codon object schema (before refinements).
 * The type field is optional and defaults to "codon".
 *
 * Adding a path-valued field? See the checklist at hankFileSchema — new
 * file refs have three consumers (loader, pack walker, drift canary) that
 * must agree.
 */
export const codonObjectSchema = z.object({
  type: z
    .literal("codon")
    .optional()
    .default("codon")
    .describe("Type discriminator - optional, defaults to 'codon'"),
  id: z
    .string()
    .min(
      1,
      "Codon ID cannot be empty. This uniquely identifies your codon (e.g., 'codon-1', 'analysis'). Fix: Add a unique id field.",
    )
    .describe("Unique identifier for this codon (e.g., 'codon-1', 'data-analysis')"),
  name: z
    .string()
    .min(
      1,
      "Codon name cannot be empty. This is the human-readable name shown in the UI. Fix: Add a descriptive name field.",
    )
    .describe("Human-readable name displayed in UI and logs"),
  promptFile: refFieldSchema("promptFile")
    .optional()
    .describe(
      "Path to a file containing the prompt (mutually exclusive with promptText). Must be a relative path inside the hank directory using '/' separators; absolute paths, '..' escapes, and symlinks are rejected.",
    ),
  promptText: z
    .string()
    .optional()
    .describe("Inline prompt text (mutually exclusive with promptFile)"),
  appendSystemPromptFile: refFieldSchema("appendSystemPromptFile")
    .optional()
    .describe(
      "Path to a file containing system prompt to append (mutually exclusive with appendSystemPromptText). Must be a relative path inside the hank directory using '/' separators; absolute paths, '..' escapes, and symlinks are rejected.",
    ),
  appendSystemPromptText: z
    .string()
    .optional()
    .describe(
      "Inline system prompt text to append (mutually exclusive with appendSystemPromptFile)",
    ),
  model: z
    .string()
    .min(1, "Model cannot be empty")
    .describe(
      "Model for this codon, as '<provider>/<model>' exactly as the harness that runs it knows it ('anthropic/claude-sonnet-5-5', 'openai-codex/gpt-5.6-sol', 'openrouter/moonshotai/kimi-k3'), or 'pi/<provider>/<model>' to run it through Pi. Case-sensitive; no shortcuts. A model is accepted once its harness confirms it can run it; anything else fails validation with ids to use instead.",
    ),
  harness: harnessIdSchema
    .optional()
    .describe(
      "Harness this codon runs on: 'pi' (the default), 'omp', 'claude-code' (Claude Code over ACP; install it with `hankweave harness add claude-code`), or a harness hankweave.json declares. Overrides its loop's and the hank's `harness`; --harness, HANKWEAVE_RUNTIME_HARNESS and hankweave.json `harness` override it. Without any, codons run on pi, or on omp when HANKWEAVE_OMP is set.",
    ),
  continuationMode: z
    .enum(["fresh", "continue-previous"], {
      errorMap: () => ({
        message:
          "continuationMode must be either 'fresh' or 'continue-previous'. This controls whether to start a new conversation or continue from the previous codon. Fix: Add continuationMode field with either 'fresh' (new conversation) or 'continue-previous' (maintain context).",
      }),
    })
    .describe(
      "How this codon should handle continuation from previous codons. 'fresh': Start a new session (default for most cases). 'continue-previous': Continue from the previous codon's session, maintaining context and conversation history. The previous codon must have completed successfully.",
    ),
  rigSetup: z
    .array(rigSetupItemSchema)
    .optional()
    .describe(
      "Rig setup operations to run before codon starts. Each operation must complete successfully for codon to start.",
    ),
  description: z
    .string()
    .optional()
    .describe("Optional description shown to users about what this codon does"),
  checkpointedFiles: z
    .array(z.string())
    .optional()
    .describe(
      "Glob patterns (or file/directory names — a directory resolves to its contents) for files to checkpoint during codon execution. These files will be: watched for changes and streamed to the client, tracked in the git-based checkpoint system, and resolved with git's own gitignore handling (rules re-read live, so a .gitignore written mid-run takes effect).",
    ),
  env: z
    .record(z.string())
    .optional()
    .describe("Optional environment variables to set for the Claude process"),
  outputFiles: codonOutputSchema.describe(
    "Optional output copy steps to run after codon completion: files to copy out from a completed codon, with optional pre-copy commands.",
  ),
  sentinels: z
    .array(codonSentinelEntrySchema)
    .optional()
    .describe(
      "Sentinels to run during this codon. Sentinels are parallel observation agents that process the event stream. Each entry is a wrapper object with sentinelConfig (portable sentinel configuration, file or inline) and settings (codon-specific settings like output paths and load requirements). This wrapper pattern keeps sentinel configs reusable across codons.",
    ),
  archiveOnSuccess: z
    .array(
      z
        .string()
        .min(1, "Archive path cannot be empty")
        .refine((p) => !p.includes(".."), {
          message: "Archive path cannot contain parent traversal (..)",
        })
        .refine((p) => !p.startsWith("/"), {
          message: "Archive path must be relative, not absolute",
        }),
    )
    .optional()
    .describe(
      "Paths to archive after successful completion. These files/directories are moved to rigArchive/ after the codon completes successfully. Paths are relative to the agent workspace (agentRoot/). Archived files can be restored during rollback.",
    ),
  onFailure: z
    .enum(["abort", "retry", "ignore"])
    .optional()
    .describe(
      "How to handle codon failure. 'abort' (default): Use existing failure behavior (server stays active for retriable errors, shuts down for non-retriable). " +
        "'retry': Automatically retry up to maxAttempts times if the error is retriable. " +
        "'ignore': Record the failure but continue to the next codon.",
    ),
  retryConfig: z
    .object({
      maxAttempts: z
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .default(3)
        .describe("Maximum number of retry attempts (1-10, default: 3)"),
      delayMs: z
        .number()
        .int()
        .min(0)
        .max(60000)
        .optional()
        .default(1000)
        .describe(
          "Base delay before the first retry, in milliseconds (0-60000, default: 1000). " +
            "Subsequent retries back off exponentially (delayMs * 2^attempts), capped by maxDelayMs.",
        ),
      maxDelayMs: z
        .number()
        .int()
        .min(0)
        .max(600000)
        .optional()
        .default(60000)
        .describe(
          "Upper bound on any single retry wait, in milliseconds (0-600000, default: 60000). " +
            "Caps both the exponential backoff and a provider-supplied Retry-After.",
        ),
    })
    .optional()
    .describe(
      "Configuration for retry behavior. Only used when onFailure is 'retry'. " +
        "Delays grow exponentially from delayMs and are capped at maxDelayMs; when the " +
        "provider supplies a Retry-After hint, that value is used instead of the computed backoff. " +
        "Note: Retry counters are in-memory only - if the server restarts mid-retry, " +
        "the counter is lost and the codon remains failed. Users can manually retry via checkpoint restore.",
    ),
  exhaustWithPrompt: z
    .string()
    .optional()
    .describe(
      "Prompt to send when extending codon until context exhaustion. When set, the codon will automatically continue with this prompt after each successful completion until context is exhausted.",
    ),
  maxExtensions: z
    .number()
    .int()
    .positive()
    .default(100)
    .describe(
      "Maximum number of extensions before forcing completion. Default: 100. Safety valve to prevent infinite extension loops.",
    ),
  autoCompact: z
    .boolean()
    .optional()
    .describe(
      "Whether the harness may auto-compact (summarize/trim) the session when the context window fills. " +
        "Default: false — compaction is disabled, the provider's context-overflow error surfaces instead, " +
        "plain codons fail at the window, and 'terminateOn: contextExceeded' loops terminate on the real boundary. " +
        "Set true to absorb the boundary: the harness compacts, emits a compact_boundary event (which is the " +
        "contextExceeded signal), and work continues on the compacted session.",
    ),
  shimIdleTimeout: z
    .number()
    .int()
    .positive()
    .max(
      SHIM_IDLE_TIMEOUT_MAX_SECONDS,
      `shimIdleTimeout must be at most ${SHIM_IDLE_TIMEOUT_MAX_SECONDS} (${SHIM_IDLE_TIMEOUT_MAX_MINUTES} minutes)`,
    )
    .optional()
    .describe(
      "Max seconds between agent events before the session aborts (idle timeout). " +
        "Overrides hank-level and runtime defaults. If unset, falls back to hank override, runtime config, " +
        "or the built-in default (120s for every provider; while a tool call is in flight the floor is 300s). " +
        "An idle-timeout abort is a retriable failure, so onFailure: 'retry' applies.",
    ),
  budget: z
    .object({
      maxDollars: z
        .number()
        .positive()
        .optional()
        .describe("Max cost in USD. Execution stopped when exceeded."),
      maxTimeSeconds: z.number().positive().optional().describe("Max wall-clock time in seconds."),
      maxOutputTokens: z.number().int().positive().optional().describe("Max output tokens."),
      maxContextTokens: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Max context window tokens (high-water mark of input+output per turn). " +
            "Useful for capping context growth independent of cost.",
        ),
      onExceeded: z
        .enum(["complete", "fail"])
        .optional()
        .describe("Override hank-level onExceeded for this codon."),
    })
    .strict()
    .optional(),
});

/**
 * Single codon schema with refinements and model resolution.
 * Represents one executable codon.
 *
 * NOTE: This schema TRANSFORMS the model field from string to ModelInfo object.
 * This is different from config schemas (hankRecommendationsSchema, runtimeConfigSchema)
 * which keep model as string to allow for config layer merging.
 */
export const codonSchema = codonObjectSchema
  .strict()
  .refine((data) => data.promptFile || data.promptText, {
    message:
      "Either promptFile or promptText must be provided. The prompt tells Claude what to do in this codon. Fix: Add either promptFile (path to .md file) or promptText (inline prompt string).",
  })
  .refine((data) => !(data.appendSystemPromptFile && data.appendSystemPromptText), {
    message:
      "Cannot specify both appendSystemPromptFile and appendSystemPromptText. Use one or the other to add system-level instructions. Fix: Remove one of these fields.",
  })
  .refine(
    (data) => {
      // retryConfig only makes sense with onFailure: "retry"
      if (data.retryConfig && data.onFailure !== "retry") {
        return false;
      }
      return true;
    },
    {
      message:
        "retryConfig can only be used when onFailure is 'retry'. Fix: Either set onFailure to 'retry' or remove the retryConfig field.",
    },
  )
  .transform((codon, ctx) => {
    // The model is checked with the harness the codon runs on: its explicit
    // one (loadHankFile wrote in the effective override/loop/hank choice),
    // else the run's default, which the model module knows.
    const result = Models.current().check(codon.model, "codon", codon.harness);

    if (!result.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: modelIssueMessage(codon.model, result),
        path: ["model"],
      });
      return z.NEVER;
    }

    // Replace model string with ModelInfo object
    // This transformation is specific to codons - config schemas keep model as string
    return {
      ...codon,
      model: result.model,
    };
  });

/**
 * Loop schema - contains multiple codons that repeat.
 * Only allows Codon children (no nested loops in v1).
 *
 * Note: We use a forward reference approach here to prevent circular dependencies.
 * The codons array will be validated after the discriminated union is parsed.
 */
export const loopSchema = z.object({
  type: z.literal("loop").describe("Type discriminator - required for loops"),
  id: z
    .string()
    .min(
      1,
      "Loop ID cannot be empty. This uniquely identifies your loop (e.g., 'iterative-development'). Fix: Add a unique id field.",
    )
    .describe("Unique identifier for this loop (e.g., 'iterative-development')"),
  name: z
    .string()
    .min(
      1,
      "Loop name cannot be empty. This is the human-readable name shown in the UI. Fix: Add a descriptive name field.",
    )
    .describe("Human-readable name displayed in UI and logs"),
  description: z
    .string()
    .optional()
    .describe("Optional description shown to users about what this loop does"),
  terminateOn: loopTerminationSchema.describe("Termination condition for the loop"),
  harness: harnessIdSchema
    .optional()
    .describe("Harness for this loop's codons that name none (see a codon's `harness`)."),
  codons: z
    .array(codonSchema)
    .min(1, "Loop must contain at least one codon. Fix: Add codons to the loop.")
    .describe(
      "Array of codons to execute in each iteration. Only Codon objects allowed (no nested loops).",
    ),
  budget: containerBudgetSchema.optional().describe("Budget scope for this loop."),
  archiveOnSuccess: z
    .array(
      z
        .string()
        .min(1, "Archive path cannot be empty")
        .refine((p) => !p.includes(".."), {
          message: "Archive path cannot contain parent traversal (..)",
        })
        .refine((p) => !p.startsWith("/"), {
          message: "Archive path must be relative, not absolute",
        }),
    )
    .optional()
    .describe(
      "Paths to archive when the loop terminates. These files/directories are moved to rigArchive/ after the loop completes all iterations. Executes once at the end, not per iteration. Paths are relative to the agent workspace (agentRoot/).",
    ),
});

const loopSchemaRefined = loopSchema
  .strict()
  .refine((loop) => budgetSharesRequiresProportional(loop.budget), {
    message: BUDGET_SHARES_REQUIRES_PROPORTIONAL_MSG,
  })
  .refine((loop) => budgetProportionalRequiresMaxDollars(loop.budget), {
    message: BUDGET_PROPORTIONAL_REQUIRES_MAX_DOLLARS_MSG,
  })
  .refine((loop) => budgetSharesSumValid(loop.budget), {
    message: BUDGET_SHARES_SUM_MSG,
  })
  .refine(
    (loop) => {
      const shares = loop.budget?.shares;
      if (!shares) return true;
      const childIds = new Set(loop.codons.map((c) => c.id));
      return Object.keys(shares).every((key) => childIds.has(key));
    },
    (loop) => {
      const shares = loop.budget?.shares;
      if (!shares) return { message: "" };
      const childIds = new Set(loop.codons.map((c) => c.id));
      const invalid = Object.keys(shares).filter((k) => !childIds.has(k));
      return {
        message: `budget.shares references unknown child IDs: ${invalid.join(", ")}. Valid IDs: ${[...childIds].join(", ")}`,
      };
    },
  );

/**
 * CodonConfig is a discriminated union of Codon and Loop.
 * Used in hank.json configuration.
 */
export const codonConfigSchema = z.union([
  codonSchema, // type: "codon" (or omitted, defaults to "codon")
  loopSchemaRefined, // type: "loop"
]);

// Note: codonConfigArraySchema is kept for backwards compatibility but
// hankFileSchema now uses codonConfigArraySchemaWithDetailedErrors for better errors
const _codonConfigArraySchema = z.array(codonConfigSchema).min(1, "At least one codon required");

// -------------
// Field Validation (Derived from Schemas)
// -------------

/**
 * Valid fields for codon objects - derived from codonObjectSchema.
 * This ensures the valid field list stays in sync with the schema automatically.
 */
export const VALID_CODON_FIELDS = Object.keys(codonObjectSchema.shape) as Array<
  keyof typeof codonObjectSchema.shape
>;

/**
 * Valid fields for loop objects - derived from loopSchema.
 * This ensures the valid field list stays in sync with the schema automatically.
 */
export const VALID_LOOP_FIELDS = Object.keys(loopSchema.shape) as Array<
  keyof typeof loopSchema.shape
>;

/**
 * Helper function to check for unrecognized fields and provide typo suggestions.
 * Returns an error message if unrecognized fields are found, or null if valid.
 */
function checkUnrecognizedFields(
  item: Record<string, unknown>,
  isLoop: boolean,
): Array<{
  field: string;
  suggestion: string | null;
  validFields: readonly string[];
}> {
  const validFields: readonly string[] = isLoop ? VALID_LOOP_FIELDS : VALID_CODON_FIELDS;
  const results: Array<{
    field: string;
    suggestion: string | null;
    validFields: readonly string[];
  }> = [];

  for (const key of Object.keys(item)) {
    if (!validFields.includes(key)) {
      const suggestion = FIELD_TYPO_MAP[key] || null;
      results.push({ field: key, suggestion, validFields });
    }
  }

  return results;
}

/**
 * Schema for the hank array that validates each item individually.
 *
 * This provides much better error messages than z.union() by:
 * 1. Detecting item type and using the correct schema
 * 2. Catching unrecognized keys with typo suggestions
 * 3. Providing codon-specific context in errors
 *
 * The key insight is that z.union() gives generic "Invalid input" errors when
 * neither branch matches (e.g., when a codon has an unrecognized field).
 * By validating each item individually, we can provide detailed errors.
 */
const codonConfigArraySchemaWithDetailedErrors = z
  .array(z.unknown())
  .min(1, "At least one codon required")
  .superRefine((items, ctx) => {
    for (const [index, item] of items.entries()) {
      // Skip non-objects
      if (!item || typeof item !== "object") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index],
          message: `Item at index ${index} must be an object (codon or loop)`,
        });
        continue;
      }

      const itemObj = item as Record<string, unknown>;
      const itemType = itemObj.type;
      const isLoop = itemType === "loop";
      // Check for unrecognized fields FIRST with typo suggestions (top-level item)
      const unrecognizedChecks = checkUnrecognizedFields(itemObj, isLoop);
      for (const { field, suggestion, validFields } of unrecognizedChecks) {
        if (suggestion) {
          // Known typo - provide helpful suggestion
          // Don't include itemLabel here since formatZodErrors adds context
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [index, field],
            message: `Unknown field "${field}". Did you mean "${suggestion}"?`,
          });
        } else {
          // Unknown field - list valid options
          ctx.addIssue({
            code: z.ZodIssueCode.unrecognized_keys,
            keys: [field],
            path: [index],
            message: `Unrecognized field "${field}". Valid fields are: ${validFields.join(", ")}.`,
          });
        }
      }

      // If this is a loop, also check nested codons for unrecognized fields
      if (isLoop && Array.isArray(itemObj.codons)) {
        for (const [codonIndex, codon] of itemObj.codons.entries()) {
          if (!codon || typeof codon !== "object") {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [index, "codons", codonIndex],
              message: `Loop codon at index ${codonIndex} must be an object`,
            });
            continue;
          }

          const codonObj = codon as Record<string, unknown>;
          const nestedChecks = checkUnrecognizedFields(codonObj, false);
          for (const { field, suggestion, validFields } of nestedChecks) {
            if (suggestion) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: [index, "codons", codonIndex, field],
                message: `Unknown field "${field}". Did you mean "${suggestion}"?`,
              });
            } else {
              ctx.addIssue({
                code: z.ZodIssueCode.unrecognized_keys,
                keys: [field],
                path: [index, "codons", codonIndex],
                message: `Unrecognized field "${field}". Valid fields are: ${validFields.join(", ")}.`,
              });
            }
          }
        }
      }

      // Validate against the appropriate schema
      const schema = isLoop ? loopSchemaRefined : codonSchema;
      const result = schema.safeParse(item);

      if (!result.success) {
        // Forward each error with the correct path
        for (const issue of result.error.issues) {
          // Skip unrecognized_keys only for top-level items (already handled above)
          if (issue.code === "unrecognized_keys" && issue.path.length === 0) {
            continue;
          }

          ctx.addIssue({
            ...issue,
            path: [index, ...issue.path],
          });
        }
      }
    }
  })
  .transform((items) => {
    // After superRefine passes, re-validate and transform each item
    // This is needed because superRefine doesn't transform the data
    return items.map((item) => {
      const itemType = (item as Record<string, unknown>)?.type;
      if (itemType === "loop") {
        return loopSchemaRefined.parse(item);
      }
      return codonSchema.parse(item);
    });
  });

// -------------
// New Config System Schemas
// -------------

/**
 * Schema for hank metadata
 */
export const hankMetaSchema = z.object({
  name: z.string().min(1, "Hank name cannot be empty").describe("Human-readable name for the hank"),
  version: z
    .string()
    .min(1, "Hank version cannot be empty")
    .describe("Version number (e.g., '1.0.0')"),
  description: z.string().optional().describe("Optional description of what this hank does"),
  author: z.string().optional().describe("Optional author information"),
});

/**
 * Shared schema for sentinel system settings.
 * Used in both overrides and runtime config.
 */
const sentinelSettingsSchema = z
  .object({
    enablePersistence: z
      .boolean()
      .optional()
      .describe("Enable filesystem persistence for sentinel outputs"),
    healthCheckGracePeriodMs: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Grace period for sentinel health checks (milliseconds)"),
    waitForAllHealthChecks: z
      .boolean()
      .optional()
      .describe("Wait for all health checks before loading sentinels"),
  })
  .strict();

/**
 * Schema for architect's overrides
 *
 * NOTE: This schema keeps model as a STRING (does NOT transform to ModelInfo).
 * This allows overrides to be merged with other config layers during resolveSettings().
 * The model string is validated but not transformed, maintaining flexibility for config merging.
 */
export const hankOverridesSchema = z
  .object({
    model: z
      .string()
      .optional()
      .describe(
        "Model for every codon in this hank, replacing each codon's own model. Written like a codon's model: '<provider>/<model>', e.g. 'anthropic/claude-opus-5-5'.",
      ),
    dataHashTimeLimit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Override time limit for data hashing in milliseconds"),
    sentinel: sentinelSettingsSchema.optional().describe("Override sentinel system settings"),
    shimIdleTimeout: z
      .number()
      .int()
      .positive()
      .max(
        SHIM_IDLE_TIMEOUT_MAX_SECONDS,
        `shimIdleTimeout must be at most ${SHIM_IDLE_TIMEOUT_MAX_SECONDS} (${SHIM_IDLE_TIMEOUT_MAX_MINUTES} minutes)`,
      )
      .optional()
      .describe("Default shim idle timeout for all codons in this hank (seconds)"),
    budget: containerBudgetSchema.optional(),
  })
  .strict()
  .refine(
    (overrides) => modelValidationRefinement(overrides.model),
    (overrides) => modelValidationError(overrides.model),
  )
  .refine((o) => budgetSharesRequiresProportional(o.budget), {
    message: BUDGET_SHARES_REQUIRES_PROPORTIONAL_MSG,
  })
  .refine((o) => budgetProportionalRequiresMaxDollars(o.budget), {
    message: BUDGET_PROPORTIONAL_REQUIRES_MAX_DOLLARS_MSG,
  })
  .refine((o) => budgetSharesSumValid(o.budget), {
    message: BUDGET_SHARES_SUM_MSG,
  });

/**
 * Schema for hank requirements (things that must be true for hank to run).
 */
export const hankRequirementsSchema = z.object({
  env: z
    .array(
      z
        .string()
        .transform((s) => s.trim()) // Handle accidental whitespace in var names
        .refine((s) => s.length > 0, {
          message: "Environment variable name cannot be empty",
        }),
    )
    .optional()
    .describe("Environment variables that must be set for this hank to run"),
  tools: z
    .array(
      z
        .string()
        .transform((s) => s.trim())
        .refine((s) => s.length > 0, { message: "Tool name cannot be empty" })
        .refine((s) => !/[\s/\\]/.test(s), {
          message: "Tool name must be a bare program name (no whitespace or path separators)",
        }),
    )
    .optional()
    .describe(
      'Host programs (bare names, resolved on PATH) that must be installed for this hank to run, e.g. ["bun", "jq"]. The runtime checks these before the run starts but never infers them from commands: hank authors — human or agent — are responsible for keeping this list current as rigSetup, beforeCopy, and other commands change.',
    ),
  harnesses: z
    .array(harnessIdSchema)
    .optional()
    .describe(
      'Harnesses this hank needs, e.g. ["claude-code"]. --validate and startup check each is available (pi in this build, HANKWEAVE_OMP set for omp, an installed adapter for an ACP harness) and print the `hankweave harness add` command for one that is missing.',
    ),
});

/**
 * Schema for hank file (hank.json).
 *
 * Must contain a hank array, with optional meta and overrides.
 *
 * Uses codonConfigArraySchemaWithDetailedErrors for better validation errors
 * when codon fields have typos or unrecognized fields.
 *
 * ADDING A PATH-VALUED FIELD to this schema (or any schema it nests)?
 * It has three consumers that must agree, or bundles will pack different
 * files than the runtime loads:
 *   1. The loader you are about to write — use HankDir.resolve and
 *      normalizeRefField, never hand-rolled path.resolve,
 *      and pick the anchor deliberately (hank dir, or a file-based sentinel
 *      config's own dir).
 *   2. The pack walker (server/pack/closure.ts, spec §4.1 field table) —
 *      must visit the field with the SAME anchor.
 *   3. The drift canary (tests/unit/pack-closure.test.ts) — will fail until
 *      the field is classified as closure input or known non-input; that is
 *      by design, do not silence it without doing 1–2.
 * If the field is an input, also add a resolution-parity test case there.
 */
// Root fields shared verbatim between the runtime root (hankFileSchema) and
// the authoring root (hankFileAuthoringSchema): the published hank.schema.json
// is generated from the AUTHORING root, so a field defined only on the runtime
// root would silently vanish from the published contract.
const sharedHankRootFields = {
  requirements: hankRequirementsSchema
    .optional()
    .describe("Requirements that must be met for this hank to run (optional)"),
  harness: harnessIdSchema
    .optional()
    .describe(
      "Harness for every codon that names none and isn't in a loop that names one (see a codon's `harness`).",
    ),
  globalSystemPromptFile: refFieldSchema("globalSystemPromptFile")
    .optional()
    .describe(
      "Global system prompt file(s) applied to all codons. Must be relative path(s) inside the hank directory using '/' separators; absolute paths, '..' escapes, and symlinks are rejected.",
    ),
  globalSystemPromptText: z
    .string()
    .optional()
    .describe("Global system prompt text applied to all codons"),
  models: modelsBlockSchema
    .optional()
    .describe(
      "Model records this hank adds to the model catalog: models newer than every catalog " +
        "source, or corrected prices and limits (hankweave.json `models` entries win over these).",
    ),
};

export const hankFileSchema = z
  .object({
    $schema: z.string().optional().describe("JSON Schema URL for editor autocomplete support"),
    meta: hankMetaSchema.optional().describe("Metadata for sharing/indexing (optional)"),
    overrides: hankOverridesSchema
      .optional()
      .describe("Architect's overrides for optimal execution (optional)"),
    ...sharedHankRootFields,
    hank: codonConfigArraySchemaWithDetailedErrors.describe(
      "The immutable logic sequence (required)",
    ),
  })
  .strict()
  .refine((data) => !(data.globalSystemPromptFile && data.globalSystemPromptText), {
    message: "Cannot specify both globalSystemPromptFile and globalSystemPromptText",
  })
  .refine(
    (data) => {
      const shares = data.overrides?.budget?.shares;
      if (!shares) return true;
      const childIds = new Set(data.hank.map((c) => c.id));
      return Object.keys(shares).every((key) => childIds.has(key));
    },
    (data) => {
      const shares = data.overrides?.budget?.shares;
      if (!shares) return { message: "" };
      const childIds = new Set(data.hank.map((c) => c.id));
      const invalid = Object.keys(shares).filter((k) => !childIds.has(k));
      return {
        message: `budget.shares references unknown child IDs: ${invalid.join(", ")}. Valid IDs: ${[...childIds].join(", ")}`,
      };
    },
  );

// -------------
// Schemas for JSON Schema Generation (authoring/input types)
// IMPORTANT: Keep these synchronized with the runtime schemas above.
// The test suite (json-schema.test.ts) includes parity tests to catch drift.
// See the "Schema Strictness Reference" table in the implementation plan for strictness behavior.
// -------------

/**
 * Authoring schema for loops - uses codonObjectSchema (no transform) instead of codonSchema.
 * This describes what users write in JSON files.
 *
 * STRICTNESS: .strict() is called here directly, matching how loopSchema.strict() is called
 * in the codonConfigSchema union (config.ts line 467). Both result in strict validation.
 */
export const loopAuthoringSchema = z
  .object({
    type: z.literal("loop").describe("Type discriminator - required for loops"),
    id: z.string().min(1).describe("Unique identifier for this loop"),
    name: z.string().min(1).describe("Human-readable name displayed in UI and logs"),
    description: z.string().optional().describe("Optional description shown to users"),
    terminateOn: loopTerminationSchema.describe("Termination condition for the loop"),
    harness: harnessIdSchema
      .optional()
      .describe("Harness for this loop's codons that name none (see a codon's `harness`)."),
    codons: z
      .array(codonObjectSchema.strict())
      .min(1)
      .describe("Array of codons to execute in each iteration"),
    budget: containerBudgetSchema.optional().describe("Budget scope for this loop."),
    archiveOnSuccess: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "Paths to archive when the loop terminates. Paths are relative to the agent workspace.",
      ),
  })
  .strict(); // Matches loopSchemaRefined in codonConfigSchema

/**
 * Authoring schema for codon config - union of codon and loop, both using input types.
 *
 * STRICTNESS: Mirrors codonConfigSchema (config.ts line 465-468).
 * - codonObjectSchema.strict() matches codonSchema which has .strict() at line 394
 * - loopAuthoringSchema already has .strict() (see above)
 */
export const codonConfigAuthoringSchema = z.union([
  codonObjectSchema.strict(), // Matches codonSchema's built-in .strict()
  loopAuthoringSchema, // Already .strict()
]);

/**
 * Authoring schema for hank files - used for JSON Schema generation.
 * Explicitly allows $schema for editor support.
 *
 * STRICTNESS: Strict - matches hankFileSchema which now uses .strict() to catch
 * misplaced fields (e.g., codon-level fields at hank root). $schema is explicitly
 * allowed as an optional field for editor autocomplete support.
 */
export const hankFileAuthoringSchema = z
  .object({
    $schema: z.string().optional().describe("JSON Schema URL for editor support"),
    meta: hankMetaSchema.optional().describe("Metadata for sharing/indexing (optional)"),
    overrides: hankOverridesSchema.optional().describe("Architect's overrides (optional)"),
    ...sharedHankRootFields,
    hank: z
      .array(codonConfigAuthoringSchema)
      .min(1)
      .describe("The immutable logic sequence (required)"),
  })
  .strict()
  .refine((data) => !(data.globalSystemPromptFile && data.globalSystemPromptText), {
    message: "Cannot specify both globalSystemPromptFile and globalSystemPromptText",
  });

/**
 * Schema for runtime configuration (hankweave.json)
 *
 * NOTE: This schema keeps model as a STRING (does NOT transform to ModelInfo).
 * This allows runtime config to be merged with other config layers (CLI args, env vars, defaults)
 * during resolveSettings(). The model string is validated but not transformed, maintaining
 * flexibility for the config merging process.
 */
export const runtimeConfigSchema = z
  .object({
    // Server Behaviors
    port: z.number().int().positive().optional().describe("WebSocket server port"),
    autostart: z.boolean().optional().describe("If true, run immediately on client connect"),
    showCosts: z.boolean().optional().describe("If true, display cost data in the TUI"),

    // Model & API
    model: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Model for every codon, replacing each codon's own model. Written like a codon's model: '<provider>/<model>', e.g. 'anthropic/claude-sonnet-5-5'. Checked with its harness at startup.",
      ),
    // Resources & Limits
    outputDirectory: z.string().optional().describe("Where to put results (relative to CWD)"),
    executionBaseDir: z.string().optional().describe("Where to create temp execution environments"),
    dataHashTimeLimit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Time limit for hashing directories (milliseconds)"),
    idleTimeout: z
      .number()
      .int()
      .min(0, "Idle timeout must be at least 0")
      .max(255, "Idle timeout must be at most 255")
      .optional()
      .describe(
        "Idle timeout for the WebSocket server in seconds (0-255). This is the maximum amount of time a connection is allowed to be idle before the server closes it. A connection is idling if there is no data sent or received.",
      ),
    shimIdleTimeout: z
      .number()
      .int()
      .positive()
      .max(
        SHIM_IDLE_TIMEOUT_MAX_SECONDS,
        `shimIdleTimeout must be at most ${SHIM_IDLE_TIMEOUT_MAX_SECONDS} (${SHIM_IDLE_TIMEOUT_MAX_MINUTES} minutes)`,
      )
      .optional()
      .describe(
        "Default shim idle timeout in seconds. Max time between agent events before the shim aborts. " +
          "Per-codon and hank override settings take precedence.",
      ),

    // Event Journal Diet (events.jsonl diet P4)
    dietOnFinalize: z
      .boolean()
      .optional()
      .describe(
        "If true, compress a finished run's event journal at shutdown (large file bodies move " +
          "to a per-run content-addressed store; restore with hankweave --restore-journal). " +
          "Only runs after the run reached a terminal state (completed/failed).",
      ),
    journalDietThresholdBytes: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Minimum file-body size (bytes) extracted to the content-addressed store by the " +
          "journal diet. Fixed default of 4096; not intended as a tunable.",
      ),

    // Rig Setup Behavior
    // NOTE: Use .optional() WITHOUT .default() to keep TypeScript type optional.
    // Defaults are handled at runtime with nullish coalescing.
    ignoreRigFailures: z
      .boolean()
      .optional()
      .describe("If true, ignore all rig setup failures (useful for resume workflows)"),

    // Sentinel System
    sentinel: sentinelSettingsSchema.optional().describe("Sentinel system configuration"),

    // Budget
    budget: z
      .object({
        maxDollars: z
          .number()
          .positive()
          .optional()
          .describe("Global cost budget in USD. Effective global = min(runtime, hank)."),
        maxTimeSeconds: z
          .number()
          .positive()
          .optional()
          .describe("Global wall-clock time limit in seconds. Effective = min(runtime, hank)."),
        unpricedModels: z
          .enum(["estimate", "refuse"])
          .optional()
          .describe(
            "What a dollar budget does with a model whose price no catalog source knows. " +
              "'estimate' (default) counts its tokens at a flagged ceiling estimate (the highest " +
              "price among the model's siblings); 'refuse' fails validation instead.",
          ),
      })
      .strict()
      .optional(),

    // Model catalog
    noOnlineModelChecks: z
      .boolean()
      .optional()
      .describe(
        "Stop Hankweave looking models up online (models.dev, LiteLLM prices, the model " +
          "overlay, pi.dev, providers' model lists); the catalog then uses the model data " +
          "bundled with this version plus its cache. Calls to the models themselves are " +
          "unaffected. Env: HANKWEAVE_RUNTIME_NO_ONLINE_MODEL_CHECKS.",
      ),
    models: modelsBlockSchema
      .optional()
      .describe(
        "Model records added to the model catalog for every run from this directory: new " +
          "models, or the deployment's real prices and limits. Merged over hank.json `models`.",
      ),
    // Harnesses (spec 73)
    harness: harnessIdSchema
      .optional()
      .describe(
        "Harness every codon runs on, replacing each codon's, loop's and hank's own: 'pi', 'omp', " +
          "'claude-code', or a harness declared under `harnesses`. Env: HANKWEAVE_RUNTIME_HARNESS; " +
          "--harness wins over both.",
      ),
    harnesses: z
      .record(
        harnessIdSchema,
        z
          .object({
            command: z
              .array(z.string().min(1))
              .min(1)
              .describe(
                'The ACP agent\'s command and arguments, e.g. ["/opt/bin/my-agent", "--acp"]',
              ),
            providers: z
              .array(z.string().min(1))
              .min(1)
              .describe("Providers whose '<provider>/<model>' spellings it runs"),
            fullAccessMode: z
              .string()
              .min(1)
              .optional()
              .describe("The agent's `mode` config option value that approves every tool"),
          })
          .strict(),
      )
      .optional()
      .describe(
        "Custom harnesses: any command that speaks ACP v1 (newline-delimited JSON-RPC over stdio " +
          "with sessionCapabilities.resume and model/mode configOptions), run as an untested " +
          "harness under the id given here. Only hankweave.json can name a command; a hank never " +
          "can. Verify with `hankweave harness check <id> --model <provider>/<model>`.",
      ),
  })
  .strict()
  .refine(
    (config) => modelValidationRefinement(config.model),
    (config) => modelValidationError(config.model),
  );

// -------------
// Inferred Types from Schemas
// -------------

export type ShellCommand = z.input<typeof shellCommandSchema>;
export type RigShellCommand = z.input<typeof rigShellCommandSchema>;
export type RigSetupItem = z.output<typeof rigSetupItemSchema>;
export type LoopTermination = z.infer<typeof loopTerminationSchema>;

// After parsing through Zod, model fields in Codons are transformed to ModelInfo
// Use z.output to get the type after transforms
// Explicitly type model as ModelInfo since the transform can't infer it from dynamic require()
export type Codon = Omit<z.infer<typeof codonObjectSchema>, "model"> & {
  model: ModelInfo;
};
export type Loop = Omit<z.infer<typeof loopSchema>, "codons"> & {
  codons: Codon[];
};
export type CodonConfig = Codon | Loop;
export type HankMeta = z.infer<typeof hankMetaSchema>;

// RuntimeConfig and HankOverrides keep model as string (no transform in schemas)
// This allows for config merging with raw string values
export type HankOverrides = z.infer<typeof hankOverridesSchema>;
export type HankFile = z.infer<typeof hankFileSchema>;
export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;

/**
 * Main server configuration containing all runtime settings.
 * Extends RuntimeConfig with all fields required (defaults filled in) plus additional internal/execution properties.
 * This is the complete, finalized config assembled from all layers (CLI, env, files, defaults).
 */
export interface HankweaveConfig
  extends Omit<
    Required<RuntimeConfig>,
    | "model"
    | "ignoreRigFailures"
    | "outputDirectory"
    | "shimIdleTimeout"
    | "budget"
    | "models"
    | "harness"
    | "harnesses"
  > {
  // Fields from RuntimeConfig that remain optional
  /** Default shim idle timeout in seconds (optional) */
  shimIdleTimeout?: number;

  /** If true, ignore all rig setup failures (useful for resume workflows) */
  ignoreRigFailures?: boolean;

  /**
   * Model setting - behavior depends on resolution layer:
   * - If set via CLI/Env/RuntimeConfig (layers 1-3): Overrides ALL codon models globally
   * - If set via Recommendations/Defaults (layers 4-5): Used as fallback for codons without model specified
   */
  model?: ModelName;

  /** The operator's harness for every codon (--harness > HANKWEAVE_RUNTIME_HARNESS > hankweave.json). */
  harness?: string;

  /** hankweave.json's custom ACP harnesses (read at startup by configureAcpHarnesses). */
  harnesses?: RuntimeConfig["harnesses"];

  /**
   * Where to copy outputs (relative to CWD).
   * If undefined, outputs stay in the agent workspace ({executionPath}/agentRoot).
   * If set, outputs are copied to this path after each codon completes.
   */
  outputDirectory?: string;

  /**
   * When true, overwrite existing files in the output directory instead of
   * renaming with _N_timestamp suffixes. Default: false (rename on conflict).
   */
  overwriteOutput?: boolean;

  /** Resolved budget config (merged from runtime and hank overrides) */
  budget?: {
    maxDollars?: number;
    maxTimeSeconds?: number;
    allocation?: AllocationMode;
    shares?: Record<string, number>;
    onExceeded?: OnExceededPolicy;
    /** hankweave.json only: what dollar budgets do with an unpriced model. */
    unpricedModels?: "estimate" | "refuse";
  };

  // Additional internal properties (not in RuntimeConfig)
  /** Server version for client compatibility checks */
  version: string;

  /** Path to WebSocket traffic log file */
  socketLogFile: string;

  /** Path to general server log file */
  serverLogFile: string;

  /** Current working directory for the server process */
  cwd: string;

  /** Path to the codon configuration file (for resolving relative sentinel paths) */
  configPath?: string;

  /** Optional global system prompt applied to all codons */
  globalSystemPrompt?: string | null;

  /** Maximum length for tool result content before truncation (default: 2500) */
  toolResultTruncateLength: number;

  /** Maximum number of recent events to include in handshake response (default: 50) */
  handshakeHistoryLimit: number;

  // Execution-specific properties (from ExecutionSetup)
  /** Original data location (for reference only) */
  readOnlySourceDataPath: string;
  /** Primary directory where everything runs (outer directory) */
  executionPath: string;
  /** Agent workspace directory (executionPath + '/agentRoot') */
  agentRootPath: string;
  /** Archive storage directory (executionPath + '/rigArchive') */
  rigArchivePath: string;
  /** agentRootPath + '/read_only_data_source' */
  dataPathInExecutionDir: string;
  /** Hash of the data directory structure */
  dataHash: string;
  /** Whether this is a new execution */
  isNewExecution: boolean;
  /** Whether we're resuming an existing execution */
  isResuming: boolean;
  /** How data is linked (symlink or copy) */
  linkType: "symlink" | "copy";
  /**
   * True when launched with --headless: no interactive TUI/client is driving
   * the run. Used to decide that a retriable failure under onFailure:"abort"
   * must fail-and-shutdown rather than park in "stay-active" (which would hang
   * forever waiting for a client that will never connect).
   */
  headless?: boolean;

  /** Array of codon configurations to execute */
  codons: CodonConfig[];

  /** Path to a replay source directory (for replaying execution from JSONL logs without real LLM calls) */
  replayDir?: string;
}

// -------------
// Default Configuration
// -------------

/**
 * Default server configuration values.
 * Can be overridden by passing config to HankweaveRuntime constructor.
 *
 * Note: execution paths and codons must be provided by the user, as well as cwd
 */
export const DEFAULT_CONFIG: Omit<
  HankweaveConfig,
  | "cwd"
  | "readOnlySourceDataPath"
  | "executionPath"
  | "agentRootPath"
  | "rigArchivePath"
  | "dataPathInExecutionDir"
  | "dataHash"
  | "isNewExecution"
  | "isResuming"
  | "linkType"
  | "codons"
  | "outputDirectory" // Now optional - outputs stay in execution dir by default
> = {
  port: 0, // 0 = OS-assigned dynamic port (avoids collisions on multi-instance runs)
  version: PACKAGE_VERSION,
  // Note: outputDirectory is now undefined by default
  // Outputs stay in the agent workspace ({executionPath}/agentRoot) unless explicitly configured
  // Informational only — nothing consumes this field. The actual root is resolved
  // at call time by getManagedExecutionsRoot() in utils.ts (env var HANKWEAVE_RUNTIME_EXECUTION_BASE_DIR).
  executionBaseDir: path.join(os.homedir(), ".hankweave-executions"),
  socketLogFile: ".hankweave/logs/websocket.log",
  serverLogFile: ".hankweave/logs/server.log",
  autostart: true, // Default to current behavior
  showCosts: false, // Only show cost data in TUI when HANKWEAVE_RUNTIME_SHOW_COSTS is set
  dataHashTimeLimit: 5000, // 5 seconds for directory hashing
  toolResultTruncateLength: 2500, // Default truncation length for tool results
  handshakeHistoryLimit: 50, // Maximum recent events to include in handshake response
  idleTimeout: 0, // 0 seconds idle timeout (ie no timeout) for the WebSocket server (0-255)
  dietOnFinalize: true, // Compress finished runs' journals at shutdown (events.jsonl diet P4); restore with --restore-journal
  journalDietThresholdBytes: 4096, // Fixed threshold for CAS extraction; not documented as tunable
  // Informational only: model validation reads hankweave.json and the env var
  // itself, before settings resolution (Models.load in server/llm).
  noOnlineModelChecks: false,
  sentinel: {
    enablePersistence: true,
    healthCheckGracePeriodMs: 2000, // 2 seconds
    waitForAllHealthChecks: false,
  },
};

// -------------
// Configuration Loading
// -------------

/** Default schema URL for hank.json files (unpkg CDN for npm package) */
export const HANK_SCHEMA_URL = "https://unpkg.com/hankweave@latest/schemas/hank.schema.json";

/**
 * Return hank.json content exactly as ensureSchemaUrl would leave it on disk:
 * a schema-less JSON object gets $schema prepended (2-space indent, trailing
 * newline); anything else (has $schema already, or not parseable JSON) is
 * returned unchanged.
 *
 * Shared with execution-setup's hank-hash computation so the hash always
 * reflects the post-rewrite content — ensureSchemaUrl's rewrite alone must
 * never register as a config change on the next resume.
 */
export function normalizeHankContent(content: string): string {
  try {
    const rawConfig = JSON.parse(content);

    // Already has $schema - nothing to do
    if (rawConfig.$schema) {
      return content;
    }

    // Add $schema at the beginning of the object (2-space indent)
    const updatedConfig = {
      $schema: HANK_SCHEMA_URL,
      ...rawConfig,
    };
    return `${JSON.stringify(updatedConfig, null, 2)}\n`;
  } catch {
    // Not valid JSON — leave untouched; validation will report it properly
    return content;
  }
}

/**
 * Ensure a hank.json file has a $schema property for editor support.
 * If missing, adds it and writes the file back.
 *
 * @param hankPath - Path to the hank.json file
 * @returns true if $schema was added, false if it already existed
 */
export function ensureSchemaUrl(hankPath: string): boolean {
  try {
    return new HankConfigFile(hankPath).updateText(normalizeHankContent);
  } catch {
    // If anything goes wrong (file not found, invalid JSON, etc.), silently skip
    // The actual validation will catch these errors with proper messages
    return false;
  }
}

/**
 * Read a hank file's raw JSON without schema validation — for callers that
 * need one field before models are checked (the model pre-pass, settings
 * resolution, remote-hank summaries). Codon model validation belongs to
 * validateHank, after Models.load has checked every model.
 */
export function readRawHankJson(hankPath: string): unknown {
  try {
    const source = new HankConfigFile(hankPath).readSnapshot();
    if (source.kind === "irregular") {
      throw new Error(`Hank file is not a regular file: ${hankPath}`);
    }
    return JSON.parse(source.bytes.toString("utf-8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(`Hank file not found: ${hankPath}`);
    }
    throw error;
  }
}

/**
 * Write the effective model and harness into every codon of a raw hank, so
 * the schema validates (and the model check sees) what will run.
 *
 * - `modelOverride` replaces every codon's model. Per-codon model strings
 *   then don't block a valid global override.
 * - The harness is the operator's override, else the codon's own, else its
 *   loop's, else the hank's root `harness`. A codon with none keeps none
 *   here; a run pins the default (pi, or omp when HANKWEAVE_OMP is set) into
 *   its plan (pinCodonHarnesses), and a resume refuses a plan whose
 *   harnesses the current settings would change.
 *
 * Returns a copy; the input is not changed.
 */
export function withEffectiveCodonSettings(
  rawConfig: unknown,
  options: { modelOverride?: string; harnessOverride?: string },
): unknown {
  if (!rawConfig || typeof rawConfig !== "object" || !("hank" in rawConfig)) return rawConfig;
  const { modelOverride, harnessOverride } = options;
  const rewrite = (configs: unknown, inherited: unknown): unknown => {
    if (!Array.isArray(configs)) {
      return configs;
    }
    return configs.map((config) => {
      if (!config || typeof config !== "object") {
        return config;
      }
      const configObj = config as Record<string, unknown>;
      if (configObj.type === "loop") {
        return {
          ...configObj,
          codons: rewrite(configObj.codons, configObj.harness ?? inherited),
        };
      }
      const harness = harnessOverride ?? configObj.harness ?? inherited;
      return {
        ...configObj,
        ...(modelOverride ? { model: modelOverride } : {}),
        ...(harness !== undefined ? { harness } : {}),
      };
    });
  };
  const root = rawConfig as Record<string, unknown>;
  return { ...root, hank: rewrite(root.hank, root.harness) };
}

/**
 * The harnesses a hank's codons run on under these settings, in the order
 * they first appear: each codon's effective harness (withEffectiveCodonSettings),
 * else `fallback`, the run's default, as pinCodonHarnesses records it.
 */
export function hankHarnesses(
  hankPath: string,
  options: { harnessOverride?: string; fallback: string },
): string[] {
  const effective = withEffectiveCodonSettings(readRawHankJson(hankPath), {
    harnessOverride: options.harnessOverride,
  }) as { hank?: unknown } | null;
  const ids = new Set<string>();
  const visit = (configs: unknown): void => {
    if (!Array.isArray(configs)) return;
    for (const config of configs) {
      if (!config || typeof config !== "object") continue;
      const entry = config as Record<string, unknown>;
      if (entry.type === "loop") visit(entry.codons);
      else ids.add(typeof entry.harness === "string" ? entry.harness : options.fallback);
    }
  };
  visit(effective?.hank);
  return [...ids];
}

/**
 * Load and parse a hank file (hank.json).
 * Returns the structured file with meta, overrides, and hank (codons array).
 *
 * @param hankPath - Path to the hank.json file
 * @returns Parsed and validated hank file (with un-branded IDs from Zod)
 * @throws Error with detailed validation messages if file is invalid
 */
export function loadHankFile(options: {
  hankPath: string;
  modelOverride?: string;
  /** --harness / HANKWEAVE_RUNTIME_HARNESS / hankweave.json `harness`: every codon's harness. */
  harnessOverride?: string;
}): z.infer<typeof hankFileSchema> {
  const { hankPath, modelOverride, harnessOverride } = options;
  // Validate the effective config that will run (withEffectiveCodonSettings).
  const rawConfig = withEffectiveCodonSettings(readRawHankJson(hankPath), {
    modelOverride,
    harnessOverride,
  });

  // Validate with hankFileSchema
  const result = hankFileSchema.safeParse(rawConfig);
  if (!result.success) {
    const errors = formatZodErrors(result.error, rawConfig);
    throw new Error(`Invalid hank file:\n${errors}`);
  }

  return result.data;
}

/**
 * Load and validate runtime configuration from hankweave.json.
 *
 * This file is optional and provides runtime settings like port, model, sentinel config, etc.
 * If the file doesn't exist, returns an empty object (all settings will use defaults or CLI overrides).
 *
 * @param runtimeConfigPath - Path to the hankweave.json file (optional, defaults to "hankweave.json" in cwd)
 * @returns Parsed and validated runtime config, or empty object if file doesn't exist
 * @throws Error with detailed validation messages if file exists but is invalid
 */
export function loadRuntimeConfig(runtimeConfigPath?: string): RuntimeConfig {
  const configPath = runtimeConfigPath || path.join(process.cwd(), "hankweave.json");
  try {
    const source = new HankConfigFile(configPath).readSnapshot();
    if (source.kind === "irregular") {
      throw new Error("is not a regular file");
    }
    const rawConfig = JSON.parse(source.bytes.toString("utf-8"));
    refuseRemovedTelemetry(rawConfig, configPath);

    // Validate with runtimeConfigSchema
    const result = runtimeConfigSchema.safeParse(rawConfig);
    if (!result.success) {
      const errors = formatZodErrors(result.error, rawConfig);
      throw new Error(`Invalid runtime config file ${configPath}:\n${errors}`);
    }

    return result.data;
  } catch (error) {
    // Runtime config is optional; inspection/read errors other than absence
    // remain errors instead of silently selecting defaults.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return {};
    // Re-throw validation errors
    if (error instanceof Error && error.message.startsWith("Invalid runtime config")) {
      throw error;
    }
    // For other errors (like invalid JSON), provide helpful message
    throw new Error(
      `Failed to load runtime config from ${configPath}: ${(error as Error).message}`,
    );
  }
}

/**
 * Hankweave 0.14 stopped collecting usage data and ignored a leftover
 * `telemetry` block with a warning; since 0.15 the block is refused, by name,
 * rather than as one more unknown key.
 */
function refuseRemovedTelemetry(rawConfig: unknown, configPath: string): void {
  if (!rawConfig || typeof rawConfig !== "object" || !("telemetry" in rawConfig)) return;
  throw new Error(
    `Invalid runtime config file ${configPath}:\n  - "telemetry" was removed: Hankweave no longer collects telemetry. Remove the block.`,
  );
}

/**
 * Load configuration from HANKWEAVE_RUNTIME_* environment variables.
 *
 * Parses environment variables with the HANKWEAVE_RUNTIME_ prefix and converts them
 * to the runtime config structure. Handles type conversions and nested paths.
 *
 * Environment variable mapping:
 * - HANKWEAVE_RUNTIME_PORT -> port (number)
 * - HANKWEAVE_RUNTIME_MODEL -> model ('<provider>/<model>')
 * - HANKWEAVE_RUNTIME_AUTOSTART -> autostart (boolean)
 * - HANKWEAVE_RUNTIME_SHOW_COSTS -> showCosts (boolean)
 * - HANKWEAVE_RUNTIME_SENTINEL_ENABLE_PERSISTENCE -> sentinel.enablePersistence (boolean)
 *
 * Type conversions:
 * - Numbers: Parsed from strings (e.g., "8080" -> 8080)
 * - Booleans: "true"/"1" -> true, "false"/"0" -> false
 * - Strings: Passed through as-is
 *
 * @returns Parsed config object from environment variables (validated against schema)
 * @throws Error if environment variables contain invalid values
 */
export function loadHankweaveRuntimeEnvVars(): RuntimeConfig {
  const config: Record<string, unknown> = {};

  // Helper to convert snake_case to camelCase
  const toCamelCase = (str: string): string => {
    return str.toLowerCase().replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
  };

  // Helper to parse value based on expected type
  const parseValue = (key: string, value: string): unknown => {
    // Boolean fields
    if (
      key === "autostart" ||
      key === "showCosts" ||
      key === "enablePersistence" ||
      key === "waitForAllHealthChecks" ||
      key === "ignoreRigFailures" ||
      key === "dietOnFinalize" ||
      key === "noOnlineModelChecks"
    ) {
      return value === "true" || value === "1";
    }

    // Number fields
    if (
      key === "port" ||
      key === "dataHashTimeLimit" ||
      key === "healthCheckGracePeriodMs" ||
      key === "idleTimeout" ||
      key === "journalDietThresholdBytes"
    ) {
      const num = Number(value);
      if (Number.isNaN(num)) {
        throw new Error(`Invalid number value for ${key}: "${value}"`);
      }
      return num;
    }

    // String fields (including URLs and enums - will be validated by schema)
    return value;
  };

  // Process all HANKWEAVE_RUNTIME_* environment variables
  for (const [envKey, envValue] of Object.entries(process.env)) {
    if (!envKey.startsWith("HANKWEAVE_RUNTIME_") || !envValue) {
      continue;
    }

    // Remove prefix: HANKWEAVE_RUNTIME_PORT -> PORT
    const withoutPrefix = envKey.substring("HANKWEAVE_RUNTIME_".length);

    // Handle nested sentinel config: SENTINEL_ENABLE_PERSISTENCE
    if (withoutPrefix.startsWith("SENTINEL_")) {
      const sentinelKey = withoutPrefix.substring("SENTINEL_".length);
      const camelKey = toCamelCase(sentinelKey);

      if (!config.sentinel) {
        config.sentinel = {};
      }

      (config.sentinel as Record<string, unknown>)[camelKey] = parseValue(camelKey, envValue);
    } else {
      // Top-level config: PORT, MODEL, etc.
      const camelKey = toCamelCase(withoutPrefix);
      config[camelKey] = parseValue(camelKey, envValue);
    }
  }

  // Validate against schema
  const result = runtimeConfigSchema.safeParse(config);
  if (!result.success) {
    const errors = formatZodErrors(result.error, config);
    throw new Error(`Invalid environment variable configuration:\n${errors}`);
  }

  return result.data;
}

const hankOverridesBlockSchema = z
  .object({ overrides: hankOverridesSchema.optional() })
  .passthrough();

/**
 * A hank file's `overrides` block, parsed on its own: an unrelated problem
 * elsewhere in the hank — a codon model unknown to the model catalog, say —
 * must not silently drop the hank's budget and model overrides. Everything
 * else in the file is validateHank's to report.
 */
function readHankOverrides(hankPath: string): HankOverrides | undefined {
  try {
    const parsed = hankOverridesBlockSchema.safeParse(readRawHankJson(hankPath));
    return parsed.success ? parsed.data.overrides : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve final runtime configuration by merging all configuration layers.
 *
 * Configuration layers (in order of precedence, highest to lowest):
 * 1. CLI arguments (passed as cliArgs parameter) - highest priority
 * 2. Environment variables (HANKWEAVE_RUNTIME_*)
 * 3. Hank file overrides (hank.json > overrides)
 * 4. Runtime config file (hankweave.json)
 * 5. Default configuration (DEFAULT_CONFIG) - lowest priority
 *
 * @param options Configuration resolution options
 * @param options.cliArgs CLI arguments to merge (highest priority)
 * @param options.hankPath Path to hank.json file (for extracting overrides)
 * @param options.runtimeConfigPath Path to hankweave.json (defaults to ./hankweave.json)
 * @returns Fully resolved HankweaveConfig with all layers merged
 */
export function resolveSettings(options?: {
  cliArgs?: Partial<HankweaveConfig>;
  hankPath?: string;
  runtimeConfigPath?: string;
}): Partial<HankweaveConfig> {
  const { cliArgs = {}, hankPath, runtimeConfigPath } = options || {};

  // Collect runtime + hank ceiling values for min() resolution.
  // CLI ceilings are applied after this as highest-priority overrides.
  const runtimeHankMaxDollarsValues: number[] = [];
  const runtimeHankMaxTimeSecondsValues: number[] = [];

  // Layer 1 (base): Start with default configuration
  let config: Partial<HankweaveConfig> = { ...DEFAULT_CONFIG };

  // Layer 2: Merge runtime config file (hankweave.json). A missing file is
  // an empty layer; an invalid one is an error. Ignoring it would silently
  // drop every setting in it, budget ceilings included — and since model
  // names resolve exactly, a `model` the catalog does not know makes the
  // whole file invalid.
  const runtimeConfig = loadRuntimeConfig(runtimeConfigPath);
  if (runtimeConfig.budget?.maxDollars !== undefined) {
    runtimeHankMaxDollarsValues.push(runtimeConfig.budget.maxDollars);
  }
  if (runtimeConfig.budget?.maxTimeSeconds !== undefined) {
    runtimeHankMaxTimeSecondsValues.push(runtimeConfig.budget.maxTimeSeconds);
  }
  config = deepMerge(config, runtimeConfig);

  // Layer 3: Merge hank file overrides (if hank path provided)
  const hankOverrides = hankPath ? readHankOverrides(hankPath) : undefined;
  if (hankOverrides) {
    if (hankOverrides.budget?.maxDollars !== undefined) {
      runtimeHankMaxDollarsValues.push(hankOverrides.budget.maxDollars);
    }
    if (hankOverrides.budget?.maxTimeSeconds !== undefined) {
      runtimeHankMaxTimeSecondsValues.push(hankOverrides.budget.maxTimeSeconds);
    }
    config = deepMerge(config, hankOverrides);
  }

  // Layer 4: Merge environment variables (HANKWEAVE_RUNTIME_*)
  // Note: env vars don't currently support budget settings.
  const envConfig = loadHankweaveRuntimeEnvVars();
  config = deepMerge(config, envConfig);

  // Layer 5 (highest priority): Merge CLI arguments
  config = deepMerge(config, cliArgs);

  // Post-merge: enforce runtime/hank min() semantics, then apply CLI override.
  // Runtime config and hank overrides combine as the tightest shared ceiling.
  // CLI --max-cost/--max-time are highest priority and can override that ceiling.
  if (
    runtimeHankMaxDollarsValues.length > 0 ||
    runtimeHankMaxTimeSecondsValues.length > 0 ||
    cliArgs.budget?.maxDollars !== undefined ||
    cliArgs.budget?.maxTimeSeconds !== undefined
  ) {
    if (!config.budget) {
      config.budget = {};
    }
    if (cliArgs.budget?.maxDollars !== undefined) {
      config.budget.maxDollars = cliArgs.budget.maxDollars;
    } else if (runtimeHankMaxDollarsValues.length > 0) {
      config.budget.maxDollars = Math.min(...runtimeHankMaxDollarsValues);
    }
    if (cliArgs.budget?.maxTimeSeconds !== undefined) {
      config.budget.maxTimeSeconds = cliArgs.budget.maxTimeSeconds;
    } else if (runtimeHankMaxTimeSecondsValues.length > 0) {
      config.budget.maxTimeSeconds = Math.min(...runtimeHankMaxTimeSecondsValues);
    }
  }

  return config;
}

/**
 * Load and resolve global system prompt content.
 * Returns raw text with template variables intact (replacement happens at runtime).
 * @throws Error if globalSystemPromptFile references a file that doesn't exist
 *
 * PRECEDENCE IS MIRRORED: truthy text wins over file, empty string counts
 * as absent. server/pack/lock.ts (buildCodonInputs) imitates this selection
 * for the codonInputs hash preimage, and a parity test compares this
 * function's output against pack's captured bytes. Changing the precedence
 * here without the mirror breaks bundles silently — the parity test is the
 * tripwire; fix both sides, never the test.
 */
export function loadGlobalSystemPrompt(
  hankFile: z.infer<typeof hankFileSchema>,
  hankDir: string,
): string | null {
  return readGlobalSystemPrompt(hankFile, new HankDir(hankDir));
}

function readGlobalSystemPrompt(
  hankFile: z.infer<typeof hankFileSchema>,
  hank: HankDir,
): string | null {
  if (hankFile.globalSystemPromptText) {
    return hankFile.globalSystemPromptText;
  }

  if (hankFile.globalSystemPromptFile) {
    const files = normalizeRefField(hankFile.globalSystemPromptFile);

    const parts: string[] = [];
    for (const file of files) {
      parts.push(
        hank.ref(file).readText({
          what: "Global system prompt file",
          context: "configured via globalSystemPromptFile in hank.json",
        }).text,
      );
    }
    return parts.join("\n\n");
  }

  return null;
}

/**
 * Enumerate every actual codon in a hank with the breadcrumb label error
 * messages use. Loops nest exactly one level (the schema's loop.codons holds
 * plain codons), so this is a flat enumeration, not a recursion — a loop
 * itself is never yielded, only its codons, each labeled with its loop.
 */
function* codonsWithContext(configs: CodonConfig[]): Generator<{
  codon: Exclude<CodonConfig, { type: "loop" }>;
  context: string;
}> {
  for (const [index, config] of configs.entries()) {
    if (config.type === "loop") {
      for (const [codonIndex, codon] of config.codons.entries()) {
        yield {
          codon,
          context: `Loop '${config.id}' > Codon ${codonIndex + 1} (${codon.id})`,
        };
      }
    } else {
      yield { codon: config, context: `Codon ${index + 1} (${config.id})` };
    }
  }
}

/**
 * Load and validate codon configuration from a hank file.
 *
 * Loads the hank file (object format with {meta, overrides, hank}),
 * extracts the hank (codons array), and resolves relative file paths.
 * Optionally applies model override to all codons.
 *
 * @param options.configPath - Path to the hank JSON configuration file
 * @param options.modelOverride - Optional model to override all codon models
 * @returns Object with validated codons array and optional global system prompt
 * @throws Error with detailed validation messages if config is invalid
 */
export function loadCodonSequence(options: {
  configPath: string;
  modelOverride?: string;
  harnessOverride?: string;
}): {
  codons: CodonConfig[];
  globalSystemPrompt: string | null;
} {
  const { configPath, modelOverride, harnessOverride } = options;
  const hank = HankDir.forConfig(configPath);
  try {
    // Load and validate hank file (apply model and harness overrides before validation when provided)
    const hankFile = loadHankFile({ hankPath: configPath, modelOverride, harnessOverride });
    const rawCodons = hankFile.hank;

    // Strict-ref preflight (spec 63 §3b): validate every authored ref BEFORE
    // any resolution and before the existence walk below — that walk READS
    // files, and a forbidden path must be rejected without ever being
    // touched. Three passes with three jobs, in a load-bearing order:
    // policy on raw strings (here), then resolution
    // (resolveCodonOrLoopPaths), then existence probes (validateCodonOrLoop).
    // Violations are collected, not thrown one at a time, so a broken hank
    // reports every bad ref at once.
    const preflightViolations: string[] = [];
    // The hank directory entity (hank-dir.ts) is created eagerly but is
    // itself LAZY — it spawns git and reads .gitignore only when a copy
    // TREE is first judged, i.e. once a copy source is classified a
    // DIRECTORY. A hank with no copy trees (or only file copies) never
    // touches git or .gitignore, and a broken root .gitignore only fails
    // hanks it governs — its throw propagates like any other loader read
    // error.
    for (const { codon, context } of codonsWithContext(rawCodons as CodonConfig[])) {
      for (const { field, raw, scanTree } of codonOwnRefs(codon)) {
        if (raw === "") continue; // surfaces as its own error downstream
        const ref = hank.ref(raw);
        // Tree validation checks the reference before walking its target.
        const violation = scanTree ? hank.validateCopyTree(ref) : ref.validate();
        if (violation) {
          preflightViolations.push(`${context}: ${field} ${refViolationMessage(violation)}`);
        }
      }
    }
    if (preflightViolations.length > 0) {
      throw new Error(`Codon configuration validation failed:\n${preflightViolations.join("\n")}`);
    }

    /**
     * Recursively resolve paths in a codon configuration.
     * Handles both Codon and Loop types.
     * Works with transformed types (after Zod parsing).
     */
    function resolveCodonOrLoopPaths(config: CodonConfig): CodonConfig {
      // If it's a loop, resolve paths in nested codons
      if (config.type === "loop") {
        return {
          ...config,
          codons: config.codons.map((codon) => resolveCodonOrLoopPaths(codon) as Codon),
        };
      }

      // It's a codon - resolve its paths
      const resolved = { ...config };

      // Handle promptFile - can be string or array (keep scalar/array shape)
      if (resolved.promptFile) {
        resolved.promptFile = Array.isArray(resolved.promptFile)
          ? resolved.promptFile.map((file: string) => hank.ref(file).path)
          : hank.ref(resolved.promptFile).path;
      }

      // Handle appendSystemPromptFile - can be string or array (keep scalar/array shape)
      if (resolved.appendSystemPromptFile) {
        resolved.appendSystemPromptFile = Array.isArray(resolved.appendSystemPromptFile)
          ? resolved.appendSystemPromptFile.map((file: string) => hank.ref(file).path)
          : hank.ref(resolved.appendSystemPromptFile).path;
      }

      // Handle rigSetup - resolve paths for copy operations
      if (resolved.rigSetup) {
        resolved.rigSetup = resolved.rigSetup.map((item: RigSetupItem) => {
          if (item.type === "copy" && item.copy) {
            return {
              ...item,
              copy: {
                from: hank.ref(item.copy.from).path,
                to: item.copy.to, // Keep 'to' as relative to projectPath
              },
            };
          }
          return item;
        });
      }

      return resolved;
    }

    const resolvedConfig = rawCodons.map((config) =>
      resolveCodonOrLoopPaths(config as CodonConfig),
    );

    // Validate file existence and readability
    // Note: Model validation happens at a later stage via LLMProviderRegistry
    const validationErrors: string[] = [];

    /**
     * Recursively validate a codon or loop configuration.
     * @param config - Codon or Loop to validate
     * @param context - Context string for error messages (e.g., "Loop 'my-loop' > Codon 'write-code'")
     * @param index - Index of the codon within its parent
     * @param isInLoop - Whether this codon is inside a loop
     */
    function validateCodonOrLoop(
      config: CodonConfig,
      context: string,
      index: number,
      _isInLoop = false,
    ): void {
      if (config.type === "loop") {
        // Validate loop's nested codons recursively
        for (const [codonIndex, codon] of config.codons.entries()) {
          const codonContext = `Loop '${config.id}' > Codon ${codonIndex + 1} (${codon.id})`;
          validateCodonOrLoop(codon, codonContext, codonIndex, true);
        }
        return;
      }

      // It's a codon - validate it
      // Validate prompt file fields: each entry must be a readable regular file
      const promptFileFields = [
        ["promptFile", config.promptFile],
        ["appendSystemPromptFile", config.appendSystemPromptFile],
      ] as const;
      for (const [field, value] of promptFileFields) {
        for (const file of normalizeRefField(value)) {
          const problem = checkRegularFile(file);
          if (problem) {
            validationErrors.push(`${context}: ${field} "${file}" ${problem.phrase}`);
          }
        }
      }

      // Validate rigSetup items
      if (config.rigSetup) {
        for (const [itemIndex, item] of config.rigSetup.entries()) {
          if (item.type === "copy" && item.copy) {
            // copy.from is already resolved against the config dir, so the
            // shared lexical predicate flags every spelling of the hank dir
            // ("." or "sub/.."); the physical comparison additionally catches
            // symlinks back to it, which matter here because this copy runs
            // against the live filesystem (pack snapshots instead).
            const source: HankRef = hank.refFromPath(item.copy.from);
            if (source.isRoot({ physical: true })) {
              // Copying the whole hank dir sweeps hank.json, prompts, and
              // any pack/runtime artifacts sitting next to it into the rig;
              // it also cannot be represented faithfully in a packed bundle.
              validationErrors.push(
                `${context}, rig setup item ${itemIndex + 1}: copy source "${
                  item.copy.from
                }" is the hank directory itself; move the files into a subdirectory and copy that`,
              );
            } else if (!fs.existsSync(item.copy.from)) {
              validationErrors.push(
                `${context}, rig setup item ${itemIndex + 1}: source path "${
                  item.copy.from
                }" does not exist`,
              );
            }
          }
        }
      }

      // Validate sentinels
      if (config.sentinels && config.sentinels.length > 0) {
        const seenSentinelIds = new Set<string>();

        for (const [sentIndex, entry] of config.sentinels.entries()) {
          const entryLabel = `Codon ${index + 1} (${config.id}), sentinel ${sentIndex + 1}`;

          // Extract sentinel config to check ID
          let sentinelConfig: unknown;
          if (typeof entry.sentinelConfig === "string") {
            // File reference - resolve and load
            if (entry.sentinelConfig === "") {
              const severity = entry.settings?.failCodonIfNotLoaded ? "ERROR" : "WARNING";
              validationErrors.push(
                `${entryLabel}: Sentinel config file reference is empty [${severity}]`,
              );
              continue;
            }
            const configRef: HankRef = hank.ref(entry.sentinelConfig);
            const resolvedPath = configRef.path;

            const problem = checkRegularFile(resolvedPath, { read: false });
            if (problem) {
              const severity = entry.settings?.failCodonIfNotLoaded ? "ERROR" : "WARNING";
              validationErrors.push(
                problem.kind === "missing"
                  ? `${entryLabel}: Sentinel config file not found: ${entry.sentinelConfig} [${severity}]`
                  : `${entryLabel}: Sentinel config ${entry.sentinelConfig} ${problem.phrase} [${severity}]`,
              );
              continue; // Skip further validation for this sentinel
            }

            let parsedJson: unknown;
            try {
              const content = configRef.readText({
                what: "Sentinel config file",
              }).text;
              parsedJson = JSON.parse(content);
            } catch (error) {
              const severity = entry.settings?.failCodonIfNotLoaded ? "ERROR" : "WARNING";
              const errorMsg = error instanceof Error ? error.message : String(error);
              validationErrors.push(
                `${entryLabel}: Failed to parse sentinel config file ${entry.sentinelConfig}: ${errorMsg} [${severity}]`,
              );
              continue;
            }

            // Schema-validate BEFORE extracting refs, so ref extraction runs
            // on a known shape instead of poking at unvalidated JSON.
            const parsed = sentinelConfigSchema.safeParse(parsedJson);
            if (!parsed.success) {
              const severity = entry.settings?.failCodonIfNotLoaded ? "ERROR" : "WARNING";
              const issues = parsed.error.issues
                .map((i) => `${i.path.join(".")}: ${i.message}`)
                .join("; ");
              validationErrors.push(
                `${entryLabel}: Invalid sentinel config ${entry.sentinelConfig}: ${issues} [${severity}]`,
              );
              continue;
            }
            sentinelConfig = parsed.data;

            // Strict-ref policy for the config's OWN refs. Anchor rule
            // (mirrored in SentinelConfigLoader.loadConfigsForCodon): a
            // file-based config's refs resolve from the config file's own
            // directory; the hank dir stays the containment anchor.
            const severity = entry.settings?.failCodonIfNotLoaded ? "ERROR" : "WARNING";
            const ownRefBase = path.dirname(resolvedPath);
            for (const { field, raw } of sentinelOwnRefs(parsed.data)) {
              const violation = hank.ref(raw, { baseDir: ownRefBase }).validate();
              if (violation) {
                validationErrors.push(
                  `${entryLabel}: ${field} ${refViolationMessage(violation)} [${severity}]`,
                );
              }
            }
          } else {
            // Inline config: refs anchor at the hank dir (mirrored in
            // SentinelConfigLoader.loadConfigsForCodon). The schema already
            // rejected non-portable and escaping spellings for inline
            // configs; this catches symlinks (R3), which need the filesystem.
            const severity = entry.settings?.failCodonIfNotLoaded ? "ERROR" : "WARNING";
            for (const { field, raw } of sentinelOwnRefs(entry.sentinelConfig)) {
              const violation = hank.ref(raw).validate();
              if (violation) {
                validationErrors.push(
                  `${entryLabel}: ${field} ${refViolationMessage(violation)} [${severity}]`,
                );
              }
            }
            sentinelConfig = entry.sentinelConfig;
          }

          // Check for duplicate sentinel IDs
          if (sentinelConfig && typeof sentinelConfig === "object" && "id" in sentinelConfig) {
            const sentinelId = (sentinelConfig as { id: string }).id;
            if (seenSentinelIds.has(sentinelId)) {
              validationErrors.push(
                `${entryLabel}: Duplicate sentinel ID '${sentinelId}' in codon ${config.id}`,
              );
            }
            seenSentinelIds.add(sentinelId);
          }

          // A sentinel model written wrongly is a config error. One whose
          // harness check failed (no credentials, unknown to its provider)
          // is reported at startup and skipped at runtime, as sentinels
          // with an unavailable provider always were (spec 72).
          const sentinelModel =
            sentinelConfig && typeof sentinelConfig === "object" && "model" in sentinelConfig
              ? (sentinelConfig as { model: unknown }).model
              : undefined;
          if (typeof sentinelModel === "string") {
            const check = Models.current().check(sentinelModel, "sentinel");
            if (!check.ok && check.stage === "name") {
              validationErrors.push(
                `${entryLabel}: Invalid sentinel model '${sentinelModel}': ${check.message} [ERROR]`,
              );
            }
          }
        }
      }
    }

    // Validate all top-level items
    for (const [index, config] of resolvedConfig.entries()) {
      const context =
        config.type === "loop"
          ? `Loop ${index + 1} (${config.id})`
          : `Codon ${index + 1} (${config.id})`;
      validateCodonOrLoop(config as CodonConfig, context, index);
    }

    if (validationErrors.length > 0) {
      throw new Error(`Codon configuration validation failed:\n${validationErrors.join("\n")}`);
    }

    // Transform string IDs to CodonId branded types (recursively for loops)
    function transformIds(config: CodonConfig): CodonConfig {
      if (config.type === "loop") {
        return {
          ...config,
          id: CodonId(config.id as string),
          codons: config.codons.map((codon) => transformIds(codon) as Codon),
        };
      }
      return {
        ...config,
        id: CodonId(config.id as string),
      };
    }

    // Load the global system prompt through the same hank directory.
    const globalSystemPrompt = readGlobalSystemPrompt(hankFile, hank);

    return {
      codons: resolvedConfig.map((config) => transformIds(config as CodonConfig)),
      globalSystemPrompt,
    };
  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`Failed to load codon config from ${configPath}: ${error.message}`);
    }
    throw error;
  } finally {
    hank.dispose();
  }
}

// -------------
// Enhanced Validation
// -------------

export interface ValidationResult {
  codons: CodonConfig[];
  globalSystemPrompt: string | null;
  /** Hank metadata (name, version, etc.) from the hank file */
  hankMeta?: HankMeta;
  /** Map of codon ID to total prompt line count (sum of all prompt files) */
  promptLineCounts: Map<string, number>;
  codonCount: number;
  promptFileCount: number;
  systemPromptFileCount: number;
  rigSetupCount: number;
  trackingCodonCount: number;
  checkpointCodonCount: number;
  warnings: string[];
  environmentVariables: {
    fromSystem: Record<string, string>;
    fromCodons: Array<{
      codonId: string;
      codonName: string;
      variables: Record<string, string>;
    }>;
  };
  /** Hank-level budget config for display in the budget resolution table */
  hankBudget?: {
    maxDollars?: number;
    maxTimeSeconds?: number;
    allocation?: AllocationMode;
    shares?: Record<string, number>;
    onExceeded?: OnExceededPolicy;
  };
}

/**
 * Validate required environment variables are set.
 * Checks both the direct variable name and the HANKWEAVE_ prefixed version.
 * Returns { valid: boolean, missing: string[] }
 */
export function validateRequiredEnv(requiredEnv: string[] | undefined): {
  valid: boolean;
  missing: string[];
} {
  if (!requiredEnv || requiredEnv.length === 0) {
    return { valid: true, missing: [] };
  }

  const missing = requiredEnv.filter((key) => {
    // Check both direct and HANKWEAVE_ prefixed versions
    const directValue = process.env[key];
    const prefixedValue = process.env[`HANKWEAVE_${key}`];
    const value = directValue || prefixedValue;
    return value === undefined || value === "";
  });

  return { valid: missing.length === 0, missing };
}

/**
 * Validate required host tools (`requirements.tools`) resolve on PATH.
 * Returns { valid: boolean, missing: string[] }
 */
export function validateRequiredTools(
  requiredTools: string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): {
  valid: boolean;
  missing: string[];
} {
  if (!requiredTools || requiredTools.length === 0) {
    return { valid: true, missing: [] };
  }
  const missing = requiredTools.filter((name) => findOnPath(name, env) === null);
  return { valid: missing.length === 0, missing };
}

/**
 * Validate hank configuration with enhanced checks.
 *
 * This performs all the validation of loadCodonSequence plus additional
 * checks that are useful for pre-flight validation but not strictly
 * required for running.
 *
 * @param options.configPath - Path to configuration file
 * @param options.executionPath - Execution directory for relative path resolution
 * @param options.logger - Logger instance for writing self-test logs
 * @param options.modelOverride - Optional model to override all codon models
 * @returns Validation result with statistics and warnings
 * @throws Error with detailed messages if validation fails
 */
export async function validateHank(options: {
  configPath: string;
  executionPath: string;
  logger: Logger;
  modelOverride?: string;
  /** The operator's harness for every codon (resolveSettings: --harness > env > hankweave.json). */
  harnessOverride?: string;
  /**
   * Skip the per-model harness self-tests (SDK availability + credentials).
   * Used in replay mode: replay never contacts a provider, so requiring API
   * keys for every model in the hank would make replays non-hermetic.
   */
  skipSelfTests?: boolean;
  /**
   * The run's resolved budget from every config layer (runtime, hank, CLI):
   * a dollar ceiling puts every codon under a dollar budget, and
   * `unpricedModels: "refuse"` turns an unpriced model under one into an error.
   */
  budgetPolicy?: { maxDollars?: number; unpricedModels?: "estimate" | "refuse" };
}): Promise<ValidationResult> {
  const {
    configPath,
    executionPath,
    logger,
    modelOverride,
    harnessOverride,
    skipSelfTests,
    budgetPolicy,
  } = options;
  const hank = HankDir.forConfig(configPath);

  // Load hank file first to get requirements
  const hankFile = loadHankFile({ hankPath: configPath, modelOverride, harnessOverride });
  const fallbackHarness = defaultCodonHarness();

  // Validate required environment variables early (fail fast)
  if (hankFile.requirements?.env) {
    const envValidation = validateRequiredEnv(hankFile.requirements.env);
    if (!envValidation.valid) {
      throw new Error(
        `Missing required environment variables: ${envValidation.missing.join(", ")}\n` +
          `These are declared in the hank's requirements.env field.`,
      );
    }
  }

  // Validate required host tools early (fail fast) — rig commands run
  // through `sh -c`, so a tool the author declared but PATH cannot resolve
  // would only surface mid-run as a failed rigSetup.
  if (hankFile.requirements?.tools) {
    const toolValidation = validateRequiredTools(hankFile.requirements.tools);
    if (!toolValidation.valid) {
      throw new Error(
        `Missing required tools on PATH: ${toolValidation.missing.join(", ")}\n` +
          `These are declared in the hank's requirements.tools field. Either remove the dependency as a requirement if it is not needed, or install it first`,
      );
    }
  }

  // Validate required harnesses early (fail fast), like tools: pi in this
  // build, HANKWEAVE_OMP for omp, an installed adapter for an ACP harness.
  if (hankFile.requirements?.harnesses) {
    const missing = hankFile.requirements.harnesses.flatMap((id) => {
      const why = harnessUnavailable(id);
      return why ? [`  ${id}: ${why}`] : [];
    });
    if (missing.length > 0) {
      throw new Error(
        `Required harnesses are not available:\n${missing.join("\n")}\n` +
          "These are declared in the hank's requirements.harnesses field.",
      );
    }
  }

  const { codons, globalSystemPrompt } = loadCodonSequence({
    configPath,
    modelOverride,
    harnessOverride,
  });

  const result: ValidationResult = {
    codons,
    globalSystemPrompt,
    hankMeta: hankFile.meta,
    promptLineCounts: new Map<string, number>(),
    codonCount: 0, // Will be counted recursively
    promptFileCount: 0,
    systemPromptFileCount: 0,
    rigSetupCount: 0,
    trackingCodonCount: 0,
    checkpointCodonCount: 0,
    warnings: [],
    environmentVariables: {
      fromSystem: {},
      fromCodons: [],
    },
    hankBudget: hankFile.overrides?.budget,
  };

  // Report the HANKWEAVE_ overlay the server would apply to codon environments.
  for (const { name, value } of hankweaveEnvEntries()) {
    result.environmentVariables.fromSystem[name] = value;
  }

  /**
   * Recursively validate and collect statistics from a codon or loop.
   * @param config - Codon or Loop to validate
   * @param context - Context string for error messages (e.g., "Loop 'my-loop' > Codon 'write-code'")
   * @param topLevelIndex - Index within top-level codons array (for continuation mode checks)
   * @param isTopLevel - Whether this is a top-level config (not nested in a loop)
   * @param codonIds - Set to track duplicate IDs across all codons
   * @param codonNames - Set to track duplicate names (for warnings)
   */
  async function validateCodonOrLoopRecursive(
    config: CodonConfig,
    context: string,
    topLevelIndex: number,
    isTopLevel: boolean,
    codonIds: Set<string>,
    codonNames: Set<string>,
  ): Promise<void> {
    if (config.type === "loop") {
      const loopLabel = context || `Loop ${topLevelIndex + 1} (${config.id})`;

      // Check for duplicate loop ID at top level
      if (codonIds.has(config.id)) {
        throw new Error(`${loopLabel}: Duplicate loop ID "${config.id}"`);
      }
      codonIds.add(config.id);

      // Validate codons within loop have unique IDs
      const loopCodonIds = new Set<string>();
      for (const codon of config.codons) {
        if (loopCodonIds.has(codon.id)) {
          throw new Error(`${loopLabel}: Duplicate codon ID "${codon.id}" within loop`);
        }
        loopCodonIds.add(codon.id);
      }

      // ContextExceeded loops cannot have codons with fresh continuationMode
      // This would cause infinite loops since context never builds up
      if (config.terminateOn.type === "contextExceeded") {
        for (const codon of config.codons) {
          if (codon.continuationMode === "fresh") {
            throw new Error(
              `${loopLabel}: Loop with contextExceeded termination cannot contain codons with continuationMode "fresh". ` +
                `Codon "${codon.name}" (${codon.id}) has continuationMode "fresh", which would prevent context from building up ` +
                `and cause an infinite loop. Change to "continue-previous" to allow context to accumulate.`,
            );
          }
        }
      }

      // Validate model compatibility within loop codons
      for (const [codonIndex, codon] of config.codons.entries()) {
        if (codon.continuationMode === "continue-previous" && codonIndex > 0) {
          const previousCodon = config.codons[codonIndex - 1];
          if (codon.model.modelId !== previousCodon.model.modelId) {
            throw new Error(
              `${loopLabel} > Codon ${codonIndex + 1} (${
                codon.id
              }): Cannot use continuationMode "continue-previous" when model differs from previous codon in loop. ` +
                `Different models cannot share the same session ID. Change to "fresh" to start a new conversation with a different model.`,
            );
          }
          const harness = codon.harness ?? fallbackHarness;
          const previousHarness = previousCodon.harness ?? fallbackHarness;
          if (harness !== previousHarness) {
            throw new Error(
              `${loopLabel} > Codon ${codonIndex + 1} (${codon.id}): Cannot use continuationMode "continue-previous" ` +
                `when the harness differs from the previous codon in the loop ('${harness}' after '${previousHarness}'): ` +
                `one harness can't open another's session. Change to "fresh", or run both on one harness.`,
            );
          }
        }
      }

      // Recursively validate each codon in the loop
      for (const [codonIndex, codon] of config.codons.entries()) {
        const codonContext = `Loop '${config.id}' > Codon ${codonIndex + 1} (${codon.id})`;
        await validateCodonOrLoopRecursive(
          codon,
          codonContext,
          codonIndex,
          false, // Not top-level
          codonIds,
          codonNames,
        );
      }

      return;
    }

    // It's a codon - validate all codon-specific logic
    const codon = config;
    const codonLabel = context || `Codon ${topLevelIndex + 1} (${codon.id})`;

    // Check for duplicate IDs
    if (codonIds.has(codon.id)) {
      throw new Error(`${codonLabel}: Duplicate codon ID "${codon.id}"`);
    }
    codonIds.add(codon.id);

    // Warn about duplicate names (not fatal)
    if (codonNames.has(codon.name)) {
      result.warnings.push(`${codonLabel}: Duplicate codon name "${codon.name}"`);
    }
    codonNames.add(codon.name);

    // Warn about rig setup in loop codons without allowFailure flag
    if (!isTopLevel && codon.rigSetup && codon.rigSetup.length > 0) {
      const hasItemsWithoutAllowFailure = codon.rigSetup.some((item) => !item.allowFailure);

      if (hasItemsWithoutAllowFailure) {
        result.warnings.push(
          `${codonLabel}: rigSetup in loop codon should use 'allowFailure: true' ` +
            `to prevent loop termination on setup failures. This is especially important ` +
            `if subsequent iterations might fail (e.g., trying to copy files to where they already exist).`,
        );
      }
    }

    // Warn about loop codons that abort on failure (the default).
    // Inside a long-running loop, a single transient blip (e.g. an idle-timeout
    // abort or a one-off provider error) will park or terminate the entire run.
    // Loop-body codons usually want bounded retry or ignore-and-continue instead.
    if (!isTopLevel && (codon.onFailure === undefined || codon.onFailure === "abort")) {
      const policy = codon.onFailure === undefined ? "defaults to" : "uses";
      result.warnings.push(
        `${codonLabel}: loop codon ${policy} 'onFailure: abort'. ` +
          `A single transient failure (idle timeout, one-off provider error) on any iteration ` +
          `will halt the entire loop run. Consider 'onFailure: retry' (with retryConfig for bounded attempts) ` +
          `or 'onFailure: ignore' to keep the loop progressing across transient blips.`,
      );
    }

    // Increment codon count
    result.codonCount++;

    // Collect codon environment variables
    if (codon.env && Object.keys(codon.env).length > 0) {
      result.environmentVariables.fromCodons.push({
        codonId: codon.id,
        codonName: codon.name,
        variables: codon.env,
      });
    }

    // Count prompt files and their line counts
    if (codon.promptFile) {
      const files = Array.isArray(codon.promptFile) ? codon.promptFile : [codon.promptFile];
      result.promptFileCount += files.length;

      let totalLines = 0;
      // Verify files are readable (loadCodonSequence checks existence) and count lines
      for (const file of files) {
        try {
          const prompt: HankRef = hank.refFromPath(file);
          const { text, bytes } = await prompt.inspect();
          if (bytes === 0) {
            result.warnings.push(`${codonLabel}: Prompt file "${file}" is empty`);
          }
          if (bytes > 1024 * 1024) {
            // 1MB
            result.warnings.push(
              `${codonLabel}: Prompt file "${file}" is large (${(bytes / 1024 / 1024).toFixed(
                2,
              )}MB)`,
            );
          }
          // Count lines in the file
          totalLines += text.split("\n").length;
        } catch (error) {
          // Should not happen as loadCodonSequence already checked
          throw new Error(`${codonLabel}: Cannot stat prompt file "${file}": ${error}`);
        }
      }
      // Store total line count for this codon
      result.promptLineCounts.set(codon.id, totalLines);
    }

    // Count system prompt files
    if (codon.appendSystemPromptFile) {
      const files = Array.isArray(codon.appendSystemPromptFile)
        ? codon.appendSystemPromptFile
        : [codon.appendSystemPromptFile];
      result.systemPromptFileCount += files.length;
    }

    // Validate rig setup
    if (codon.rigSetup) {
      result.rigSetupCount += codon.rigSetup.length;

      for (const [itemIndex, item] of codon.rigSetup.entries()) {
        if (item.type === "copy" && item.copy) {
          // Check source exists (already done by loadCodonSequence). What
          // the hank's ignore rules will drop from a DIRECTORY source is a
          // warning here
          if (fs.statSync(item.copy.from, { throwIfNoEntry: false })?.isDirectory()) {
            const ignored = hank.scanIgnored(item.copy.from);
            if (ignored.length > 0) {
              const source = toPosix(path.relative(hank.root, item.copy.from));
              result.warnings.push(
                `${codonLabel}: Copy source "${source}": ${describeIgnoredEntries(ignored)}`,
              );
            }
          }
          // Judge the target with the predicate the rig copy itself uses, so
          // validation and run time cannot disagree (absolute paths, escapes,
          // and protected workspace names are all rejected here)
          let targetPath: string;
          try {
            targetPath = workspaceMutationPath(executionPath, item.copy.to);
          } catch (error) {
            throw new Error(
              `${codonLabel}, rig setup item ${itemIndex + 1}: ` +
                `Invalid target path "${item.copy.to}": ${(error as Error).message}`,
            );
          }

          // Warn if target already exists
          if (fs.existsSync(targetPath)) {
            result.warnings.push(
              `${codonLabel}: Copy target "${item.copy.to}" already exists and will be overwritten`,
            );
          }
        } else if (item.type === "command" && item.command) {
          // Basic command validation
          const command = item.command.run.trim();
          if (!command) {
            throw new Error(`${codonLabel}, rig setup item ${itemIndex + 1}: Empty command`);
          }

          // Warn about potentially dangerous commands
          const dangerousPatterns = [
            /rm\s+-rf\s+\//, // rm -rf /
            /rm\s+-rf\s+~/, // rm -rf ~
            />\s*\/dev\/sda/, // Writing to disk devices
            /format\s+/i, // Format commands
            /del\s+\/s\s+\/q\s+c:/i, // Windows delete
          ];

          for (const pattern of dangerousPatterns) {
            if (pattern.test(command)) {
              result.warnings.push(
                `${codonLabel}: Potentially dangerous command detected: "${command}"`,
              );
              break;
            }
          }
        }
      }
    }

    // Count codons with file tracking
    if (codon.checkpointedFiles && codon.checkpointedFiles.length > 0) {
      result.trackingCodonCount++;
      result.checkpointCodonCount++;
    }

    // Validate continuation mode - only for top-level codons
    if (isTopLevel) {
      if (codon.continuationMode === "continue-previous" && topLevelIndex === 0) {
        result.warnings.push(
          `${codonLabel}: First codon has continuationMode "continue-previous" but there's no previous codon`,
        );
      }

      // Check codon dependencies
      if (codon.continuationMode === "continue-previous" && topLevelIndex > 0) {
        const previousConfig = codons[topLevelIndex - 1];

        // Cannot continue from a contextExceeded loop
        // The loop only terminates when context is exhausted, so there's nothing to continue from
        if (
          previousConfig.type === "loop" &&
          previousConfig.terminateOn.type === "contextExceeded"
        ) {
          throw new Error(
            `${codonLabel}: Cannot use continuationMode "continue-previous" after a loop with contextExceeded termination. ` +
              `Loop "${previousConfig.name}" (${previousConfig.id}) terminates only when context is exhausted, ` +
              `meaning there's no meaningful conversation to continue. Change to "fresh" to start a new conversation.`,
          );
        }

        // Cannot continue from a codon with exhaustWithPrompt
        // The codon only completes when context is exhausted, so there's nothing to continue from
        if (previousConfig.type === "codon" && previousConfig.exhaustWithPrompt) {
          throw new Error(
            `${codonLabel}: Cannot use continuationMode "continue-previous" after a codon with exhaustWithPrompt. ` +
              `Codon "${previousConfig.name}" (${previousConfig.id}) only completes when context is exhausted, ` +
              `meaning there's no meaningful conversation to continue. Change to "fresh" to start a new conversation.`,
          );
        }

        // Cannot continue from a loop containing a codon with exhaustWithPrompt (last codon in the loop)
        if (previousConfig.type === "loop") {
          const lastCodonInLoop = previousConfig.codons[previousConfig.codons.length - 1];
          if (lastCodonInLoop.exhaustWithPrompt) {
            throw new Error(
              `${codonLabel}: Cannot use continuationMode "continue-previous" after a loop whose last codon has exhaustWithPrompt. ` +
                `Loop "${previousConfig.name}" (${previousConfig.id}) ends with codon "${lastCodonInLoop.id}" which exhausts context, ` +
                `meaning there's no meaningful conversation to continue. Change to "fresh" to start a new conversation.`,
            );
          }
        }

        // Determine which codon to check based on whether previous config is a loop or codon
        let codonToCheck: Codon;
        let warningContext: string;

        if (previousConfig.type === "loop") {
          // For loops, check the last codon in the loop
          codonToCheck = previousConfig.codons[previousConfig.codons.length - 1];
          warningContext = `Continues from previous loop "${previousConfig.id}" whose last codon "${codonToCheck.id}"`;
        } else {
          codonToCheck = previousConfig;
          warningContext = `Continues from previous codon "${codonToCheck.id}"`;
        }

        // Error if models don't match - cannot share session ID between different models
        if (codon.model.modelId !== codonToCheck.model.modelId) {
          throw new Error(
            `${codonLabel}: Cannot use continuationMode "continue-previous" when model differs from previous codon. ` +
              `Different models cannot share the same session ID. Change to "fresh" to start a new conversation with a different model.`,
          );
        }
        const harness = codon.harness ?? fallbackHarness;
        const previousHarness = codonToCheck.harness ?? fallbackHarness;
        if (harness !== previousHarness) {
          throw new Error(
            `${codonLabel}: Cannot use continuationMode "continue-previous" when the harness differs from the ` +
              `previous codon ('${harness}' after '${previousHarness}'): one harness can't open another's session. ` +
              `Change to "fresh", or run both on one harness.`,
          );
        }

        // Warn if the codon doesn't produce output that might be needed
        if (!codonToCheck.checkpointedFiles || codonToCheck.checkpointedFiles.length === 0) {
          result.warnings.push(`${codonLabel}: ${warningContext} doesn't checkpoint any files`);
        }
      }
    }
  }

  // Additional validation checks
  const codonIds = new Set<string>();
  const codonNames = new Set<string>();

  // Recursively validate all codons and loops
  for (const [index, config] of codons.entries()) {
    await validateCodonOrLoopRecursive(
      config,
      "", // No context for top-level
      index,
      true, // Is top-level
      codonIds,
      codonNames,
    );
  }

  // Global warnings
  if (result.codonCount === 0) {
    throw new Error("Configuration must contain at least one codon");
  }

  // Warn about dangerous pattern: onFailure: "ignore" followed by continuationMode: "continue-previous"
  // This only checks top-level codons - inside loops the pattern may be intentional
  for (let i = 0; i < codons.length - 1; i++) {
    const current = codons[i];
    const next = codons[i + 1];

    // Skip if current is a loop or next is a loop
    if (current.type === "loop" || next.type === "loop") continue;

    if (current.onFailure === "ignore" && next.continuationMode === "continue-previous") {
      result.warnings.push(
        `Codon '${current.name}' (${current.id}): This codon is set to 'onFailure: ignore', but the next codon ` +
          `'${next.name}' uses 'continuationMode: continue-previous'. If this codon fails, the conversation ` +
          `state may be inconsistent and the next codon may fail or behave unexpectedly.`,
      );
    }
  }

  // Harness prerequisites (SDK, credentials, the harness's own catalog) were
  // checked per model before any config was parsed (spec 72: Models.load);
  // a failure there already failed the model's validation above.
  if (skipSelfTests) {
    logger.log("Skipping model harness checks (replay mode: no provider calls are made)");
  }

  // Budget preflight warnings
  const budgetWarnings = computeBudgetWarnings(hankFile.overrides?.budget, codons, {
    ceilingMaxDollars: budgetPolicy?.maxDollars,
  });
  result.warnings.push(...budgetWarnings);

  if (budgetPolicy?.unpricedModels === "refuse") {
    const unpriced = codonsUnderDollarBudget(hankFile.overrides?.budget, codons, {
      ceilingMaxDollars: budgetPolicy.maxDollars,
    }).filter((codon) => budgetPriceStatus(codon.model) === "unknown");
    if (unpriced.length > 0) {
      throw new Error(
        `Budget policy unpricedModels: "refuse": no catalog source has a price for ` +
          unpriced
            .map((c) => `'${c.model.providerId}/${c.model.modelId}' (codon '${c.id}')`)
            .join(", ") +
          ". Declare the price in a 'models' block, or set budget.unpricedModels to \"estimate\".",
      );
    }
  }

  return result;
}
