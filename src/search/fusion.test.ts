/**
 * `fuseRRF` is rank-only. search-eval-loop Phase 1 keeps each retriever's own score on
 * `RankedResult.score` for the per-search log line; this pins that carrying it cannot move
 * the fused order or scores by a single bit.
 */
import { describe, it, expect } from "vitest";
import { fuseRRF } from "./fusion.js";
import type { RankedList } from "./types.js";

function lists(withScores: boolean): RankedList[] {
  const vector = ["a", "b", "c", "d", "e"].map((id, i) => ({
    id, rank: i + 1, retriever: "vector", ...(withScores ? { score: 0.9 - i * 0.07 } : {}),
  }));
  const variant = ["c", "a", "f"].map((id, i) => ({
    id, rank: i + 1, retriever: "vector:variant-1", ...(withScores ? { score: 0.8 - i * 0.1 } : {}),
  }));
  const fts = ["e", "f", "a", "g"].map((id, i) => ({
    id, rank: i + 1, retriever: "fts5", ...(withScores ? { score: -14.2 + i * 1.3 } : {}),
  }));
  const relaxed = ["h", "b"].map((id, i) => ({ id, rank: i + 1, retriever: "fts5-relaxed" }));
  return [
    { retriever: "vector", results: vector, weight: 2.0 },
    { retriever: "vector:variant-1", results: variant, weight: 1.0 },
    { retriever: "fts5", results: fts },
    { retriever: "fts5-relaxed", results: relaxed, weight: 0.5 },
  ];
}

describe("fuseRRF ignores RankedResult.score", () => {
  it("fuses byte-identically with and without retriever scores", () => {
    expect(JSON.stringify(fuseRRF(lists(true)))).toBe(JSON.stringify(fuseRRF(lists(false))));
  });

  it("still ranks by weighted reciprocal rank (the fixture exercises real fusion)", () => {
    const fused = fuseRRF(lists(true));
    expect(fused[0]!.id).toBe("a"); // vector #1 ×2, variant #2, fts #3
    expect(fused.map((f) => f.id).sort()).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
    expect(fused.find((f) => f.id === "h")!.retrievers).toEqual(["fts5-relaxed"]);
  });
});

describe("fuseRRF keeps every retrieved id", () => {
  // Phase 1p's only trip (#311) reads `ftsCandidates > 0 ∧ postFilteredCandidates = 0` as a
  // filter-parity break — that holds only while fusion never drops an FTS row before the post-filter.
  it("every FTS and relaxed-FTS id survives fusion", () => {
    const fusedIds = new Set(fuseRRF(lists(true)).map((f) => f.id));
    for (const l of lists(true).filter((x) => x.retriever.startsWith("fts5"))) {
      for (const r of l.results) expect(fusedIds.has(r.id)).toBe(true);
    }
    expect(fusedIds.size).toBe(8); // a–h: the union, no truncation
  });
});
