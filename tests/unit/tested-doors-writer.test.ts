/**
 * The suite runner's harnesses/tested.json writer (scripts/test-suite.ts):
 * which runs certify a door, the entry they produce, and the file's
 * deterministic shape. The file ships in the package and `hankweave harness
 * add` installs what it says, so it must change only from a run that
 * verified every certifying suite, and byte-identically for the same facts.
 */
import { describe, expect, test } from "bun:test";
import {
  doorCertifications,
  serializeTested,
  testedEntry,
  updateTested,
} from "../../scripts/test-suite.js";
import type { TestedDoor } from "../../server/harness/acp/tested.js";
import { type DoorReport, SUITES } from "../suite-manifest.js";

const MANIFEST = [
  { id: "door-b", certifies: "claude-code" },
  { id: "door-a", certifies: "claude-code" },
  { id: "plain" },
  { id: "other-door", certifies: "other" },
];

const passed = (id: string, extra: Partial<{ tests: number; skippedTests: number }> = {}) => ({
  id,
  status: "passed" as const,
  tests: 3,
  skippedTests: 0,
  ...extra,
});

const REPORT: DoorReport = {
  door: "claude-code",
  adapter: { package: "@agentclientprotocol/claude-agent-acp", version: "0.115.0" },
  agentSdk: "0.3.340",
  agent: { name: "Claude Code", version: "2.1.340" },
  acpProtocol: 1,
};

describe("doorCertifications", () => {
  test("a run where every certifying suite passed certifies the door", () => {
    expect(doorCertifications(MANIFEST, [passed("door-a"), passed("door-b")])).toEqual([
      { door: "claude-code", suites: ["door-a", "door-b"], blockers: [] },
    ]);
  });

  test("a door none of whose suites ran is not mentioned", () => {
    expect(doorCertifications(MANIFEST, [passed("plain")])).toEqual([]);
  });

  test("a partial, failed, skipped or empty run is blocked, and says why", () => {
    const [partial] = doorCertifications(MANIFEST, [passed("door-a")]);
    expect(partial?.blockers).toEqual(["door-b did not run"]);

    const [failed] = doorCertifications(MANIFEST, [
      passed("door-a"),
      { ...passed("door-b"), status: "failed" },
    ]);
    expect(failed?.blockers).toEqual(["door-b failed"]);

    const [skipped] = doorCertifications(MANIFEST, [
      passed("door-a", { skippedTests: 1 }),
      { ...passed("door-b"), status: "skipped" },
    ]);
    expect(skipped?.blockers).toEqual(["door-a skipped 1 test(s)", "door-b skipped"]);

    const [empty] = doorCertifications(MANIFEST, [
      passed("door-a", { tests: 0 }),
      passed("door-b"),
    ]);
    expect(empty?.blockers).toEqual(["door-a ran no tests"]);
  });

  test("the manifest's claude-code door is certified by live suites and the mock-endpoint suite", () => {
    const suites = SUITES.filter((s) => s.certifies === "claude-code");
    expect(suites.map((s) => s.id)).toContain("e2e-claude-code-mock-endpoint");
    expect(suites.length).toBeGreaterThan(1);
    // Certifying suites spend or download: never in the free default tiers.
    for (const suite of suites) expect(["e2e-live", "e2e-heavy"]).toContain(suite.tier);
  });
});

describe("testedEntry", () => {
  const run = { hankweave: "0.15.0", suites: ["door-b", "door-a"], date: "2026-12-02" };

  test("records the reported versions with the run's hankweave, sorted suites and date", () => {
    expect(testedEntry("claude-code", [REPORT, { ...REPORT }], run)).toEqual({
      adapter: REPORT.adapter,
      agentSdk: "0.3.340",
      agent: REPORT.agent,
      acpProtocol: 1,
      hankweave: "0.15.0",
      suites: ["door-a", "door-b"],
      date: "2026-12-02",
    });
  });

  test("refuses reports that disagree, name another door, or are missing", () => {
    const other = { ...REPORT, agent: { name: "Claude Code", version: "2.1.341" } };
    expect(() => testedEntry("claude-code", [REPORT, other], run)).toThrow(/different versions/);
    expect(() => testedEntry("claude-code", [{ ...REPORT, door: "x" }], run)).toThrow(/'x'/);
    expect(() => testedEntry("claude-code", [], run)).toThrow(/No install reports/);
  });
});

describe("serializeTested / updateTested", () => {
  const entry: TestedDoor = {
    suites: ["b", "a"],
    date: "2026-12-02",
    hankweave: "0.15.0",
    agent: { version: "2.1.340", name: "Claude Code" },
    adapter: { version: "0.115.0", package: "@agentclientprotocol/claude-agent-acp" },
    acpProtocol: 1,
  };

  test("sorts keys at every depth, keeps array order, two-space indent, trailing newline", () => {
    const text = serializeTested({ zed: entry, "claude-code": entry });
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
    const parsed = JSON.parse(text);
    expect(Object.keys(parsed)).toEqual(["claude-code", "zed"]);
    expect(Object.keys(parsed["claude-code"])).toEqual([
      "acpProtocol",
      "adapter",
      "agent",
      "date",
      "hankweave",
      "suites",
    ]);
    expect(Object.keys(parsed["claude-code"].adapter)).toEqual(["package", "version"]);
    expect(parsed["claude-code"].suites).toEqual(["b", "a"]);
    expect(text).toContain('\n  "claude-code": {\n    "acpProtocol": 1,');
  });

  test("replaces one door, keeps the others, and is idempotent", () => {
    const current = serializeTested({ other: { ...entry, date: "2026-01-01" }, "claude-code": {} });
    const once = updateTested(current, "claude-code", entry);
    expect(JSON.parse(once)).toEqual({
      "claude-code": entry,
      other: { ...entry, date: "2026-01-01" },
    });
    expect(updateTested(once, "claude-code", entry)).toBe(once);
    // Key order in the input doesn't change the output.
    expect(updateTested(JSON.stringify(JSON.parse(once), null, 4), "claude-code", entry)).toBe(
      once,
    );
  });
});
