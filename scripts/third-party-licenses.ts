/**
 * THIRD_PARTY_LICENSES for what a build actually carries.
 *
 * Bun's metafile lists every module a build inlined. The packages those modules
 * come from are the third-party code the build ships, so this file is made from
 * the metafile, never from package.json: a dependency the build keeps external,
 * or never imports, is not in it. For each package it writes the name, version
 * and declared licence, then the licence and notice files the package publishes,
 * word for word (Apache-2.0 asks for a dependency's NOTICE to travel with it).
 *
 * - The npm build (scripts/build.ts) writes dist/THIRD_PARTY_LICENSES. The
 *   packages it keeps external are installed by npm, each with its own licence.
 * - The standalone build (scripts/build-executable.ts) writes THIRD_PARTY_LICENSES
 *   beside the binary, with the Bun runtime the binary is built on.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { BuildMetafile } from "bun";

const ROOT = path.join(import.meta.dir, "..");

/** The licence the Bun runtime ships under, as published at the tag named in it. */
const BUN_LICENSE = path.join(import.meta.dir, "licenses/bun-LICENSE.md");
const BUN_LICENSE_TAG = "bun-v1.3.14";

/** Files a package publishes its licence or notices in: LICENSE, LICENCE.md, COPYING, NOTICE.txt… */
const LICENSE_FILE = /^(licen[cs]e|copying|notice)([.\-_].*)?$/i;

/**
 * Third-party data kept in the source tree rather than node_modules, by the path a
 * metafile names it at: a build that inlines one lists it beside the packages.
 */
const BUNDLED_DATA: Record<string, Omit<BundledPackage, "files"> & { licenseFile: string }> = {
  "server/llm/internal/models-dev-data.json": {
    name: "models.dev",
    version: "catalog snapshot (server/llm/internal/models-dev-data.json)",
    license: "MIT",
    homepage: "https://github.com/anomalyco/models.dev",
    licenseFile: "licenses/models.dev-LICENSE.md",
  },
};

export interface BundledPackage {
  name: string;
  version: string;
  license: string;
  homepage?: string;
  /** Licence and notice files, by name, as the package publishes them. */
  files: { name: string; text: string }[];
}

interface PackageManifest {
  name?: string;
  version?: string;
  license?: string | { type?: string };
  licenses?: { type?: string }[];
  author?: string | { name?: string };
  homepage?: string;
  repository?: string | { url?: string };
}

const MIT_PERMISSION = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/**
 * The licence text for a package that declares a licence but publishes no file
 * for it (pi's packages, several AWS SDK ones): the standard text of what it
 * declares. Any other licence stops the build, for a person to look at.
 */
function declaredLicenseText(pkg: string, license: string, manifest: PackageManifest): string {
  if (license === "MIT") {
    const author = typeof manifest.author === "string" ? manifest.author : manifest.author?.name;
    return `MIT License\n\nCopyright (c) ${author ?? `the ${manifest.name} authors`}\n\n${MIT_PERMISSION}`;
  }
  if (license === "Apache-2.0") {
    return "Licensed under the Apache License, Version 2.0: the same text as Hankweave's LICENSE.";
  }
  throw new Error(
    `${pkg} publishes no licence file and declares "${license}": write its licence into scripts/third-party-licenses.ts before shipping it.`,
  );
}

function declaredLicense(manifest: PackageManifest): string {
  if (typeof manifest.license === "string") return manifest.license;
  if (manifest.license?.type) return manifest.license.type;
  const types = manifest.licenses?.map((entry) => entry.type).filter(Boolean);
  return types?.length ? types.join(" OR ") : "UNKNOWN";
}

function homepage(manifest: PackageManifest): string | undefined {
  const repository =
    typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
  return manifest.homepage ?? repository;
}

