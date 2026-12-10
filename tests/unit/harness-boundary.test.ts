/**
 * The harness layer's import boundary (server/harness/index.ts).
 *
 * Two rules, both checked by reading import specifiers off disk so a
 * violation fails here rather than surfacing as an unexplained coupling
 * later:
 *
 *  1. Nothing in server/ outside server/harness/ imports a harness module
 *     directly; the index is the only door.
 *  2. The harness imports only from a fixed set of lower-level modules. The
 *     runtime, state manager, config and CodonRunner sit above the seam and
 *     must not be reachable from inside it.
 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..", "..");
const SERVER = path.join(ROOT, "server");
const HARNESS = path.join(SERVER, "harness");

/**
 * Modules outside the harness that harness code may import, as paths
 * relative to server/. Extend deliberately: every entry is a dependency the
 * whole layer takes on.
 */
const HARNESS_ALLOWED_IMPORTS = new Set([
  "hankweave-env.ts",
  // Model records and harness-check result types (server/llm's public door);
  // the catalog sits below the harness and imports nothing from it.
  "llm/index.ts",
  // Where Pi's models store lives and whether checks may go online.
  "model-catalog-settings.ts",
  // Model-string grammar (PI_HARNESS) and pricing provider identity.
  "provider-ids.ts",
  // Lease-loss shutdown hooks: the pi manager aborts its session when the
  // execution lease is lost. The lock imports only execution-layout and utils.
  "runtime-lock.ts",
  "typed-event-emitter.ts",
  "types/branded-types.ts",
  "types/codon-log-schema.ts",
  "types/state-types.ts",
  "types/types.ts",
  "utils.ts",
  // The last-tested door versions, shipped in the package (server/harness/acp/tested.ts).
  "../harnesses/tested.json",
]);

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

/** Every relative specifier in static imports, re-exports and import() types. */
function relativeImports(file: string): string[] {
  const source = fs.readFileSync(file, "utf8");
  const specifiers: string[] = [];
  for (const match of source.matchAll(/(?:from\s*|import\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

function resolveSpecifier(file: string, specifier: string): string {
  return path.resolve(path.dirname(file), specifier.replace(/\.js$/, ".ts"));
}

describe("harness boundary", () => {
  test("server/ outside the harness imports only server/harness/index.ts", () => {
    const violations: string[] = [];
    for (const file of listTsFiles(SERVER)) {
      if (file.startsWith(`${HARNESS}${path.sep}`)) continue;
      for (const specifier of relativeImports(file)) {
        const target = resolveSpecifier(file, specifier);
        if (!target.startsWith(`${HARNESS}${path.sep}`)) continue;
        if (target === path.join(HARNESS, "index.ts")) continue;
        violations.push(`${path.relative(ROOT, file)} → ${specifier}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("the harness imports nothing above the seam", () => {
    const violations: string[] = [];
    for (const file of listTsFiles(HARNESS)) {
      for (const specifier of relativeImports(file)) {
        const target = resolveSpecifier(file, specifier);
        if (target.startsWith(`${HARNESS}${path.sep}`)) continue;
        // The allowlist uses forward slashes on every platform.
        const relative = path.relative(SERVER, target).split(path.sep).join("/");
        if (HARNESS_ALLOWED_IMPORTS.has(relative)) continue;
        violations.push(`${path.relative(ROOT, file)} → ${specifier}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("the harness index exists and re-exports only", () => {
    const source = fs.readFileSync(path.join(HARNESS, "index.ts"), "utf8");
    const statements = source.split("\n").filter((line) => /^(export|import)\b/.test(line));
    expect(statements.length).toBeGreaterThan(0);
    for (const line of statements) {
      expect(line).toMatch(/^export (type )?\{/);
    }
  });
});
