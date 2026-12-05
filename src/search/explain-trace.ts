/**
 * Per-record stage trace for `explain=true&explainId=<id>` (search-qa Phase 3, P-a).
 *
 * For each traced id, says where the search lost it (or kept it): every retriever's rank,
 * the fused rank and RRF score, the post-filter verdict with the first failing key, the rerank
 * window (input rank, score, or sunk for empty `embedding_text`), dedup absorption, and the
 * final rank. For an id that never reached the fused pool, the exact cosine (via `scoreByIds`)
 * separates an HNSW miss from a low score.
 *
 * Pure: `executeSearch` gathers the inputs, this shapes them. It runs only when `explainId` is
 * present, so a normal search allocates nothing here.
 */
import type { BoostDetail, FusedResult, RankedList } from "./types.js";

/** place-tier.ts's `TierInfo`, structurally (this file is in the public export; place-tier.ts joins it in slice C). */
type TierInfo = { tier: "in" | "mostly" | "nearby" | "wider" | null; distanceKm?: number; onTopic?: boolean };

export const MAX_EXPLAIN_IDS = 5;

/** The earliest stage that lost the record, in pipeline order. */
export type ExplainLossStage =
  | "not-retrieved" // in no retriever's list (see `cosine`)
  | "orphan" // retrieved, but no SQLite row
  | "post-filter" // failed a hard filter (`postFilter.failedFilter`)
  | "returned" // on the requested page
  | "dedup" // absorbed into another record's group
  | "rerank-empty-text" // in the rerank window but sunk: no embedding_text to score
  | "outranked"; // survived every stage, ranked off the requested page

export interface ExplainTraceEntry {
  /** retriever → 1-based rank in that retriever's list. */
  legs: Record<string, number>;
  fusedRank: number | null;
  rrfScore: number | null;
  orphan: boolean;
  /** null when the record never reached the post-filter (not fused, or orphan). */
  postFilter: { pass: boolean; failedFilter?: string } | null;
  rerank: { inWindow: boolean; inputRank: number | null; score: number | null; emptyText: boolean };
  dedupAbsorbedInto?: string;
  /** 1-based position in the final ordered list (all pages); null when absent from it. */
  finalRank: number | null;
  /** Exact cosine to the primary query vector, for an id that was never fused. */
  cosine?: number;
  /** ranking-transparency P2 (D5): the metadata boosts this record received; read by the portal's `/why`. */
  boosts?: BoostDetail[];
  /** entity-hubs P2b — on a picked-place search only: the record's tier (null = none) and, for `nearby`, km past the edge. */
  placeTier?: TierInfo["tier"];
  distanceKm?: number;
  /** entity-hubs D44 — at or above the picked-place relevance floor (absent for an id outside the pool). */
  placeOnTopic?: boolean;
  lostAt: ExplainLossStage;
}

export interface ExplainTraceInput {
  ids: string[];
  resultSets: RankedList[];
  /** The pool the post-filter saw (the RRF output). */
  fused: FusedResult[];
  hasRecord: (id: string) => boolean;
  /** Called only for ids with a record; `firstFailingFilter` against the hard filters. */
  failedFilter: (id: string) => string | null;
  rerankWindow: string[];
  emptyTextIds: ReadonlySet<string>;
  rerankScoreOf: (id: string) => number | undefined;
  /** Final ordered ids (group primaries when group=true). */
  finalOrder: string[];
  absorbedInto: (id: string) => string | undefined;
  pageSize: number;
  offset: number;
  cosineOf?: (id: string) => number | undefined;
  /** The boosts a fused record received (undefined for an id never boosted). */
  boostsOf?: (id: string) => BoostDetail[] | undefined;
  /** entity-hubs P2b — the record's place tier; set only when `place` is (undefined for an id with no record). */
  placeTierOf?: (id: string) => TierInfo | undefined;
}

export function buildExplainTrace(i: ExplainTraceInput): Record<string, ExplainTraceEntry> {
  const ids = [...new Set(i.ids)].slice(0, MAX_EXPLAIN_IDS);
  const fusedIndex = new Map(i.fused.map((f, idx) => [f.id, idx]));
  const windowIndex = new Map(i.rerankWindow.map((id, idx) => [id, idx]));
  const finalIndex = new Map(i.finalOrder.map((id, idx) => [id, idx]));
  const out: Record<string, ExplainTraceEntry> = {};

  for (const id of ids) {
    const legs: Record<string, number> = {};
    for (const rs of i.resultSets) {
      const hit = rs.results.find((r) => r.id === id);
      if (hit) legs[rs.retriever] = hit.rank;
    }
    const fIdx = fusedIndex.get(id);
    const fusedEntry = fIdx === undefined ? undefined : i.fused[fIdx];
    const orphan = fusedEntry !== undefined && !i.hasRecord(id);
    const failed = fusedEntry !== undefined && !orphan ? i.failedFilter(id) : null;
    const postFilter = fusedEntry === undefined || orphan ? null : failed ? { pass: false, failedFilter: failed } : { pass: true };
    const wIdx = windowIndex.get(id);
    const emptyText = i.emptyTextIds.has(id);
    const fin = finalIndex.get(id);
    const absorbed = i.absorbedInto(id);
    const onPage = fin !== undefined && fin >= i.offset && fin < i.offset + i.pageSize;

    let lostAt: ExplainLossStage;
    if (fusedEntry === undefined) lostAt = "not-retrieved";
    else if (orphan) lostAt = "orphan";
    else if (failed) lostAt = "post-filter";
    else if (onPage) lostAt = "returned";
    else if (absorbed) lostAt = "dedup";
    else if (emptyText) lostAt = "rerank-empty-text";
    else lostAt = "outranked";

    const entry: ExplainTraceEntry = {
      legs,
      fusedRank: fIdx === undefined ? null : fIdx + 1,
      rrfScore: fusedEntry?.score ?? null,
      orphan,
      postFilter,
      rerank: {
        inWindow: wIdx !== undefined,
        inputRank: wIdx === undefined ? null : wIdx + 1,
        score: i.rerankScoreOf(id) ?? null,
        emptyText,
      },
      finalRank: fin === undefined ? null : fin + 1,
      lostAt,
    };
    if (absorbed) entry.dedupAbsorbedInto = absorbed;
    const boosts = i.boostsOf?.(id);
    if (boosts) entry.boosts = boosts;
    const tier = i.placeTierOf?.(id);
    if (tier) {
      entry.placeTier = tier.tier;
      if (tier.distanceKm !== undefined) entry.distanceKm = Math.round(tier.distanceKm * 10) / 10;
      if (tier.onTopic !== undefined) entry.placeOnTopic = tier.onTopic;
    }
    if (fusedEntry === undefined) {
      const cos = i.cosineOf?.(id);
      if (cos !== undefined) entry.cosine = cos;
    }
    out[id] = entry;
  }
  return out;
}
