/**
 * Cursor-Based Pagination Module
 *
 * Encodes pagination state as an opaque base64url cursor string.
 * Includes a query hash to detect stale cursors (query changed between pages).
 */

import { createHash } from "node:crypto";
import type { PaginationInfo } from "./types.js";

export interface PaginationCursor {
  offset: number;
  queryHash: string;
  /** online-ranking-learning P2 (D4) — the interleave seed, only on an interleaved list (absent ⇒ today's cursor). */
  seed?: number;
  /** #1179 — the id of the pinned ordered list this traversal pages over (`pinned-list.ts`; absent on a pre-#1179 cursor). */
  list?: string;
}

const LIST_RE = /^[0-9a-f]{12}$/;

/**
 * Compute a query hash from canonical search parameters.
 * First 8 hex chars of SHA-256 of sorted canonical JSON.
 */
export function computeQueryHash(params: {
  q: string;
  mode: string;
  sources?: string[];
  format?: string;
  yearFrom?: number;
  yearTo?: number;
  lat?: number;
  lon?: number;
  radiusKm?: number;
  group?: boolean;
  // Including these means a cursor minted under one ordering / page size / result-shaping
  // filter fails fast with a 400 ("start a new search") instead of slicing an offset into a
  // different result set. `sort` is essential (it re-orders the whole list); the rest harden
  // cursor reuse once filter forms drive pagination.
  sort?: string;
  pageSize?: number;
  /** #1141 — present only as `false` (rerank off), so the default hash is unchanged. */
  rerank?: false;
  /** #353 policy tokens (`vx:v1:N<n>`, `vp:v1`), present only when the flag is ON — see
   *  `searchPolicyHashFields` (`vector-exact.ts`). Absent ⇒ today's hash, byte for byte. */
  vectorExact?: string;
  vectorPushdown?: string;
  vectorConfined?: string;
  subtype?: string[];
  state?: string[];
  viewableOnline?: boolean;
  hasImage?: boolean;
  licenceCategory?: string[];
  institution?: string[];
  /** #398 P2 — absent ⇒ today's hash. */
  publication?: string[];
  /** source-provenance P10 — a creator's name_norm; absent ⇒ today's hash. */
  creator?: string;
  /** source-provenance P9 — a PROV agency VA id; absent ⇒ today's hash. */
  provAgency?: string;
  /** institution-identity P3 — the body_key and its members_hash, set only for a body search (else absent ⇒ today's hash). */
  body?: string;
  bodyMembers?: string;
  /** Funnel Phase 2 — pass `true` or undefined (never false) so an unqualified search keeps its hash. */
  includeUnplaced?: boolean;
  includeUndated?: boolean;
  /** #1499 — `true` or absent ⇒ today's hash. */
  illustrated?: boolean;
  /** entity-hubs P2b (Codex C4) — set only with `place`: the pick, its qualifiers and every generation that can reorder
   *  the list (backbone, link build, title file, ranking). Absent ⇒ today's hash. */
  place?: string;
  ring?: string;
  placeRole?: string;
  includeUnlinked?: boolean;
  placeBackbone?: string;
  placeBuild?: number;
  titlePlaces?: string;
  placeRanking?: string;
}): string {
  // The array replacer sorts the keys AND whitelists them at every depth: a nested object value would hash as {}.
  const canonical = JSON.stringify(params, Object.keys(params).sort());
  return createHash("sha256").update(canonical).digest("hex").slice(0, 8);
}

export function encodeCursor(cursor: PaginationCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

export function decodeCursor(cursorString: string): PaginationCursor | null {
  try {
    const json = Buffer.from(cursorString, "base64url").toString("utf-8");
    const parsed = JSON.parse(json) as Record<string, unknown>;
    const offset = parsed.offset;
    if (!Number.isSafeInteger(offset) || (offset as number) < 0 || typeof parsed.queryHash !== "string") {
      return null;
    }
    const seed = Number.isSafeInteger(parsed.seed) ? (parsed.seed as number) : undefined;
    const list = parsed.list;
    if (list !== undefined && (typeof list !== "string" || !LIST_RE.test(list))) return null;
    return { offset: offset as number, queryHash: parsed.queryHash, ...(seed !== undefined ? { seed } : {}), ...(list !== undefined ? { list } : {}) };
  } catch {
    // logging-exempt: malformed pagination cursor from client → null → caller returns 400.
    return null;
  }
}

export function buildPaginationInfo(
  offset: number,
  pageSize: number,
  totalResults: number,
  queryHash: string,
  seed?: number,
  list?: string,
): PaginationInfo {
  const totalPages = Math.ceil(totalResults / pageSize);
  const page = Math.floor(offset / pageSize) + 1;
  const hasNext = offset + pageSize < totalResults;
  const hasPrev = offset > 0;

  return {
    cursor: hasNext ? encodeCursor({ offset: offset + pageSize, queryHash, seed, list }) : undefined,
    prevCursor: hasPrev ? encodeCursor({ offset: Math.max(0, offset - pageSize), queryHash, seed, list }) : undefined,
    pageCursor: encodeCursor({ offset, queryHash, seed, list }),
    page,
    pageSize,
    totalResults,
    totalPages,
    hasNext,
    hasPrev,
  };
}
