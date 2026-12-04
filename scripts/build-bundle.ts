#!/usr/bin/env bun
/**
 * Build hankweave into one JavaScript file for Bun, the shape a host that
 * already has Bun runs it in (Langton's daemon runs it as Bun), with a choice
 * of codon runtimes:
 *
 *   bun scripts/build-bundle.ts <outfile> [--without-pi]
 *
 * `pi: false` (`--without-pi`) leaves the embedded pi out, and with it every
 * provider SDK pi loads (about 7 MB of a 13 MB bundle): codons then run only
 * on omp (`HANKWEAVE_OMP`), and hankweave says so when none is named. It
 * works through pi's one door, `server/harness/pi/index.ts`, which the build
 * resolves to `pi/absent.ts`; anything else that would bring pi in fails the
 * build, naming the file it came from, rather than quietly carrying it.
 * `harnessPlugins` is the same switch for any other Bun build
 * (scripts/build-executable.ts uses it for the compiled binary).
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { BunPlugin } from "bun";

const ROOT = path.resolve(import.meta.dir, "..");
const HARNESS = path.join(ROOT, "server/harness");
const PI_ABSENT = path.join(HARNESS, "pi/absent.ts");

/** The parts of pi a build without it may still carry: pure modules, no runtime. */
const PI_SUBPATHS_ALLOWED = new Set(["@earendil-works/pi-ai/utils/overflow"]);

/** pi's modules (as imported, `.js`) that code past its door may use: its vocabulary, no runtime. */
const PI_VOCABULARY = new Set(["translation.js", "provider-ids.js", "timing.js", "types.js"]);

/** Which codon runtimes a build carries. omp is always in: it is a client, not a runtime. */
export interface HarnessOptions {
  /** The embedded pi SDK (the default runtime when no omp is named). Default true. */
  pi?: boolean;
}

/** The Bun plugins that make a build carry the runtimes `options` names. */
export function harnessPlugins(options: HarnessOptions = {}): BunPlugin[] {
  if (options.pi !== false) return [];
  return [
    {
      name: "hankweave-without-pi",
      setup(build) {
        // pi's door, wherever the harness imports it from.
        build.onResolve({ filter: /(^|\/)pi\/index\.js$/ }, (args) => {
          const target = path
            .resolve(path.dirname(args.importer), args.path)
            .replace(/\.js$/, ".ts");
          return target === path.join(HARNESS, "pi/index.ts") ? { path: PI_ABSENT } : undefined;
        });
        // Anything else reaching pi's packages, or pi's modules past its door.
        build.onResolve({ filter: /^@earendil-works\// }, (args) => {
          if (PI_SUBPATHS_ALLOWED.has(args.path)) return undefined;
          throw new Error(
            `${args.importer} imports ${args.path}, which a build without pi can't carry.`,
          );
        });
        build.onResolve({ filter: /(^|\/)pi\/[\w-]+\.js$/ }, (args) => {
          const target = path.resolve(path.dirname(args.importer), args.path);
          const inPi = target.startsWith(path.join(HARNESS, "pi") + path.sep);
          if (!inPi || args.importer.startsWith(path.join(HARNESS, "pi") + path.sep))
            return undefined;
          // pi's pure modules (its event shapes and model-string grammar, the shared waits) are pi's
          // vocabulary, not its runtime: omp speaks it too. By name, not by slashes: a resolved
          // path uses the platform's separator (Windows: `\`).
          if (PI_VOCABULARY.has(path.relative(path.join(HARNESS, "pi"), target))) return undefined;
          throw new Error(`${args.importer} imports ${args.path} past pi's door (pi/index.ts).`);
        });
      },
    },
  ];
}

/** The build-time constants hankweave reports its version and runtime from (server/build-constants.d.ts). */
export function buildDefines(target: string): Record<string, string> {
  const own = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf-8"));
  const piManifest = path.join(ROOT, "node_modules/@earendil-works/pi-coding-agent/package.json");
  const piVersion = existsSync(piManifest)
    ? JSON.parse(readFileSync(piManifest, "utf-8")).version
    : "unknown";
  const values = {
    BUILD_VERSION: own.version,
    BUILD_DATE: new Date().toISOString(),
    BUILD_TARGET: target,
    BUILD_PI_VERSION: piVersion,
  };
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, JSON.stringify(value)]),
  );
}

export interface BundleOptions extends HarnessOptions {
  outfile: string;
  /** What the bundle reports as its build target (BUILD_TARGET). */
  target?: string;
}

/** Build the bundle; resolves to its size in bytes. */
export async function buildBundle(options: BundleOptions): Promise<number> {
  const built = await Bun.build({
    entrypoints: [path.join(ROOT, "server/index.ts")],
    target: "bun",
    minify: true,
    define: buildDefines(options.target ?? (options.pi === false ? "bundle-without-pi" : "bundle")),
    plugins: harnessPlugins(options),
    throw: false,
  });
  const [output] = built.outputs;
  if (!built.success || !output || built.outputs.length !== 1) {
    throw new Error(`hankweave didn't build:\n${built.logs.map(String).join("\n")}`);
  }
  return Bun.write(options.outfile, output);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const outfile = args.find((arg) => !arg.startsWith("--"));
  if (!outfile) {
    console.error("Usage: bun scripts/build-bundle.ts <outfile> [--without-pi]");
    process.exit(1);
  }
  const pi = !args.includes("--without-pi");
  const bytes = await buildBundle({ outfile, pi });
  console.log(`${outfile}: ${(bytes / 1024 / 1024).toFixed(1)} MB${pi ? "" : ", without pi"}`);
}
