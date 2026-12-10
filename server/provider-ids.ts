/**
 * The explicit config-spelling prefix ("pi/<provider>/<model>") that
 * validateModel step 0 detects. It selects the pi runner and, for qualified
 * ids, preserves the provider/model identity without registry matching. The
 * explicit runner choice remains meaningful when other runtimes are added.
 *
 * Model-string grammar, owned below both the model catalog (server/llm) and
 * the harness so neither imports the other for it.
 */
export const PI_HARNESS = "pi" as const;

/** omp (oh-my-pi) over its RPC mode: a pi, run from the binary `HANKWEAVE_OMP` names. */
export const OMP_HARNESS = "omp" as const;

/** Claude Code over ACP (server/harness/acp), the first known ACP door. */
export const CLAUDE_CODE_HARNESS = "claude-code" as const;

/**
 * A codon harness id: `pi`, `omp`, a known ACP door (`claude-code`), or a
 * custom ACP harness hankweave.json declares. Lowercase, digits and hyphens.
 */
export type Harness = string;

/** The grammar every harness id follows, built in or custom. */
export const HARNESS_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * Providers whose models are priced under another provider's catalog id.
 *
 * `openai-codex` is pi's ChatGPT-login route to OpenAI's own models. The model
 * catalog (models.dev data) has no such provider, so pricing by the literal
 * key found nothing and every incremental `token.usage` for a codex codon read
 * $0 — budgets could not enforce until the codon's final result arrived with
 * pi's own total. Same models, same token prices: value them as `openai/*`.
 * This maps a provider for pricing only, never a spelling (spec 72).
 */
const PRICING_PROVIDER_ALIASES: Record<string, string> = { "openai-codex": "openai" };

/** The catalog provider whose records price (and describe) this provider's models. */
export function pricingProviderId(providerId: string): string {
  return PRICING_PROVIDER_ALIASES[providerId] ?? providerId;
}
