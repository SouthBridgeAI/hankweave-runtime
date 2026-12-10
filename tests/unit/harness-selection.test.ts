/**
 * Which harness a codon runs on (spec 73) and how that reaches model
 * validation: the operator's override > the codon's own > its loop's > the
 * hank's root `harness` > the run's default, and each codon spelling is
 * checked by its own harness's check only.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hankHarnesses, withEffectiveCodonSettings } from "../../server/config.js";
import { defaultCodonHarness, selectHarness } from "../../server/harness/dispatch.js";
import { modelHarnesses } from "../../server/harnesses.js";
import type { HarnessModelCheck, ModelCheck, RawModelConfigs } from "../../server/llm/index.js";
import { Models } from "../../server/llm/index.js";
import { collectModelSources } from "../../server/llm/internal/sources.js";
import { captureEnv, restoreEnv } from "../utils/env-test-helpers.js";

const codon = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  model: "anthropic/claude-haiku-4-5",
  continuationMode: "fresh",
  promptText: "x",
  ...extra,
});

const hank = {
  harness: "omp",
  hank: [
    codon("plain"),
    codon("own", { harness: "claude-code" }),
    {
      type: "loop",
      id: "l",
      harness: "pi",
      codons: [codon("in-loop"), codon("in-loop-own", { harness: "claude-code" })],
    },
  ],
};

type RawCodon = { id: string; harness?: string; codons?: RawCodon[] };
/** Each codon's harness in a rewritten hank (test fixtures: the shape is the one above). */
const harnessesOf = (raw: unknown): Record<string, string | undefined> => {
  const rewritten: { hank: RawCodon[] } = JSON.parse(JSON.stringify(raw));
  const out: Record<string, string | undefined> = {};
  for (const item of rewritten.hank) {
    for (const c of item.codons ?? [item]) out[c.id] = c.harness;
  }
  return out;
};

describe("withEffectiveCodonSettings", () => {
  it("resolves codon > loop > hank, and writes nothing for a codon with none", () => {
    expect(harnessesOf(withEffectiveCodonSettings(hank, {}))).toEqual({
      plain: "omp",
      own: "claude-code",
      "in-loop": "pi",
      "in-loop-own": "claude-code",
    });
    const noHankDefault = withEffectiveCodonSettings({ hank: [codon("a")] }, {});
    expect(harnessesOf(noHankDefault)).toEqual({ a: undefined });
  });

  it("lets the operator's override beat every hank-level choice", () => {
    expect(harnessesOf(withEffectiveCodonSettings(hank, { harnessOverride: "pi" }))).toEqual({
      plain: "pi",
      own: "pi",
      "in-loop": "pi",
      "in-loop-own": "pi",
    });
  });

  it("does not change its input", () => {
    const before = JSON.stringify(hank);
    withEffectiveCodonSettings(hank, { harnessOverride: "pi", modelOverride: "openai/gpt-5" });
    expect(JSON.stringify(hank)).toBe(before);
  });
});

describe("hankHarnesses", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hank-harnesses-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (raw: unknown): string => {
    const file = path.join(dir, "hank.json");
    fs.writeFileSync(file, JSON.stringify(raw));
    return file;
  };

  it("lists each codon's harness once, in plan order, loops included", () => {
    expect(hankHarnesses(write(hank), { fallback: "pi" })).toEqual(["omp", "claude-code", "pi"]);
  });

  it("gives a codon that names none the run's default", () => {
    const file = write({ hank: [codon("a"), codon("b", { harness: "claude-code" })] });
    expect(hankHarnesses(file, { fallback: "omp" })).toEqual(["omp", "claude-code"]);
  });

  it("follows the operator's override", () => {
    expect(hankHarnesses(write(hank), { harnessOverride: "pi", fallback: "omp" })).toEqual(["pi"]);
  });
});

describe("collectModelSources harnesses", () => {
  const byOrigin = (
    raw: RawModelConfigs,
    options: { cliHarness?: string; env?: NodeJS.ProcessEnv } = {},
  ) =>
    Object.fromEntries(
      collectModelSources(raw, { cliHarness: options.cliHarness, env: options.env ?? {} })
        .occurrences.filter((o) => o.use === "codon")
        .map((o) => [o.origin, o.harness]),
    );

  it("matches loadHankFile's resolution", () => {
    expect(byOrigin({ hank })).toEqual({
      "codon 'plain'": "omp",
      "codon 'own'": "claude-code",
      "codon 'in-loop'": "pi",
      "codon 'in-loop-own'": "claude-code",
    });
  });

  it("applies the operator's harness in resolveSettings' precedence", () => {
    const all = (h: string) => ({
      "codon 'plain'": h,
      "codon 'own'": h,
      "codon 'in-loop'": h,
      "codon 'in-loop-own'": h,
    });
    const runtime = { harness: "pi" };
    expect(byOrigin({ hank, runtime })).toEqual(all("pi"));
    expect(byOrigin({ hank, runtime }, { env: { HANKWEAVE_RUNTIME_HARNESS: "omp" } })).toEqual(
      all("omp"),
    );
    expect(
      byOrigin(
        { hank, runtime },
        { cliHarness: "claude-code", env: { HANKWEAVE_RUNTIME_HARNESS: "omp" } },
      ),
    ).toEqual(all("claude-code"));
  });
});

