import { describe, it, expect } from "vitest";
import { buildRerankWindow } from "./rerank-window.js";

// The helper flattens the reranker-input window into per-candidate rows carrying the
// source + rerankScore + ranks. Pure — no DB/vectors.

describe("buildRerankWindow", () => {
  it("emits one row per reranker-input candidate with source, score, and ranks", () => {
    // reranker-input order (boostedScore order) — this defines rerankInputRank:
    const rerankSetIds = ["a", "b", "c", "d"];
    // final post-rerank order — the reranker reordered the window: c, a, d, b
    const finalOrder = [{ id: "c" }, { id: "a" }, { id: "d" }, { id: "b" }];
    // fusion order (post-filter) — "e" survived fusion but did NOT enter the rerank set:
    const fusedOrder = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }, { id: "e" }];
    const sources: Record<string, string> = { a: "trove", b: "prov", c: "trove", d: "nma" };
    const scores: Record<string, number> = { a: 0.4, b: 0.1, c: 0.9, d: 0.3 };

    const out = buildRerankWindow({
      rerankSetIds,
      finalOrder,
      fusedOrder,
      sourceOf: (id) => sources[id] ?? "unknown",
      rerankScoreOf: (id) => scores[id],
    });

    expect(out).toHaveLength(4);
    // rerankInputRank == position in the reranker-input window
    expect(out.map((r) => r.rerankInputRank)).toEqual([0, 1, 2, 3]);
    // finalRank reflects the AUTHORITATIVE post-rerank ordering (never re-derived offline)
    expect(out.find((r) => r.id === "c")!.finalRank).toBe(0);
    expect(out.find((r) => r.id === "a")!.finalRank).toBe(1);
    expect(out.find((r) => r.id === "d")!.finalRank).toBe(2);
    expect(out.find((r) => r.id === "b")!.finalRank).toBe(3);
    // fusedRank reflects the fusion order
    expect(out.find((r) => r.id === "a")!.fusedRank).toBe(0);
    expect(out.find((r) => r.id === "d")!.fusedRank).toBe(3);
    // per-candidate source + score are joined in
    expect(out.find((r) => r.id === "c")!.source).toBe("trove");
    expect(out.find((r) => r.id === "d")!.source).toBe("nma");
    expect(out.find((r) => r.id === "c")!.rerankScore).toBe(0.9);
    expect(out.find((r) => r.id === "b")!.rerankScore).toBe(0.1);
  });

  it("returns -1 finalRank/fusedRank for a candidate absent from those orders", () => {
    const out = buildRerankWindow({
      rerankSetIds: ["x"],
      finalOrder: [], // x not present (e.g. no rerankScore → dropped below the window tail)
      fusedOrder: [],
      sourceOf: () => "unknown",
      rerankScoreOf: () => undefined,
    });
    expect(out[0].finalRank).toBe(-1);
    expect(out[0].fusedRank).toBe(-1);
    expect(out[0].rerankScore).toBeUndefined();
    expect(out[0].source).toBe("unknown");
  });

  it("falls back to 'unknown' source and undefined score via the accessors", () => {
    const out = buildRerankWindow({
      rerankSetIds: ["a", "b"],
      finalOrder: [{ id: "a" }, { id: "b" }],
      fusedOrder: [{ id: "a" }, { id: "b" }],
      sourceOf: (id) => (id === "a" ? "vhd" : "unknown"),
      rerankScoreOf: (id) => (id === "a" ? 0.5 : undefined),
    });
    expect(out[0]).toMatchObject({ id: "a", source: "vhd", rerankScore: 0.5, finalRank: 0 });
    expect(out[1]).toMatchObject({ id: "b", source: "unknown", finalRank: 1 });
    expect(out[1].rerankScore).toBeUndefined();
  });

  it("preserves reranker-input order in the output rows (stable, no re-sort)", () => {
    const out = buildRerankWindow({
      rerankSetIds: ["z", "y", "x"],
      finalOrder: [{ id: "x" }, { id: "y" }, { id: "z" }],
      fusedOrder: [{ id: "z" }, { id: "y" }, { id: "x" }],
      sourceOf: () => "trove",
      rerankScoreOf: () => 0.5,
    });
    // Output row order follows rerankSetIds, NOT finalOrder — the offline sim relies on
    // finalRank for page membership, not on the row array order.
    expect(out.map((r) => r.id)).toEqual(["z", "y", "x"]);
  });
});