/** The third-party packages (and BUNDLED_DATA) a build's metafiles say it inlined, sorted by name and version. */
export function bundledPackages(metafiles: BuildMetafile[], root = ROOT): BundledPackage[] {
  const dirs = new Set<string>();
  const data = new Set<string>();
  for (const input of metafiles.flatMap((metafile) => Object.keys(metafile.inputs))) {
    const posix = input.replaceAll("\\", "/");
    if (Object.hasOwn(BUNDLED_DATA, posix)) data.add(posix);
    // The package an input belongs to: its path through the last node_modules/<name>.
    const dir = posix.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1];
    if (dir) dirs.add(path.resolve(root, dir));
  }
  const packages = new Map<string, BundledPackage>();
  for (const dir of dirs) {
    const manifest: PackageManifest = JSON.parse(
      readFileSync(path.join(dir, "package.json"), "utf-8"),
    );
    const name = manifest.name ?? path.basename(dir);
    const version = manifest.version ?? "0.0.0";
    const files = readdirSync(dir)
      .filter((file) => LICENSE_FILE.test(file))
      .sort()
      .map((file) => ({ name: file, text: readFileSync(path.join(dir, file), "utf-8").trim() }));
    const license = declaredLicense(manifest);
    if (files.length === 0) {
      files.push({
        name: `${license}, as its package.json declares (the package publishes no licence file)`,
        text: declaredLicenseText(`${name}@${version}`, license, manifest),
      });
    }
    packages.set(`${name}@${version}`, {
      name,
      version,
      license,
      homepage: homepage(manifest),
      files,
    });
  }
  for (const input of data) {
    const { licenseFile, ...entry } = BUNDLED_DATA[input];
    const text = readFileSync(path.join(import.meta.dir, licenseFile), "utf-8").trim();
    packages.set(`${entry.name}@${entry.version}`, {
      ...entry,
      files: [{ name: "LICENSE", text }],
    });
  }
  return [...packages.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
}

const RULE = "=".repeat(80);

function section(heading: string, lines: string[]): string {
  return [RULE, heading, RULE, "", ...lines, ""].join("\n");
}

export interface RenderOptions {
  /** What the file describes: "the hankweave npm package", "the hankweave standalone binary". */
  build: string;
  /** Include the Bun runtime the build is compiled into. */
  bunRuntime?: boolean;
}

/** The THIRD_PARTY_LICENSES text for a build's packages. */
export function renderThirdPartyLicenses(
  packages: BundledPackage[],
  options: RenderOptions,
): string {
  const parts = [
    [
      `Third-party software in ${options.build}`,
      "",
      "Hankweave is licensed under the Apache License 2.0 (see LICENSE). This build",
      "also carries the open-source software listed below, each under its own",
      "licence. The list is generated at build time from the modules the build",
      "inlined (scripts/third-party-licenses.ts); each package's licence and notice",
      "files follow, as the package publishes them.",
      "",
      ...(options.bunRuntime ? [`Bun ${Bun.version} (the runtime this binary is built on)`] : []),
      ...packages.map((pkg) => `${pkg.name}@${pkg.version} (${pkg.license})`),
      "",
    ].join("\n"),
  ];
  if (options.bunRuntime) {
    parts.push(
      section(`Bun ${Bun.version}`, [
        "https://bun.com",
        `The runtime's licence and the libraries it links, from LICENSE.md at ${BUN_LICENSE_TAG}:`,
        "",
        readFileSync(BUN_LICENSE, "utf-8").trim(),
      ]),
    );
  }
  for (const pkg of packages) {
    parts.push(
      section(`${pkg.name}@${pkg.version} (${pkg.license})`, [
        ...(pkg.homepage ? [pkg.homepage, ""] : []),
        ...pkg.files.flatMap((file) => [`--- ${file.name}`, "", file.text, ""]),
      ]),
    );
  }
  // One line ending everywhere, so a Windows checkout writes the same file as the others.
  return `${parts.join("\n")}\n`.replaceAll("\r\n", "\n");
}

/** Write a build's THIRD_PARTY_LICENSES; resolves to how many packages it names. */
export async function writeThirdPartyLicenses(
  outfile: string,
  metafiles: (BuildMetafile | undefined)[],
  options: RenderOptions,
): Promise<number> {
  const present = metafiles.filter((metafile): metafile is BuildMetafile => Boolean(metafile));
  if (present.length !== metafiles.length) {
    throw new Error("THIRD_PARTY_LICENSES needs every build's metafile (metafile: true)");
  }
  const packages = bundledPackages(present);
  await Bun.write(outfile, renderThirdPartyLicenses(packages, options));
  return packages.length;
}
