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

import type { RankedList, FusedResult } from "./types.js";
import { RRF_K } from "./ranking-constants.js";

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
