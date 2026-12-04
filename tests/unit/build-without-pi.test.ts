/**
 * The build without pi (scripts/build-bundle.ts, `pi: false`): it carries no
 * pi runtime and none of the provider SDKs pi loads, it refuses a pi import
 * that bypasses pi's door rather than quietly carrying pi, and the bundle it
 * makes runs, saying what to do when no omp is named for its codons.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildDefines, harnessPlugins } from "../../scripts/build-bundle.js";

const ROOT = path.resolve(import.meta.dir, "../..");
let dir: string;
let bundle: string;
/** The files the build read, from its metafile. */
let inputs: string[];

// One build for every test: Bun trips over a second build of the same entry in one process.
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hankweave-without-pi-"));
  bundle = path.join(dir, "hankweave.js");
  const built = await Bun.build({
    entrypoints: [path.join(ROOT, "server/index.ts")],
    target: "bun",
    minify: true,
    define: buildDefines("test"),
    plugins: harnessPlugins({ pi: false }),
    metafile: true,
  });
  const [output] = built.outputs;
  if (!built.success || !output) throw new Error(built.logs.map(String).join("\n"));
  await Bun.write(bundle, output);
  inputs = Object.keys(built.metafile?.inputs ?? {});
}, 120_000);

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a build without pi", () => {
  test("carries no pi runtime and none of the provider SDKs pi loads", async () => {
    // The packages pi alone brings (sentinels keep the AI SDK's own: @ai-sdk/openai is not openai).
    const carried = (name: string) =>
      inputs.some((input) => input.includes(`/node_modules/${name}/`));
    for (const name of [
      "@earendil-works/pi-coding-agent",
      "@earendil-works/pi-tui",
      "@google/genai",
      "openai",
      "jiti",
    ]) {
      expect({ name, carried: carried(name) }).toEqual({ name, carried: false });
    }
    // pi's overflow detector, which omp's harness reads its turns with, is all of pi-ai left.
    const piAi = inputs.filter((input) => input.includes("/node_modules/@earendil-works/pi-ai/"));
    expect(piAi.every((input) => input.endsWith("/utils/overflow.js"))).toBe(true);
    expect(inputs.some((input) => input.endsWith("server/harness/pi/absent.ts"))).toBe(true);
  }, 120_000);

  test("refuses a pi import that bypasses pi's door", async () => {
    const stray = path.join(dir, "stray.ts");
    fs.writeFileSync(stray, 'import "@earendil-works/pi-coding-agent";\n');
    const built = await Bun.build({
      entrypoints: [stray],
      target: "bun",
      plugins: harnessPlugins({ pi: false }),
      throw: false,
    });
    expect(built.success).toBe(false);
    expect(built.logs.map(String).join("\n")).toContain("a build without pi can't carry");
  });

  test("its bundle runs, and a run with no omp named says to name one", () => {
    const env = {
      ...process.env,
      HOME: dir,
      HANKWEAVE_CACHE_DIR: path.join(dir, "cache"),
      HANKWEAVE_OMP: "",
    };
    const version = Bun.spawnSync([process.execPath, bundle, "--version"], { env });
    expect(version.stdout.toString().trim()).toBe(
      JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf-8")).version,
    );
    fs.mkdirSync(path.join(dir, "data"));
    const run = Bun.spawnSync(
      [
        process.execPath,
        bundle,
        path.join(ROOT, "tests/fixtures/pack-fixture"),
        path.join(dir, "data"),
        "--headless",
        "-e",
        path.join(dir, "exec"),
        "-y",
      ],
      { env, cwd: dir },
    );
    expect(run.exitCode).not.toBe(0);
    expect(`${run.stdout}${run.stderr}`).toContain("built without pi");
  }, 60_000);
});
