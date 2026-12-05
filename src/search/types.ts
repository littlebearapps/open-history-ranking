/**
 * Search Pipeline Types — Hybrid BM25 + Vector Search
 */

import type { ThinRecord, UnifiedFormat, DataSource } from "../types.js";
import type { RerankWindowRow } from "./rerank-window.js";
import type { NameVariant } from "./place-aliases.js";

// =============================================================================
// Search Filters
// =============================================================================

export interface SearchFilters {
  sources?: DataSource[];
  format?: UnifiedFormat;
  yearFrom?: number;
  yearTo?: number;
  lat?: number;
  lon?: number;
  radiusKm?: number;
  // Phase C new filters
  subtype?: string[];
  viewableOnline?: boolean;
  state?: string[];
  hasImage?: boolean;
  licenceCategory?: string[];
  institution?: string[];
  /** #398 P2 — Trove newspaper title ids (`publication_id`, D1); exact, and a row with no title id fails it (D3). */
  publication?: string[];
  /** #1499 — `true` keeps only Trove articles flagged illustrated (`search_records.illustrated = 1`); false = no filter. */
  illustrated?: boolean;
  /**
   * source-provenance P10 — one creator (`record_creators.name_norm`), explicit only. `ids` is its member set, resolved
   * once by `executeSearch`: the post-filter's twin of the FTS WHERE's `record_creators` subquery.
   */
  creator?: { name_norm: string; ids: ReadonlySet<string> };
  /**
   * source-provenance P9 — one PROV agency (VA id), explicit only: its own rows or any record in its series. Resolved
   * once by `executeSearch` (`ProvAgencyFilter`, src/db.ts): `series` and `direct()` are the post-filter's twin of the
   * FTS WHERE's two subqueries on `va`. Structural here, so the exported search types never import the DB layer.
   */
  provAgency?: { va: string; series: ReadonlySet<string>; direct(id: string): boolean };
  /**
   * entity-hubs P2b (#991, D18) — a picked place, `placeRole=about`: an `about` link into the ring (`ids`, its place
   * ids), or with `includeUnlinked` no `about` link at all (Codex C7). `passes()` is the post-filter's twin of the FTS
   * WHERE's EXISTS over `record_place_links` (`PlaceLinkFilter`, src/db.ts); structural, like `provAgency`.
   */
  place?: { ids: ReadonlySet<string>; includeUnlinked: boolean; passes(id: string): boolean };
  /** Funnel Phase 2 (D3, D6): with `state`, also keep rows whose state IS NULL ("no place recorded"). */
  includeUnplaced?: boolean;
  /** Funnel Phase 2: with a year bound, also keep rows whose year IS NULL ("undated"). */
  includeUndated?: boolean;
}

export type SearchMode = "hybrid" | "vector" | "keyword";

/** Result ordering. `relevance` (default) is the ranked pipeline order; the year sorts
 * re-order the finalised candidate list with null/unknown years always last. */
export type SearchSort = "relevance" | "year_asc" | "year_desc";

// =============================================================================
// Retriever Results
// =============================================================================

/** A single result from a retriever (FTS5 or vector), ranked by position */
export interface RankedResult {
  id: string;
  rank: number; // 1-based position in result list
  retriever: string; // "fts5" | "vector" | "vector:reformulation-N"
  /**
   * The retriever's own score, kept for the per-search log line only (search-eval-loop
   * Phase 1): cosine for the vector legs, bm25 (negative, lower = better) for the strict
   * FTS leg, unset on the relaxed FTS leg (its rows carry a synthetic 0). `fuseRRF` never
   * reads it — fusion is rank-only.
   */
  score?: number;
}

/** A result set from one retriever */
export interface RankedList {
  retriever: string;
  results: RankedResult[];
  weight?: number; // Optional weight for weighted RRF (default: 1.0)
}

// =============================================================================
// Fused / Scored Results
// =============================================================================

