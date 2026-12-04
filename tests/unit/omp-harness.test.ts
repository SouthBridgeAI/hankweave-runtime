/**
 * The omp harness's pieces that a live omp rarely exercises: protocol v2's
 * chunked frames (an object over omp's 1 MiB frame limit), the model
 * lookup that turns a hankweave effort spelling into omp's thinking level,
 * and the files a multi-file hashline edit names. The manager itself is
 * driven through the ProcessManager contract
 * (tests/integration/process-manager-contract.test.ts, HANKWEAVE_TEST_OMP)
 * and a whole hank through tests/e2e/codon-runtimes-e2e.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { findOmpModel, type OmpModelRow } from "../../server/harness/omp/catalog.js";
import { type OmpFrame, OmpFrameReader } from "../../server/harness/omp/frames.js";
import { hashlinePaths } from "../../server/harness/omp/rpc-manager.js";

function frames(reader: OmpFrameReader, ...chunks: string[]): OmpFrame[] {
  const out: OmpFrame[] = [];
  for (const chunk of chunks) reader.push(new TextEncoder().encode(chunk), (f) => out.push(f));
  return out;
}

describe("OmpFrameReader", () => {
  test("reads frames split anywhere across writes", () => {
    const reader = new OmpFrameReader();
    expect(frames(reader, '{"type":"ready"}\n{"type":"turn_', 'start"}\n')).toEqual([
      { type: "ready" },
      { type: "turn_start" },
    ]);
  });

  test("reassembles an rpc_chunk sequence into the object it carried", () => {
    const big = { type: "message_end", message: { role: "assistant", text: "é".repeat(5000) } };
    const bytes = Buffer.from(JSON.stringify(big), "utf-8");
    const parts = [bytes.subarray(0, 4000), bytes.subarray(4000)];
    const lines = parts.map(
      (part, index) =>
        `${JSON.stringify({
          type: "rpc_chunk",
          chunkId: "c1",
          index,
          count: parts.length,
          byteLength: bytes.length,
          data: part.toString("base64"),
        })}\n`,
    );
    expect(frames(new OmpFrameReader(), ...lines)).toEqual([big]);
  });

  test("refuses a frame that interrupts a chunk sequence", () => {
    const first = JSON.stringify({
      type: "rpc_chunk",
      chunkId: "c1",
      index: 0,
      count: 2,
      byteLength: 10,
      data: Buffer.from("01234").toString("base64"),
    });
    expect(() => frames(new OmpFrameReader(), `${first}\n{"type":"turn_end"}\n`)).toThrow(
      "interrupted",
    );
  });
});

describe("findOmpModel", () => {
  const rows: OmpModelRow[] = [
    { provider: "openai", id: "gpt-6", selector: "openai/gpt-6", reasoning: true },
    { provider: "openai", id: "gpt-4o", selector: "openai/gpt-4o", reasoning: false },
    { provider: "openai", id: "o9-high", selector: "openai/o9-high", reasoning: true },
  ];

  test("an exact id is omp's own, even with an effort-like suffix", () => {
    expect(findOmpModel(rows, "openai", "o9-high")).toEqual({ row: rows[2] });
  });

  test("an effort spelling of a reasoning model runs its base at that thinking level", () => {
    expect(findOmpModel(rows, "openai", "gpt-6-xhigh")).toEqual({
      row: rows[0],
      thinking: "xhigh",
    });
  });

  test("a model without reasoning has no effort spellings", () => {
    expect(findOmpModel(rows, "openai", "gpt-4o-high")).toBeUndefined();
  });
});

describe("hashlinePaths", () => {
  test("names every file a patch's headers name, once each, and never a body row", () => {
    const patch = [
      "[docs/notes.md#1A2B]",
      "PUT 1.=1:",
      "+[not/a/header.md#FFFF]",
      "[src/app.ts#c0de]",
      "CUT 4.=6",
      "[docs/notes.md#1A2B]",
      "PUT >3:",
      "+more",
      "[new file.md]",
      "REM",
    ].join("\n");
    expect(hashlinePaths(patch)).toEqual(["docs/notes.md", "src/app.ts", "new file.md"]);
  });
});
