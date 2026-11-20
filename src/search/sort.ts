/**
 * Alternate result ordering — sort a finalised candidate list by year.
 *
 * Applied in `executeSearch` AFTER cross-encoder rerank and BEFORE entity grouping (so
 * grouped primaries become the newest/oldest duplicate too — `groupByEntity` keeps the
 * first-seen record as primary).
 *
 * Relevance floor (#357, ruling A 2026-10-07; N = 25 ruled 2026-10-09 — 50 left 3/20 Maldon on
 * page 1, 25 gives 14/20 on the live pool): only the top `YEAR_SORT_RELEVANCE_FLOOR`
 * candidates in relevance order (reranked when rerank ran) are year-sorted; the rest follow
 * them in relevance order. The pool legitimately carries low-relevance members (RRF + the
 * n−1 relaxed pass), and a whole-pool year sort promoted exactly those — "Maldon Main Street
 * hotel" oldest-first filled page 1 with 1870 photographs of other towns.
 *
 * Invariants:
 *  - `relevance` is a no-op (the pipeline order stands).
 *  - records with a null/unknown year always sort last, in both directions.
 *  - within an equal year, the input order (post-rerank relevance) is preserved via a
 *    captured ordinal, so the sort is deterministic for a given input. Pages stay stable
 *    because later pages slice page 1's pinned list (#1179), not because the input repeats.
 */
import type { SearchSort } from "./types.js";

/** Minimal shape the year sort needs from each candidate. */
interface HasId {
  id: string;
}

/** Structural view of the record lookup (a `Map<string, { year }>` satisfies this). */
interface YearLookup {
  get(id: string): { year: number | null } | undefined;
}

/** How many top-relevance candidates a year sort re-orders (#357). */
export const YEAR_SORT_RELEVANCE_FLOOR = 25;

/**
 * Re-order the top {@link YEAR_SORT_RELEVANCE_FLOOR} of `boosted` in place by year; the rest
 * keep their relevance order after them. No-op when `sort === "relevance"`.
 */
export function sortBoostedByYear<T extends HasId>(
  boosted: T[],
  recordMap: YearLookup,
  sort: SearchSort,
): void {
  if (sort === "relevance") return;
  const dir = sort === "year_asc" ? 1 : -1;
  const head = boosted.slice(0, YEAR_SORT_RELEVANCE_FLOOR);
  const relevanceOrdinal = new Map(head.map((r, i) => [r.id, i]));
  head.sort((a, b) => {
    const ya = recordMap.get(a.id)?.year ?? null;
    const yb = recordMap.get(b.id)?.year ?? null;
    if (ya === null && yb !== null) return 1; // nulls/unknown last
    if (ya !== null && yb === null) return -1;
    if (ya !== null && yb !== null && ya !== yb) return (ya - yb) * dir;
    return (relevanceOrdinal.get(a.id) ?? 0) - (relevanceOrdinal.get(b.id) ?? 0);
  });
  boosted.splice(0, head.length, ...head);
}