/** A result after RRF fusion, with composite score */
export interface FusedResult {
  id: string;
  score: number; // RRF composite score (higher = better)
  retrievers: string[]; // Which retrievers found this result
  ranks: Record<string, number>; // Per-retriever rank positions
}

/** A result after metadata boosts */
export interface BoostedResult extends FusedResult {
  boostedScore: number;
  boosts: BoostDetail[];
}

export interface BoostDetail {
  signal: string; // "title_match" | "year_proximity" | "geo_proximity" | "format_match" | "access_open"
  factor: number; // Multiplicative boost factor
}

// =============================================================================
// FTS5 Results
// =============================================================================

export interface FTSResult {
  id: string;
  bm25Rank: number; // BM25 rank score (negative, lower = better)
}

// =============================================================================
// Search Response
// =============================================================================

export interface SearchTiming {
  parseMs?: number;
  embedMs: number;
  vectorSearchMs: number;
  ftsSearchMs: number;
  fusionMs: number;
  boostMs: number;
  rerankMs: number;
  dbLookupMs: number;
  dedupMs?: number;
  synthesisMs?: number;
  facetMs?: number;
  totalMs: number;
  /** #985 — served from the result cache (or a coalesced in-flight search); every stage field is then 0. */
  cacheHit?: boolean;
  cacheAgeMs?: number;
}

/** search-eval 2b-1 (#989, D18): `queryClass()` in query-parse.ts, plus the engine's FTS title-cover test. */
export type QueryClass = "id" | "quoted" | "known-item" | "descriptive";

export interface SearchExplain {
  mode: SearchMode;
  reranked: boolean;
  /** search-eval 2b-1 — the query's class, after the engine's known-item test. */
  queryClass?: QueryClass;
  /** search-eval 2b-1 — every fused list in fusion order: its ranked ids and weight, so fusion replays offline. */
  legs?: Array<{ retriever: string; weight: number; ids: string[] }>;
  candidatesPerRetriever: number;
  vectorCandidates: number;
  ftsCandidates: number;
  /** Rows from the bounded n−1 relaxed pass (#290); 0 when it did not run. */
  ftsRelaxedCandidates: number;
  /** Distinct rows from the place-alias FTS legs (`fts5-alias-N`, search-qa Phase 9); absent when none ran. */
  ftsAliasCandidates?: number;
  /** Present when a hard filter narrowed the vector leg's Qdrant source filter (#287 B). */
  vectorSources?:
    | { narrowedFrom: "institution"; sources: string[] }
    /** #353 A — the confined draw fired; `survivors` = its ids that passed the post-filter. */
    | { confined: { sources: string[]; survivors: number } };
  fusedCandidates: number;
  postFilteredCandidates: number;
  /** search-qa Phase 3 — fused ids dropped for having no SQLite row (orphan vectors). */
  orphanIdsDropped?: number;
  /** search-qa Phase 3 — rerank-window ids never scored for empty `embedding_text` (sunk). */
  emptyTextSunk?: number;
  /** search-qa Phase 3 — per-record stage trace for each `explainId` (`src/search/explain-trace.ts`). */
  trace?: Record<string, import("./explain-trace.js").ExplainTraceEntry>;
  /**
   * The ids that survived the hard post-filter, in fused order (search-eval-loop Phase 1b) —
   * lets a probe assert "record X is in the post-filter pool" independent of rerank and page
   * size. ≤ ~600 ids.
   */
  postFilteredIds?: string[];
  /** A hard filter made the strict FTS leg look past its first 1,000 ranked rows (#287 A). */
  ftsDeepened?: boolean;
  /** …and its 2 s deepening budget ran out first — the lexical pool is partial. */
  ftsBudgetExhausted?: boolean;
  /** …or it hit the 20k ranked-row cap still wanting survivors — also a partial pool. */
  ftsScanCapped?: boolean;
  rerankCandidates: number;
  finalCount: number;
  /** voyage-rerank-adoption Phase 2 — the reranker that served (absent = none / fusion order). */
  rerankProvider?: "voyage" | "deepinfra";
  /** True when an earlier reranker in the chain failed. */
  rerankFellBack?: boolean;
  rerankSkipped?: boolean;
  rerankSkipReason?: string;
  /**
   * Per-source record counts at each pipeline stage (#54 source-diversity diagnostic).
   * Reveals WHERE a single source saturates the candidate pool: each retriever's top-N,
   * the fused union, the post-filter survivors, and the returned page. Present only when
   * explain=true. Used by benchmarks/diversity.ts.
   */
  sourceDistribution?: {
    vector: Record<string, number>;
    fts: Record<string, number>;
    fused: Record<string, number>;
    postFiltered: Record<string, number>;
    finalPage: Record<string, number>;
  };
  topResults: Array<{
    id: string;
    rrfScore: number;
    boostedScore: number;
    rerankScore?: number;
    retrievers: string[];
    boosts: BoostDetail[];
  }>;
  /**
   * The FULL cross-encoder rerank-input window: one row per reranker-input candidate
   * (source + rerankScore + input/final/fused ranks). Present only when explain=true;
   * search-eval reads it.
   */
  rerankWindow?: RerankWindowRow[];
}

