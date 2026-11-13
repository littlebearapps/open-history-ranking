/**
 * Reciprocal Rank Fusion (RRF) Module
 *
 * Merges ranked result lists from multiple retrievers (BM25, vector, etc.)
 * into a single ranked list using the RRF formula:
 *
 *   RRF_score(d) = sum( weight_i / (k + rank_i) )
 *
 * Where k=60 is the standard constant and rank_i is the 1-based position
 * of document d in retriever i's result list.
 *
 * RRF is scale-independent — it operates on rank positions, not raw scores,
 * making it robust to different score distributions (BM25 vs cosine distance).
 */

import type { RankedList, FusedResult, QueryClass } from "./types.js";
import { RRF_K } from "./ranking-constants.js";
import { envVar } from "../lib/env.js";
import { createLogger } from "../logger.js";

/** search-eval 2b-1 (#989, D18): the strict `fts5` list's weight, and (lexical-class only) the primary vector's. */
export type FusionArm = { fts: number; classes?: QueryClass[]; vec?: number };

const CLASSES: readonly string[] = ["id", "quoted", "known-item", "descriptive"];
const inRange = (w: number): boolean => Number.isFinite(w) && w > 0 && w <= 4;

/**
 * `OH_FUSION_ARM`, for `:3848` eval arms only — prod units never set it. Closed vocabulary: `fts:<1–4>` ·
 * `lexical-class:<cls>[+<cls>]:<fts>/<vec>` (weights in (0, 4]); anything else warns and keeps the defaults (fail open).
 */
export function parseFusionArm(
  raw: string | undefined,
  warn: (msg: string, data: Record<string, unknown>) => void = (m, d) => createLogger("search").warn(m, d),
): FusionArm | undefined {
  if (raw === undefined) return undefined;
  const fts = /^fts:(\d+(?:\.\d+)?)$/.exec(raw)?.[1];
  if (fts !== undefined && Number(fts) >= 1 && Number(fts) <= 4) return { fts: Number(fts) };
  const lc = /^lexical-class:([a-z+-]+):(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(raw);
  if (lc) {
    const classes = lc[1]!.split("+");
    const [f, v] = [Number(lc[2]), Number(lc[3])];
    if (classes.every((c) => CLASSES.includes(c)) && inRange(f) && inRange(v)) return { classes: classes as QueryClass[], fts: f, vec: v };
  }
  warn("FUSION_ARM override invalid — using the default weights", { value: raw });
  return undefined;
}

export const FUSION_ARM = parseFusionArm(envVar("FUSION_ARM"));

/** The lists fusion sees under `arm`: the same array when unset or the class is not targeted (byte-identical). */
export function applyFusionArm(sets: RankedList[], cls: QueryClass, arm: FusionArm | undefined = FUSION_ARM): RankedList[] {
  if (!arm || (arm.classes && !arm.classes.includes(cls))) return sets;
  return sets.map((s) =>
    s.retriever === "fts5" ? { ...s, weight: arm.fts }
    : s.retriever === "vector" && arm.vec !== undefined ? { ...s, weight: arm.vec }
    : s);
}

/**
 * Fuse multiple ranked result lists using Reciprocal Rank Fusion.
 *
 * @param resultSets - Array of ranked lists from different retrievers
 * @param k - RRF constant (default: 60). Higher k reduces the impact of high rankings.
 * @returns Fused results sorted by composite RRF score (descending)
 */
export function fuseRRF(
  resultSets: RankedList[],
  k: number = RRF_K,
): FusedResult[] {
  const scoreMap = new Map<
    string,
    { score: number; retrievers: string[]; ranks: Record<string, number> }
  >();

  for (const resultSet of resultSets) {
    const weight = resultSet.weight ?? 1.0;

    for (let i = 0; i < resultSet.results.length; i++) {
      const result = resultSet.results[i];
      const rank = i + 1; // 1-based rank
      const rrfContribution = weight / (k + rank);

      const existing = scoreMap.get(result.id);
      if (existing) {
        existing.score += rrfContribution;
        existing.retrievers.push(resultSet.retriever);
        existing.ranks[resultSet.retriever] = rank;
      } else {
        scoreMap.set(result.id, {
          score: rrfContribution,
          retrievers: [resultSet.retriever],
          ranks: { [resultSet.retriever]: rank },
        });
      }
    }
  }

  // Sort by RRF score descending
  const fused: FusedResult[] = [...scoreMap.entries()]
    .map(([id, data]) => ({
      id,
      score: data.score,
      retrievers: data.retrievers,
      ranks: data.ranks,
    }))
    .sort((a, b) => b.score - a.score);

  return fused;
}
