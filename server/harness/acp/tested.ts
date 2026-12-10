/**
 * The last-tested versions of each known door (harnesses/tested.json, shipped
 * in the package and bundled into the binary). A passing live door suite
 * rewrites its entry, so the file changes in the commit that verified it.
 * `hankweave harness add` installs the version recorded here; `harness list`,
 * `--validate` and the startup banner show it and warn when what is
 * installed differs.
 */
import testedRaw from "../../../harnesses/tested.json" with { type: "json" };

export interface TestedDoor {
  adapter: { package: string; version: string };
  /** The Claude Agent SDK the adapter pinned, which fixes the Claude Code it installs. */
  agentSdk?: string;
  agent: { name: string; version: string };
  acpProtocol: number;
  /** The hankweave version the suites ran on. */
  hankweave: string;
  /** The suites that passed. */
  suites: string[];
  /** The date of that run (YYYY-MM-DD). */
  date: string;
}

const tested = testedRaw as Record<string, TestedDoor>;

/** The last-tested record of a known door, or undefined (a custom door, or one never certified). */
export function testedDoor(id: string): TestedDoor | undefined {
  return tested[id];
}

/** Compare dotted numeric versions ("0.114.0" < "0.115.0"); pre-release suffixes sort as their base. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) =>
    v
      .split(/[-+]/)[0]
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}