export interface Attribution {
  source: string;
  license: string;
  attribution: string;
  url: string;
}

/**
 * A place resolved from the query text by the gazetteer (#987, D3/D10). The bbox is the seam for a later retrieval
 * leg or hub page; P2 surfaces it as `_parsed.geoPlace`.
 */
export type GeoPlaceResult =
  | {
      status: "resolved";
      place: {
        /** ABS code with its structure prefix, e.g. `UCL202005`. */
        id: string;
        name: string;
        state: string;
        kind: "ucl" | "sal";
        /** [latMin, lonMin, latMax, lonMax], GDA2020 (≈ WGS84). */
        bbox: [number, number, number, number];
        lat: number;
        lon: number;
        radiusKm: number;
      };
    }
  | { status: "ambiguous" | "multiple" | "none"; candidates?: number };

export interface ParsedQueryInfo {
  /** The text the FTS5 leg matched on (#288 — numeric date token removed). */
  lexicalQuery: string;
  yearFrom?: number;
  yearTo?: number;
  formatIntent?: string;
  sourceHints: string[];
  /** Places named in the query, each with its aliases and their status (search-qa Phase 9). */
  nameVariants: NameVariant[];
  reformulations: string[];
}

export interface SearchExecution {
  reranked: boolean;
  degraded: boolean;
  warnings: string[];
  /** portal-uiux P8 — strict + relaxed FTS candidates; `complete` is false when the count can't be trusted (FTS timeout,
   *  an all-stop-word query, no FTS leg). Optional: a pinned list or cache entry from before P8 lacks it. */
  lexical?: { candidates: number; complete: boolean };
}