describe("model checks route by harness", () => {
  let tmp: string;
  let calls: string[];
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-selection-"));
    calls = [];
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    // Models.load installs a run-mode instance; later files expect parse mode.
    Models.loadForParsing({}, { harnesses: modelHarnesses(), bundledOnly: true });
  });

  const check = (harness: string, providers: string[]): HarnessModelCheck => ({
    harness,
    label: harness,
    providers: () => providers,
    runs: (provider) => providers.includes(provider),
    async check(provider, modelId) {
      calls.push(`${harness}:${provider}/${modelId}`);
      return { ok: true, evidence: `${harness} says yes` };
    },
  });

  const load = (raw: RawModelConfigs, defaultCodonHarness = "pi") =>
    Models.load({
      raw,
      defaultCodonHarness,
      harnesses: {
        codon: [check("pi", ["anthropic", "openai"]), check("claude-code", ["anthropic"])],
        sentinel: [],
      },
      env: {},
      network: false,
      prerequisites: true,
      background: false,
      catalogDir: path.join(tmp, "catalog"),
    });

  const failedWith = (result: ModelCheck) => {
    if (result.ok) throw new Error("expected a failure");
    return result;
  };

  it("asks each codon's harness, and only it, once per (harness, spelling)", async () => {
    const models = await load({
      hank: {
        hank: [
          codon("a"),
          codon("b", { harness: "claude-code" }),
          codon("c", { harness: "claude-code" }),
        ],
      },
    });
    expect(calls.sort()).toEqual([
      "claude-code:anthropic/claude-haiku-4-5",
      "pi:anthropic/claude-haiku-4-5",
    ]);
    expect(models.check("anthropic/claude-haiku-4-5", "codon").ok).toBe(true);
    expect(models.check("anthropic/claude-haiku-4-5", "codon", "claude-code").ok).toBe(true);
  });

  it("checks a codon naming no harness on the run's default", async () => {
    await load({ hank: { hank: [codon("a")] } }, "claude-code");
    expect(calls).toEqual(["claude-code:anthropic/claude-haiku-4-5"]);
  });

  it("refuses a provider the codon's harness doesn't run, though another harness runs it", async () => {
    const models = await load({
      hank: { hank: [codon("a", { harness: "claude-code", model: "openai/gpt-5" })] },
    });
    expect(failedWith(models.check("openai/gpt-5", "codon", "claude-code")).kind).toBe(
      "unrunnable-provider",
    );
    expect(calls).toEqual([]);
  });

  it("names a harness this run doesn't have", async () => {
    const models = await load({ hank: { hank: [codon("a", { harness: "omp" })] } });
    const result = failedWith(models.check("anthropic/claude-haiku-4-5", "codon", "omp"));
    expect(result.kind).toBe("harness-unavailable");
    expect(result.message).toContain("HANKWEAVE_OMP");
  });

  it("refuses a pi/ spelling on a harness that isn't a pi", async () => {
    const spelling = "pi/anthropic/claude-haiku-4-5";
    const models = await load({
      hank: { hank: [codon("a", { harness: "claude-code", model: spelling })] },
    });
    const result = failedWith(models.check(spelling, "codon", "claude-code"));
    expect(result.kind).toBe("bad-prefix");
    expect(result.suggestions).toEqual(["anthropic/claude-haiku-4-5"]);
  });
});

describe("dispatch selection", () => {
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = captureEnv();
  });
  afterEach(() => restoreEnv(saved));

  const anthropic = { providerId: "anthropic", modelId: "claude-haiku-4-5" };

  it("defaults to omp only when HANKWEAVE_OMP names one, and never overrides a named harness", () => {
    delete process.env.HANKWEAVE_OMP;
    expect(defaultCodonHarness()).toBe("pi");
    process.env.HANKWEAVE_OMP = "/opt/omp";
    expect(defaultCodonHarness()).toBe("omp");
    expect(selectHarness(anthropic)).toBe("omp");
    expect(selectHarness(anthropic, "pi")).toBe("pi");
    expect(selectHarness(anthropic, "claude-code")).toBe("claude-code");
  });

  it("runs a door only for the providers it serves, and no unknown harness", () => {
    expect(
      selectHarness({ providerId: "openai", modelId: "gpt-5" }, "claude-code"),
    ).toBeUndefined();
    expect(selectHarness(anthropic, "no-such-harness")).toBeUndefined();
    delete process.env.HANKWEAVE_OMP;
    expect(selectHarness(anthropic, "omp")).toBeUndefined();
  });
});
