#!/usr/bin/env bun
/**
 * Build script for Hankweave standalone executable
 *
 * Compiles the Hankweave server into a single standalone executable with
 * `bun build --compile`. Every runtime dependency — including the embedded Pi
 * coding agent — is plain JavaScript bundled into the binary; nothing is
 * embedded or extracted at startup. THIRD_PARTY_LICENSES, the licences of the
 * packages the binary inlined and of the Bun runtime it is built on, is written
 * beside it (scripts/third-party-licenses.ts).
 *
 * Usage:
 *   bun scripts/build-executable.ts [target] [output] [--without-pi]
 *
 * Arguments:
 *   target   - Build target: linux-x64, linux-arm64, darwin-x64, darwin-arm64, windows-x64
 *              Defaults to current platform
 *   output   - Output filename (defaults to 'hankweave' or 'hankweave.exe' for Windows)
 *   --without-pi - Leave the embedded pi out (scripts/build-bundle.ts): codons then run only on
 *              omp (HANKWEAVE_OMP)
 *
 * Examples:
 *   bun scripts/build-executable.ts                          # Build for current platform
 *   bun scripts/build-executable.ts linux-x64                # Build for Linux x64
 *   bun scripts/build-executable.ts darwin-arm64 my-binary   # Build for macOS ARM64 with custom name
 */

import fs from "node:fs";
import path from "node:path";
import { buildDefines, harnessPlugins } from "./build-bundle.js";
import { writeThirdPartyLicenses } from "./third-party-licenses.js";

// Configuration
const ENTRY_POINT = "server/index.ts";
const OUTPUT_DIR = "releases";

// Get Bun target string
function getBunTarget(target?: string): Bun.Build.Target | undefined {
  if (!target) {
    return undefined;
  }

  const targetMap: Record<string, Bun.Build.Target> = {
    "linux-x64": "bun-linux-x64",
    "linux-arm64": "bun-linux-arm64",
    "darwin-x64": "bun-darwin-x64",
    "darwin-arm64": "bun-darwin-arm64",
    "windows-x64": "bun-windows-x64",
  };

  const bunTarget = targetMap[target];
  if (!bunTarget) {
    throw new Error(
      `Unknown target: ${target}. Valid targets: ${Object.keys(targetMap).join(", ")}`,
    );
  }
  return bunTarget;
}

async function main() {
  const flags = process.argv.slice(2);
  const withoutPi = flags.includes("--without-pi");
  const args = flags.filter((arg) => !arg.startsWith("--"));
  const target = args[0];
  const outputBase = args[1] || "hankweave";

  // Ensure output directory exists
  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  // Determine output filename (in releases directory)
  const isWindows = target?.startsWith("windows");
  const outputFileName =
    isWindows && !outputBase.endsWith(".exe") ? `${outputBase}.exe` : outputBase;
  const outputFile = path.join(OUTPUT_DIR, outputFileName);

  try {
    console.log("🔨 Building Hankweave standalone executable\n");

    const buildTarget = target || "current-platform";
    const defines = buildDefines(buildTarget);
    console.log(`📝 Build metadata:`);
    console.log(`   Version: ${JSON.parse(defines.BUILD_VERSION)}`);
    console.log(`   Target: ${buildTarget}`);
    console.log(`   Date: ${JSON.parse(defines.BUILD_DATE)}`);
    console.log(
      `   Pi runtime: ${withoutPi ? "left out (codons run on omp)" : JSON.parse(defines.BUILD_PI_VERSION)}\n`,
    );
    console.log("⏳ Building (this may take a moment)...\n");

    // Bun's own build, so the harness switch (a plugin) applies: the CLI takes none.
    const bunTarget = getBunTarget(target);
    const built = await Bun.build({
      entrypoints: [ENTRY_POINT],
      compile: { outfile: outputFile, ...(bunTarget ? { target: bunTarget } : {}) },
      define: defines,
      plugins: harnessPlugins({ pi: !withoutPi }),
      metafile: true,
      throw: false,
    });
    if (!built.success) {
      throw new Error(built.logs.map(String).join("\n"));
    }

    // Verify output exists
    if (!fs.existsSync(outputFile)) {
      throw new Error(`Build appeared to succeed but output file not found: ${outputFile}`);
    }

    const outputSize = fs.statSync(outputFile).size;
    console.log(`✅ Build complete!`);
    console.log(`📄 Output: ${outputFile} (${(outputSize / 1024 / 1024).toFixed(2)} MB)`);

    const licensesFile = path.join(OUTPUT_DIR, "THIRD_PARTY_LICENSES");
    const licensed = await writeThirdPartyLicenses(licensesFile, [built.metafile], {
      // No target in the heading: every platform's binary carries the same packages.
      build: `the hankweave standalone binary${withoutPi ? " built without pi" : ""}`,
      bunRuntime: true,
    });
    console.log(`📜 ${licensesFile}: ${licensed} third-party packages and Bun`);

    // Make executable on Unix
    if (!isWindows) {
      fs.chmodSync(outputFile, 0o755);
      console.log("🔐 Made executable");
    }

    console.log(`\n🎉 You can now run: ./${outputFile} --help`);
  } catch (error) {
    console.error(`\n❌ Build failed: ${(error as Error).message}`);
    process.exit(1);
  }
}

main();
