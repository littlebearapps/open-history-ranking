/**
 * PROV series seek (#380) — a fourth retriever for `VPRS <n>` queries.
 *
 * On PROV items and images the series number lives only in `rich_metadata.flags.series_id`
 * (denormalised to the indexed `prov_series` column, migration 048) — never in the title or
 * the embedding text — so neither FTS nor the vector leg can connect "VPRS 1189" to the
 * series' 928 items. This leg seeks them on the index and hands fusion a ranked list: the
 * series record first, then its items.
 *
 * Weight: a record ranked 1st on BOTH the vector (2×) and FTS (1×) legs scores 3/61 ≈ 0.049;
 * at 4× the seek list's ranks 1–20 score ≥ 4/80 = 0.050, and ranks 1–6 still lead that record
 * after its largest likely boost (title substring, 1.2× → 0.059). `VPRS` queries skip the
 * reranker (`isLexicalExact`), so fusion + boosts are the final order.
 */

import type { RankedList } from "./types.js";

import { PROV_SERIES_SEEK_WEIGHT, CATALOGUE_REF_SEEK_WEIGHT, PUBLICATION_SEEK_WEIGHT } from "./ranking-constants.js";
export { PROV_SERIES_SEEK_WEIGHT, CATALOGUE_REF_SEEK_WEIGHT, PUBLICATION_SEEK_WEIGHT }; // re-exported for the seek tests

export function buildProvSeriesLeg(opts: {
  provSeries: string | undefined;
  mode: string;
  sources: readonly string[] | undefined;
  limit: number;
  seek: (series: string, limit: number) => string[];
}): RankedList | null {
  const { provSeries, mode, sources, limit, seek } = opts;
  if (!provSeries) return null;
  if (mode !== "hybrid" && mode !== "keyword") return null;
  if (sources && sources.length > 0 && !sources.includes("prov")) return null;
  const ids = seek(provSeries, limit);
  if (ids.length === 0) return null;
  return {
    retriever: "prov-series",
    results: ids.map((id, i) => ({ id, rank: i + 1, retriever: "prov-series" })),
    weight: PROV_SERIES_SEEK_WEIGHT,
  };
}

/**
 * #388 item 1 — the same known-item leg for an NMA object identifier or a VHD VHR number
 * (`catalogue_ref`, migration 049), which are in no record's text either. Same 4× weight and
 * mode/source gating as the series leg; the parser names the one source the identifier can be.
 */
export function buildCatalogueRefLeg(opts: {
  catalogueRef: { source: string; ref: string } | undefined;
  mode: string;
  sources: readonly string[] | undefined;
  limit: number;
  seek: (ref: string, limit: number) => string[];
}): RankedList | null {
  const { catalogueRef, mode, sources, limit, seek } = opts;
  if (!catalogueRef) return null;
  if (mode !== "hybrid" && mode !== "keyword") return null;
  if (sources && sources.length > 0 && !sources.includes(catalogueRef.source)) return null;
  const ids = seek(catalogueRef.ref, limit).filter((id) => id.startsWith(`${catalogueRef.source}-`));
  if (ids.length === 0) return null;
  return {
    retriever: "catalogue-ref",
    results: ids.map((id, i) => ({ id, rank: i + 1, retriever: "catalogue-ref" })),
    weight: CATALOGUE_REF_SEEK_WEIGHT,
  };
}

/**
 * #398 P2 (D8) — a `publication` filter's own list: the title's rows off its index. FTS ranks globally and deepens
 * only 5,000 ranked rows (#354), so a small title plus a common word can come back lexically empty. These rows are in
 * index order, not relevance order, so the leg's weight keeps its #1 below every ranked leg's last candidate: it fills
 * the pool, and the reranker orders what it brings.
 */
export function buildPublicationLeg(opts: {
  publication: readonly string[] | undefined;
  mode: string;
  sources: readonly string[] | undefined;
  limit: number;
  seek: (publication: readonly string[], limit: number) => string[];
}): RankedList | null {
  const { publication, mode, sources, limit, seek } = opts;
  if (!publication?.length) return null;
  if (mode !== "hybrid" && mode !== "keyword") return null;
  if (sources && sources.length > 0 && !sources.includes("trove")) return null;
  const ids = seek(publication, limit);
  if (ids.length === 0) return null;
  return {
    retriever: "publication-seek",
    results: ids.map((id, i) => ({ id, rank: i + 1, retriever: "publication-seek" })),
    weight: PUBLICATION_SEEK_WEIGHT,
  };
}
