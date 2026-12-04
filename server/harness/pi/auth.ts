/**
 * Credentials and the environment the embedded pi runtime sees.
 *
 * Two concerns live here because they are inseparable in practice: the
 * HANKWEAVE_ env overlay (what a codon's session reads as its environment)
 * and provider credential resolution over that environment (which env vars
 * count as a key, how pi's own auth resolution is consulted, and the
 * remediation text when nothing is found). PiSdkManager uses both at spawn
 * and self-test.
 */
import type { AuthContext } from "@earendil-works/pi-ai";
import { findEnvKeys } from "@earendil-works/pi-ai/compat";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getConfiguredEnvValue, PROVIDER_CREDENTIALS } from "../environment.js";
import { createPiModelRuntime } from "./model-catalog.js";
import { AMAZON_BEDROCK_PROVIDER_ID } from "./provider-ids.js";
import { readUserModelsJson } from "./routing.js";

/** Every env var pi reads an API key for this provider from, API-key names first. */
function piKeyEnvVars(provider: string): string[] {
  const everySet = new Proxy({}, { get: () => "set" }) as Record<string, string>;
  const names = findEnvKeys(provider, everySet) ?? [];
  return [...names].sort((a, b) => Number(b.endsWith("_API_KEY")) - Number(a.endsWith("_API_KEY")));
}

const BEDROCK_CREDENTIALS_HELP =
  "No AWS credentials visible to pi for Bedrock. Quickest: set " +
  "AWS_BEARER_TOKEN_BEDROCK (AWS Console → Bedrock → API keys → long-term key). " +
  "Enterprise: set AWS_PROFILE after `aws sso login`, or AWS_ACCESS_KEY_ID + " +
  "AWS_SECRET_ACCESS_KEY. Also set AWS_REGION. An on-disk default profile or " +
  "instance role alone is not detected on this route.";

/** Class E for the Pi route: what is missing and where Pi looked. */
export function piNoCredentialsMessage(provider: string): string {
  if (provider === AMAZON_BEDROCK_PROVIDER_ID) return BEDROCK_CREDENTIALS_HELP;
  const vars = piKeyEnvVars(provider);
  const where = "checked the environment, this codon's env block and Pi's auth store";
  return vars.length > 0
    ? `No credentials for provider '${provider}' (${where}). Set ${vars.join(" or ")}, or add the key in Pi's auth store.`
    : `No credentials for provider '${provider}' (${where}). Configure credentials for '${provider}' in Pi's auth store (pi login).`;
}

/**
 * A trimmed key value present in the effective env but not, with the same
 * value, in the real process.env — i.e. one only the codon env supplies.
 */
function codonOnlyEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  if (!value || process.env[name]?.trim() === value) return undefined;
  return value;
}

/** Hand hankweave's own credential env vars to the runtime; returns their provider ids. */
async function setHankweaveProviderKeys(
  modelRuntime: ModelRuntime,
  env: NodeJS.ProcessEnv,
): Promise<Set<string>> {
  const enforcedProviders = new Set<string>();
  for (const config of Object.values(PROVIDER_CREDENTIALS)) {
    enforcedProviders.add(config.runtimeProvider);
    const value = getConfiguredEnvValue(config.envVars, env);
    if (value) {
      await modelRuntime.setRuntimeApiKey(config.runtimeProvider, value);
    }
  }
  return enforcedProviders;
}

/**
 * Pi resolves every OTHER provider's key itself (deepseek, groq, xai, …) —
 * but from the real process.env. A key that exists only in the effective
 * codon env (codon.env / HANKWEAVE_-prefixed pass-through) must be injected
 * as a runtime key or the in-process session never sees it; the removed
 * shim's child process inherited these naturally. getProviders() is the full
 * composed catalog (built-ins + models.json config + extension-registered);
 * getRegisteredProviderIds() covers only extension registrations, which is
 * empty here (noExtensions) and would skip every built-in. Injection is
 * limited to values that differ from process.env so pi's own precedence
 * between env keys and its on-disk credential store is otherwise untouched.
 * Anthropic is handled by bindAnthropicAuthToEnv: findEnvKeys includes its
 * bearer-token variable, which must never be injected as an API key. Other
 * providers' discovered key vars can be injected without treating ambient
 * AWS/ADC auth as keys.
 */
