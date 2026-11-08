// =============================================================================
// Rerank-window instrumentation (#54; search-eval reads it)
// =============================================================================
//
// Flattens the cross-encoder rerank-input window into one row per candidate,
// carrying the per-candidate `source` + `rerankScore` + input/final/fused ranks, so a
// single captured rerank pass (explain=true) can be replayed offline.
//
// Pure: no DB, no vectors, no I/O. Emitted ONLY under explain=true — the non-explain
// search path never calls this, so the production ordering surface stays byte-identical.
//
// Rank semantics (deliberately three distinct ranks):
//   - rerankInputRank : position in the reranker-INPUT window (boostedScore order) — the
//                       order candidates were handed to Qwen3, before it reordered them.
//   - finalRank       : position in the AUTHORITATIVE final returned ordering (post-rerank
//                       `boosted`). The offline sim derives page membership from THIS —
//                       never by re-sorting rerankScore offline (ties / missing scores /
//                       stable-sort quirks make an offline re-sort diverge from live output).
//   - fusedRank       : position in the post-filter fused pool — a fusion-vs-rerank diagnostic.

export interface RerankWindowRow {
  id: string;
  /** Data source of the candidate (recordMap), or "unknown" if unresolved. */
  source: string;
  /** Cross-encoder relevance score; undefined if the reranker did not score this id. */
  rerankScore?: number;
  /** Position in the reranker-input window (0-based). */
  rerankInputRank: number;
  /** Position in the final returned ordering (0-based); -1 if absent from that order. */
  finalRank: number;
  /** Position in the post-filter fused pool (0-based); -1 if absent from that pool. */
  fusedRank: number;
}

export interface BuildRerankWindowParams {
  /** The reranker-input candidate ids, in input order (defines rerankInputRank). */
  rerankSetIds: string[];
  /** The final returned ordering (post-rerank `boosted`) — defines finalRank. */
  finalOrder: Array<{ id: string }>;
  /** The post-filter fused pool — defines fusedRank. */
  fusedOrder: Array<{ id: string }>;
  /** Resolve a candidate's source (caller maps recordMap → "unknown" fallback). */
  sourceOf: (id: string) => string;
  /** Resolve a candidate's rerank score (undefined if unscored). */
  rerankScoreOf: (id: string) => number | undefined;
}

/**
 * Build the per-candidate rerank-window rows for `_explain.rerankWindow`.
 *
 * Output row order follows `rerankSetIds` (reranker-input order) and is NOT re-sorted —
 * the offline simulation relies on `finalRank`/`fusedRank` for ordering, so keeping the
 * array stable makes the capture deterministic and diff-able.
 */
export function buildRerankWindow(p: BuildRerankWindowParams): RerankWindowRow[] {
  const finalRankMap = new Map(p.finalOrder.map((r, i) => [r.id, i] as const));
  const fusedRankMap = new Map(p.fusedOrder.map((r, i) => [r.id, i] as const));

  return p.rerankSetIds.map((id, i) => ({
    id,
    source: p.sourceOf(id),
    rerankScore: p.rerankScoreOf(id),
    rerankInputRank: i,
    finalRank: finalRankMap.get(id) ?? -1,
    fusedRank: fusedRankMap.get(id) ?? -1,
  }));
}
