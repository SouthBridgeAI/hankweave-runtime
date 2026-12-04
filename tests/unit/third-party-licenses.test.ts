import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BuildMetafile } from "bun";
import { bundledPackages, renderThirdPartyLicenses } from "../../scripts/third-party-licenses.js";

let root: string;

function pkg(dir: string, manifest: object, files: Record<string, string> = {}) {
  const full = path.join(root, dir);
  mkdirSync(full, { recursive: true });
  writeFileSync(path.join(full, "package.json"), JSON.stringify(manifest));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(full, name), text);
}

function metafile(...inputs: string[]): BuildMetafile {
  return {
    inputs: Object.fromEntries(inputs.map((input) => [input, { bytes: 1, imports: [] }])),
    outputs: {},
  } as BuildMetafile;
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "hw-licenses-"));
  pkg(
    "node_modules/kept",
    { name: "kept", version: "1.0.0", license: "ISC" },
    {
      LICENSE: "ISC text",
      "NOTICE.md": "kept notice",
      "README.md": "not a licence",
    },
  );
  pkg(
    "node_modules/kept/node_modules/nested",
    { name: "nested", version: "2.0.0", license: "MIT" },
    {
      "LICENSE.txt": "nested MIT text",
    },
  );
  pkg("node_modules/@scope/bare", {
    name: "@scope/bare",
    version: "3.0.0",
    license: "MIT",
    author: { name: "Ada" },
  });
  pkg(
    "node_modules/external",
    { name: "external", version: "4.0.0", license: "MIT" },
    { LICENSE: "x" },
  );
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("bundledPackages", () => {
  test("lists only the packages a build inlined, nested copies included, with their licence and notice files", () => {
    const packages = bundledPackages(
      [
        metafile("server/index.ts", "node_modules/kept/index.js", "node_modules/kept/lib/a.js"),
        metafile("node_modules/kept/node_modules/nested/index.js"),
      ],
      root,
    );
    expect(packages.map((p) => `${p.name}@${p.version}`)).toEqual(["kept@1.0.0", "nested@2.0.0"]);
    expect(packages[0].files.map((f) => f.name)).toEqual(["LICENSE", "NOTICE.md"]);
    expect(packages[1].files[0].text).toBe("nested MIT text");
  });

  test("a package with no licence file gets the standard text of what it declares", () => {
    const [bare] = bundledPackages([metafile("node_modules/@scope/bare/dist/index.js")], root);
    expect(bare.files).toHaveLength(1);
    expect(bare.files[0].text).toContain("Copyright (c) Ada");
    expect(bare.files[0].text).toContain("Permission is hereby granted");
  });

  test("a package with no licence file and an unusual licence stops the build", () => {
    pkg("node_modules/odd", { name: "odd", version: "1.0.0", license: "LGPL-2.1" });
    expect(() => bundledPackages([metafile("node_modules/odd/index.js")], root)).toThrow(
      /odd@1\.0\.0 publishes no licence file and declares "LGPL-2\.1"/,
    );
  });

  test("third-party data the build inlines from the source tree is listed with its licence", () => {
    const packages = bundledPackages(
      [metafile("server/index.ts", "server/llm/internal/models-dev-data.json")],
      root,
    );
    expect(packages.map((p) => p.name)).toEqual(["models.dev"]);
    expect(packages[0].license).toBe("MIT");
    expect(packages[0].files[0].text).toContain("Copyright (c) 2025 models.dev");
  });
});

test("the rendered file lists every package, then each one's texts", () => {
  const packages = bundledPackages([metafile("node_modules/kept/index.js")], root);
  const text = renderThirdPartyLicenses(packages, { build: "a test build" });
  expect(text).toContain("Third-party software in a test build");
  expect(text).toContain("kept@1.0.0 (ISC)");
  expect(text).toContain("ISC text");
  expect(text).toContain("kept notice");
  expect(text).not.toContain("Bun ");
  expect(renderThirdPartyLicenses(packages, { build: "a binary", bunRuntime: true })).toContain(
    "JavaScriptCore",
  );
});