export interface HybridSearchResult {
  records: ThinRecord[];
  /** entity-hubs D44 — on a picked-place search only: the post-filtered pool's tier counts (the log's `placeTiers`). */
  placeTiers?: Record<"in" | "mostly" | "nearby" | "wider" | "none", number>;
  /**
   * Kept for compatibility (pagination + MCP consumers). It has ALWAYS been the size of the
   * post-filtered candidate pool (or the entity-group count when `group=true`) — see #260.
   */
  totalResults: number;
  /**
   * The post-filtered candidate pool: `CANDIDATE_COUNT` (200) × up to four retrieval legs,
   * typically 200–600 after overlap. NOT how many corpus records match — the engine never
   * counts the corpus (#260 / #63 D6). The portal renders "N results" plus a visible "closest records, not every match" line (portal-account D7).
   */
  candidateCount: number;
  /** Names what the counts measure; the only kind the engine produces today. */
  countKind: "candidate_pool";
  _attribution: Attribution[];
  timing: SearchTiming;
  _warnings?: string[];
  /** #1181 — what ranked this page: a reranker reordered it; a leg/provider failure weakened it; every warning. Optional
   *  only so an entry written before #1181 still reads (consumers treat absent as false / none). */
  execution?: SearchExecution;
  _explain?: SearchExplain;
  /** online-ranking-learning P2 (#995) — present only on an interleaved list (`OH_INTERLEAVE`, organic portal): the
   *  comparison id and the team (arm) that supplied each card on this page, in card order. */
  _interleave?: { comparison: string; teams: Array<"a" | "b"> };
  _parsed?: ParsedQueryInfo;
  grouped?: GroupedResult[];
  groupCount?: number;
  synthesis?: string;
  facets?: SearchFacets;
  /** source-provenance P3 — registry names (masked under D3) for the raw `institution` filter keys; absent when unset. */
  institution_names?: Record<string, string>;
  pagination?: PaginationInfo;
  /** institution-identity P3 — set when `body` was given: the expansion this search filtered on, and its generation. */
  body?: { body_key: string; display_name: string; keys: string[]; generation: number; members_hash: string };
  _served: SearchServed;
}

/** portal-reports P5 — how this response was produced, from values the pipeline already holds: a report snapshot's
 *  evidence, never sent to MCP (R02). A cache hit carries the block of the search that filled the entry. */
export interface SearchServed {
  /** The booted engine's short git sha, as `/health` reports it ("unknown" without git). */
  engineSha: string;
  /** `RANKING_SHA` — the fingerprint `docs/about/how-search-ranks.md` pins. */
  rankingSha: string;
  /** `skipped` = the adaptive skip, named by `reason`; `fellBack` = a provider failed (the next one served, or none did). */
  rerank: { provider: string | null; fellBack: boolean; skipped: boolean; reason?: string };
  /** Parser inferences (boosts, not filters); `placeExpanded` = the matched places; `reformulations` = query vectors embedded. */
  parsed: { years?: { from?: number; to?: number }; format?: string; placeExpanded?: string[]; reformulations: number };
}

// =============================================================================
// Cross-Source Deduplication (Phase 5)
// =============================================================================

export interface RecordVariant {
  id: string;
  source: string;
  url: string;
  /** A GHAP variant's layer (`rich_metadata.collection`), else null: the portal's D14 page veil reads it (cultural-content-notes Phase 3 ruling 1). */
  collection: string | null;
  /** #1293 U10 — the variant's own title (the tiny_metadata one it was grouped on) and year, so a list can name it. */
  title: string | null;
  year: number | null;
}

export interface GroupedResult {
  primary: ThinRecord;
  variants: RecordVariant[];
}

// =============================================================================
// Facets (Phase 7)
// =============================================================================

export interface SearchFacets {
  source: FacetBucket[];
  decade: FacetBucket[];
  format: FacetBucket[];
  institution: FacetBucket[];
  // Phase C new facets
  state: FacetBucket[];
  subtype: FacetBucket[];
  viewableOnline: FacetBucket[];
  hasImage: FacetBucket[];
  licenceCategory: FacetBucket[];
  /** #398 P3 (D5) — Trove newspaper titles among the pool's article rows, top 15, labelled. */
  publication: FacetBucket[];
}

export interface FacetBucket {
  value: string;
  count: number;
  /** #398 P3 — a display name when `value` is an id (publication: the Trove title). */
  label?: string;
}

// =============================================================================
// Pagination (Phase 7)
// =============================================================================

export interface PaginationInfo {
  cursor?: string;
  prevCursor?: string;
  /** #1495 — this page's own cursor, so a client that shows fewer cards (MCP's size cap) can re-mint offset + kept. */
  pageCursor?: string;
  page: number;
  pageSize: number;
  totalResults: number;
  totalPages: number;
  hasNext: boolean;
  hasPrev: boolean;
}
