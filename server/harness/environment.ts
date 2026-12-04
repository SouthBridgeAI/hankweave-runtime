/**
 * The environment every codon harness runs a codon in, and the provider keys
 * hankweave reads from it: the HANKWEAVE_ env overlay (what a codon sees as
 * its environment) and the env vars that count as a provider's key. Pure:
 * no harness's runtime is needed to compute either, so a build without pi
 * (scripts/build-bundle.ts) keeps them.
 */
import { HANKWEAVE_ENV_UNSET, hankweaveEnvEntries } from "../hankweave-env.js";

interface ProviderCredentialConfig {
  envVars: readonly string[];
  runtimeProvider: string;
}

/**
 * Env vars whose keys hankweave hands the embedded Pi SDK as runtime keys
 * (they then take precedence over pi's on-disk credential store). Not a
 * credential gate: whether a provider has credentials is pi's own answer
 * (ModelRuntime.checkAuth), for every provider — see checkPiModel.
 *
 * Anthropic's API-key and OAuth-token variables support pi's `sk-ant-oat…`
 * detection. ANTHROPIC_AUTH_TOKEN is different: it always means bearer auth
 * and must stay in pi's native env resolution, below stored credentials.
 */
export const PROVIDER_CREDENTIALS: Record<string, ProviderCredentialConfig> = {
  anthropic: {
    envVars: ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"],
    runtimeProvider: "anthropic",
  },
  google: {
    envVars: ["GEMINI_API_KEY"],
    runtimeProvider: "google",
  },
  openai: {
    envVars: ["OPENAI_API_KEY"],
    runtimeProvider: "openai",
  },
  openrouter: {
    envVars: ["OPENROUTER_API_KEY"],
    runtimeProvider: "openrouter",
  },
  zai: {
    envVars: ["ZAI_API_KEY"],
    runtimeProvider: "zai",
  },
};

export function getConfiguredEnvValue(
  envVars: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (const envVar of envVars) {
    const value = env[envVar]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** Env delta applied wherever a codon's session reads an environment. */
export interface EnvOverlay {
  set: Record<string, string>;
  unset: string[];
}

/**
 * Compute the env delta the removed pi shim's child process used to inherit:
 * HANKWEAVE_-prefixed server vars pass through with the prefix stripped
 * (HANKWEAVE_RUNTIME_* server config and HANKWEAVE_SENTINEL_* secrets are
 * excluded; the literal value "unset" deletes the target var), then codon.env
 * overlays on top. The pi session runs in-process, so there is no child env to
 * build — the overlay is applied at the points the session reads an
 * environment: provider credential resolution and the bash tool's spawn env.
 */
export function buildEnvOverlay(codonEnv?: Record<string, string>): EnvOverlay {
  const set: Record<string, string> = {};
  const unset: string[] = [];
  for (const { name, value } of hankweaveEnvEntries()) {
    if (value === HANKWEAVE_ENV_UNSET) {
      unset.push(name);
    } else {
      set[name] = value;
    }
  }
  if (codonEnv) Object.assign(set, codonEnv);
  return { set, unset };
}

/** Apply an overlay to a base env without mutating it. codon.env wins over "unset". */
export function applyEnvOverlay(base: NodeJS.ProcessEnv, overlay: EnvOverlay): NodeJS.ProcessEnv {
  const env = { ...base, ...overlay.set };
  for (const key of overlay.unset) {
    if (!(key in overlay.set)) delete env[key];
  }
  return env;
}
