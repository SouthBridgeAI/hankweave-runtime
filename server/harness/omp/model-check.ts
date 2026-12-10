import type {
  HarnessCheckOptions,
  HarnessCheckResult,
  HarnessModelCheck,
  HarnessRow,
} from "../../llm/index.js";
import { OMP_HARNESS } from "../../provider-ids.js";
import { applyEnvOverlay, buildEnvOverlay } from "../environment.js";
import { findOmpModel, type OmpModelRow, ompCatalog } from "./catalog.js";

function toHarnessRow(row: OmpModelRow): HarnessRow {
  return {
    id: row.id,
    name: row.name,
    cost: row.cost && {
      input: row.cost.input,
      output: row.cost.output,
      cache_read: row.cost.cacheRead,
      cache_write: row.cost.cacheWrite,
    },
    limit: { context: row.contextWindow, output: row.maxTokens },
    reasoning: row.reasoning === true,
    input: row.input,
  };
}

/**
 * omp's answer to "can you run provider/model here?", for codons on the omp
 * harness (the default when `HANKWEAVE_OMP` is set): omp is a pi, so it
 * answers for the `pi/` spelling too. Its catalog is the models omp lists
 * under the run's environment, which are those it has credentials for (its
 * own logins and keys, the environment's keys), with omp's own prices and
 * limits.
 */
export class OmpModelCheck implements HarnessModelCheck {
  readonly harness = OMP_HARNESS;
  readonly label = "omp";

  constructor(private readonly bin: string) {}

  /**
   * The models omp lists under `env`; by default the environment a codon
   * runs omp in (the HANKWEAVE_ overlay applied), as the startup pre-pass
   * asks, so routing and the model check never read two different omps.
   */
  private rows(
    env: NodeJS.ProcessEnv = applyEnvOverlay(process.env, buildEnvOverlay()),
  ): OmpModelRow[] {
    return ompCatalog(this.bin, env);
  }

  providers(): readonly string[] {
    return [...new Set(this.rows().map((row) => row.provider))];
  }

  runs(provider: string): boolean {
    return this.rows().some((row) => row.provider === provider);
  }

  offlineRow(provider: string, modelId: string): HarnessRow | undefined {
    const found = findOmpModel(this.rows(), provider, modelId);
    return found && toHarnessRow(found.row);
  }

  async check(
    provider: string,
    modelId: string,
    env: NodeJS.ProcessEnv,
    _opts: HarnessCheckOptions,
  ): Promise<HarnessCheckResult> {
    let rows: OmpModelRow[];
    try {
      rows = this.rows(env);
    } catch (error) {
      return {
        ok: false,
        kind: "harness-unavailable",
        message: error instanceof Error ? error.message : String(error),
        candidates: [],
      };
    }
    const found = findOmpModel(rows, provider, modelId);
    if (found) return { ok: true, evidence: "omp models", row: toHarnessRow(found.row) };
    const ofProvider = rows.filter((row) => row.provider === provider);
    if (ofProvider.length === 0) {
      return {
        ok: false,
        kind: "no-credentials",
        message: `omp (${this.bin}) has no model of '${provider}' here: it has no key or login for it.`,
        candidates: [],
      };
    }
    return {
      ok: false,
      kind: "unknown-model",
      message: `omp lists no '${provider}/${modelId}'.`,
      candidates: ofProvider.slice(0, 12).map((row) => row.selector),
    };
  }
}
