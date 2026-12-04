import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

/**
 * omp (oh-my-pi) as the codon runtime: `HANKWEAVE_OMP` names an omp binary,
 * and every live codon then runs on it over its RPC mode instead of on the
 * embedded pi SDK. A host that already carries omp (Langton) sets it so a
 * hank's codons run with the host's own models, keys and logins. A hank's
 * models keep their spelling: omp is a pi, so `pi/<provider>/<model>` and
 * `<provider>/<model>` both run there.
 */
export function ompBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.HANKWEAVE_OMP?.trim() || undefined;
}

/** One model as `omp models --json` lists it: only those omp has credentials for. */
export interface OmpModelRow {
  provider: string;
  id: string;
  selector: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: string[];
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}

/** How long `omp models` may take: it may refresh providers' model lists. */
const CATALOG_TIMEOUT_MS = 120_000;

const catalogs = new Map<string, OmpModelRow[]>();

/**
 * The models omp runs under `env`, asked once per binary and environment
 * (`omp models --json`). Synchronous because routing is: the catalog index
 * asks which providers a harness runs before anything is awaited.
 */
export function ompCatalog(bin: string, env: NodeJS.ProcessEnv): OmpModelRow[] {
  const key = createHash("sha256")
    .update(bin)
    .update(JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b))))
    .digest("hex");
  const cached = catalogs.get(key);
  if (cached) return cached;
  const ran = spawnSync(bin, ["models", "--json"], {
    env,
    encoding: "utf-8",
    timeout: CATALOG_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (ran.error)
    throw new Error(`omp models --json failed to start (${bin}): ${ran.error.message}`);
  if (ran.status !== 0) {
    const said = (ran.stderr || ran.stdout || "").trim().split("\n").slice(-5).join("\n");
    throw new Error(`omp models --json exited ${ran.status ?? ran.signal}: ${said}`);
  }
  const parsed: unknown = JSON.parse(ran.stdout);
  const models = (parsed as { models?: unknown }).models;
  const rows = (Array.isArray(models) ? models : []).filter(
    (row): row is OmpModelRow =>
      typeof row === "object" &&
      row !== null &&
      typeof (row as OmpModelRow).provider === "string" &&
      typeof (row as OmpModelRow).id === "string" &&
      (row as { kind?: unknown }).kind !== "image",
  );
  catalogs.set(key, rows);
  return rows;
}

/**
 * The row omp runs `<provider>/<modelId>` as, and the thinking level a
 * hankweave effort spelling ("<id>-high", "<id>-xhigh") carries: the
 * suffixed id when omp lists it, else its reasoning base at that level.
 */
export function findOmpModel(
  rows: readonly OmpModelRow[],
  provider: string,
  modelId: string,
): { row: OmpModelRow; thinking?: "high" | "xhigh" } | undefined {
  const exact = rows.find((row) => row.provider === provider && row.id === modelId);
  if (exact) return { row: exact };
  const effort = /^(.*)-(xhigh|high)$/.exec(modelId);
  if (!effort) return undefined;
  const base = rows.find((row) => row.provider === provider && row.id === effort[1]);
  return base?.reasoning ? { row: base, thinking: effort[2] as "high" | "xhigh" } : undefined;
}