async function setCodonEnvProviderKeys(
  modelRuntime: ModelRuntime,
  env: NodeJS.ProcessEnv,
  enforcedProviders: ReadonlySet<string>,
): Promise<void> {
  for (const { id: providerId } of modelRuntime.getProviders()) {
    if (enforcedProviders.has(providerId)) continue;
    const envVar = findEnvKeys(providerId, env as Record<string, string>)?.[0];
    const value = envVar ? codonOnlyEnvValue(env, envVar) : undefined;
    if (!value) continue;
    await modelRuntime.setRuntimeApiKey(providerId, value);
  }
}

/** The user's models.json provider blocks; none when it is missing or invalid. */
function userModelsProviders(): Record<string, unknown> {
  const user = readUserModelsJson();
  return user && user !== "invalid" ? (user.providers ?? {}) : {};
}

/** The env var a models.json apiKey of the form "$NAME" or "${NAME}" names. */
function apiKeyTemplateVar(apiKey: unknown): string | undefined {
  if (typeof apiKey !== "string") return undefined;
  const template = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(apiKey);
  return template?.[1] ?? template?.[2];
}

/**
 * Providers the user's models.json defines name their key as "$NAME" or
 * "${NAME}", which pi interpolates from process.env only; a key the codon
 * supplies in its env block is handed over the same way as above.
 */
async function setUserModelsProviderKeys(
  modelRuntime: ModelRuntime,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  for (const [providerId, config] of Object.entries(userModelsProviders())) {
    const name = apiKeyTemplateVar((config as { apiKey?: unknown }).apiKey);
    const value = name ? codonOnlyEnvValue(env, name) : undefined;
    if (!value) continue;
    await modelRuntime.setRuntimeApiKey(providerId, value);
  }
}

/**
 * Make pi's own Anthropic auth resolution read the codon's effective env.
 * Both checkAuth and requests must see the codon's env, including unsets.
 * Keep pi's resolver in charge of header choice and stored-credential
 * precedence; never turn ANTHROPIC_AUTH_TOKEN into a runtime API key.
 * Captures a snapshot rather than mutating process.env across sessions.
 */
function bindAnthropicAuthToEnv(modelRuntime: ModelRuntime, env: NodeJS.ProcessEnv): void {
  const anthropic = modelRuntime.getProvider("anthropic");
  const apiKeyAuth = anthropic?.auth.apiKey;
  if (!anthropic || !apiKeyAuth) return;
  const checkAuth = apiKeyAuth.check;
  const effectiveEnv = { ...env };
  const authContext = (ctx: AuthContext): AuthContext => ({
    ...ctx,
    env: async (name) => effectiveEnv[name]?.trim() || undefined,
  });
  modelRuntime.registerNativeProvider({
    ...anthropic,
    auth: {
      ...anthropic.auth,
      apiKey: {
        ...apiKeyAuth,
        ...(checkAuth && {
          check: (input) => checkAuth({ ...input, ctx: authContext(input.ctx) }),
        }),
        resolve: (input) => apiKeyAuth.resolve({ ...input, ctx: authContext(input.ctx) }),
      },
    },
  });
}

/**
 * pi ≥0.80.8 replaced the synchronous AuthStorage/ModelRegistry pair with the
 * async ModelRuntime facade. Runtime API keys are an in-memory overlay on top
 * of the runtime's credential store, so env-provided keys take precedence over
 * anything on disk. The runtime reads hankweave-owned catalog inputs (see
 * model-catalog.ts) and never touches the network itself. `runtime` is a
 * test seam: production callers let it default to createPiModelRuntime().
 */
export async function configureModelRuntime(
  env: NodeJS.ProcessEnv = process.env,
  runtime?: ModelRuntime,
): Promise<ModelRuntime> {
  const modelRuntime = runtime ?? (await createPiModelRuntime());
  bindAnthropicAuthToEnv(modelRuntime, env);
  const enforcedProviders = await setHankweaveProviderKeys(modelRuntime, env);
  await setCodonEnvProviderKeys(modelRuntime, env, enforcedProviders);
  await setUserModelsProviderKeys(modelRuntime, env);
  return modelRuntime;
}
