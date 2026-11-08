/**
 * search-qa Phase 3 — the per-record stage trace names the EARLIEST stage that lost a record.
 * Real-shaped fused rows (`ranks` keyed by retriever) through every origin: never retrieved,
 * orphan (no SQLite row), post-filter (with the failing key), dedup, empty-text sink, outranked,
 * returned.
 */
import { describe, it, expect } from "vitest";
import { buildExplainTrace, MAX_EXPLAIN_IDS, type ExplainTraceInput } from "./explain-trace.js";
import type { FusedResult, RankedList } from "./types.js";

const resultSets: RankedList[] = [
  { retriever: "vector", results: [{ id: "a", rank: 1, retriever: "vector" }, { id: "b", rank: 2, retriever: "vector" }, { id: "orph", rank: 3, retriever: "vector" }] },
  { retriever: "fts5", results: [{ id: "b", rank: 1, retriever: "fts5" }, { id: "c", rank: 2, retriever: "fts5" }, { id: "dup", rank: 3, retriever: "fts5" }] },
  { retriever: "fts5-relaxed", results: [{ id: "e", rank: 1, retriever: "fts5-relaxed" }, { id: "f", rank: 2, retriever: "fts5-relaxed" }] },
];
const fused: FusedResult[] = [
  { id: "b", score: 0.0496, retrievers: ["vector", "fts5"], ranks: { vector: 2, fts5: 1 } },
  { id: "a", score: 0.0328, retrievers: ["vector"], ranks: { vector: 1 } },
  { id: "c", score: 0.0161, retrievers: ["fts5"], ranks: { fts5: 2 } },
  { id: "orph", score: 0.0159, retrievers: ["vector"], ranks: { vector: 3 } },
  { id: "dup", score: 0.0158, retrievers: ["fts5"], ranks: { fts5: 3 } },
  { id: "e", score: 0.0082, retrievers: ["fts5-relaxed"], ranks: { "fts5-relaxed": 1 } },
  { id: "f", score: 0.0081, retrievers: ["fts5-relaxed"], ranks: { "fts5-relaxed": 2 } },
];

function input(ids: string[], over: Partial<ExplainTraceInput> = {}): ExplainTraceInput {
  return {
    ids,
    resultSets,
    fused,
    hasRecord: (id) => id !== "orph",
    failedFilter: (id) => (id === "c" ? "format" : null),
    rerankWindow: ["b", "a", "dup", "e", "f"],
    emptyTextIds: new Set(["e"]),
    rerankScoreOf: (id) => ({ b: 0.91, a: 0.42, dup: 0.4, f: 0.1 } as Record<string, number>)[id],
    finalOrder: ["b", "a", "f", "e"],
    absorbedInto: (id) => (id === "dup" ? "a" : undefined),
    pageSize: 2,
    offset: 0,
    cosineOf: (id) => (id === "zz" ? 0.512 : undefined),
    ...over,
  };
}

describe("buildExplainTrace (search-qa Phase 3)", () => {
  it("returned record: per-leg ranks, fused rank + RRF, rerank input/final rank + score", () => {
    const t = buildExplainTrace(input(["b"])).b;
    expect(t).toMatchObject({
      legs: { vector: 2, fts5: 1 },
      fusedRank: 1,
      rrfScore: 0.0496,
      orphan: false,
      postFilter: { pass: true },
      rerank: { inWindow: true, inputRank: 1, score: 0.91, emptyText: false },
      finalRank: 1,
      lostAt: "returned",
    });
  });

  it.each([
    ["zz", "not-retrieved"],
    ["orph", "orphan"],
    ["c", "post-filter"],
    ["dup", "dedup"],
    ["e", "rerank-empty-text"],
    ["f", "outranked"],
  ])("%s → lostAt %s", (id, stage) => {
    expect(buildExplainTrace(input([id]))[id]!.lostAt).toBe(stage);
  });

  it("carries the failing filter key, the dedup primary and the exact cosine for a never-fused id", () => {
    const t = buildExplainTrace(input(["c", "dup", "zz", "orph"]));
    expect(t.c!.postFilter).toEqual({ pass: false, failedFilter: "format" });
    expect(t.dup!.dedupAbsorbedInto).toBe("a");
    expect(t.zz).toMatchObject({ legs: {}, fusedRank: null, finalRank: null, cosine: 0.512 });
    expect(t.orph!.postFilter).toBeNull();
  });

  it("finalRank counts from the start of the final order, beyond the current page", () => {
    const t = buildExplainTrace(input(["f"], { offset: 2 }));
    expect(t.f).toMatchObject({ finalRank: 3, lostAt: "returned" });
  });

  it("caps the traced ids at MAX_EXPLAIN_IDS and de-duplicates them", () => {
    const ids = ["a", "a", "b", "c", "e", "f", "dup", "zz"];
    expect(Object.keys(buildExplainTrace(input(ids)))).toEqual(["a", "b", "c", "e", "f"]);
    expect(MAX_EXPLAIN_IDS).toBe(5);
  });
});

describe("buildExplainTrace — boosts (ranking-transparency P2, D5)", () => {
  it("trace carries boost signals for a traced id", () => {
    const boosts = { a: [{ signal: "title_match", factor: 1.5 }, { signal: "access_open", factor: 1.05 }] } as Record<string, { signal: string; factor: number }[]>;
    const t = buildExplainTrace(input(["a", "zz"], { boostsOf: (id) => boosts[id] }));
    expect(t["a"]!.boosts).toEqual(boosts["a"]);
    expect(t["zz"]!.boosts).toBeUndefined(); // never fused → no boosts
    expect(buildExplainTrace(input(["a"]))["a"]!.boosts).toBeUndefined(); // no lookup → field absent
  });
});
