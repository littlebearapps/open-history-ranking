/**
 * #353 (a) — push the explicit hard filters into the vector leg (plan pack
 * `docs/plans/vector-filter-pushdown-2026-10-10/`, Gate 0 ✅ 2026-10-10).
 *
 * The vector leg was an UNFILTERED 200-point draw (Qdrant's payload held only `{record_id,
 * source}`), so a filtered search whose lexical leg is empty saw only the slice that happened to
 * pass `passesPostFilter` (gown + object + 1920–59: 1 of 18). Two pieces live here:
 *  - `buildFilterPayload(row)`: the D1 fields every point carries, written by `upsertVectors()`;
 *  - `toQdrantFilter(hard)`: the same predicate as `firstFailingFilter()` (`filter-split.ts`),
 *    expressed as Qdrant `must` clauses. The post-filter stays the authority (D4), so drift
 *    between the two can cost recall, never admit a wrong record. `test/vector-filter.test.ts`
 *    pins the parity.
 */
import type { PostFilterRecord } from "./filter-split.js";
import type { SearchFilters } from "./types.js";
import { envVar } from "../lib/env.js";

/** Bump when the payload's shape changes; the coverage audit keys on it (D5 `fp_v`). */
export const FILTER_PAYLOAD_VERSION = 1;

export interface FilterPayload {
  fp_v: number;
  unified_format: string | null;
  unified_subtype: string | null;
  year: number | null;
  state: string | null;
  viewable_online: number | null;
  has_image: number | null;
  licence_category: string | null;
  institution: string | null;
  location: { lat: number; lon: number } | null;
}

export type QdrantCondition =
  | { key: string; match: { value: string | number } }
  | { key: string; match: { any: Array<string | number> } }
  | { key: string; range: { gte?: number; lte?: number } }
  | { key: string; geo_bounding_box: { top_left: { lat: number; lon: number }; bottom_right: { lat: number; lon: number } } };

export interface QdrantFilter {
  must: QdrantCondition[];
}

const validCoords = (lat: number | null, lon: number | null): boolean =>
  typeof lat === "number" && typeof lon === "number" && Number.isFinite(lat) && Number.isFinite(lon) &&
  !(lat === 0 && lon === 0) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;

/** The D1 payload for one row. Empty columns are explicit nulls (`set_payload` merges keys, D5). */
export function buildFilterPayload(r: PostFilterRecord): FilterPayload {
  return {
    fp_v: FILTER_PAYLOAD_VERSION,
    unified_format: r.unified_format ?? null,
    unified_subtype: r.unified_subtype ?? null,
    year: r.year ?? null,
    state: r.state ?? null,
    viewable_online: r.viewable_online ?? null,
    has_image: r.has_image ?? null,
    licence_category: r.licence_category ?? null,
    institution: r.institution ?? null,
    location: validCoords(r.lat, r.lon) ? { lat: r.lat as number, lon: r.lon as number } : null,
  };
}

/**
 * The post-only hard filters as Qdrant clauses, or undefined when there are none (`sources` is
 * already pushed by `searchVectors`). Mirrors `firstFailingFilter()` dimension by dimension,
 * including its geo bounding box.
 */
export function toQdrantFilter(hard: SearchFilters): QdrantFilter | undefined {
  const must: QdrantCondition[] = [];
  const { lat, lon, radiusKm } = hard;
  if (lat !== undefined && lon !== undefined && radiusKm !== undefined) {
    const dLat = radiusKm / 111.32;
    const dLon = radiusKm / (111.32 * Math.cos((lat * Math.PI) / 180));
    must.push({
      key: "location",
      geo_bounding_box: { top_left: { lat: lat + dLat, lon: lon - dLon }, bottom_right: { lat: lat - dLat, lon: lon + dLon } },
    });
  }
  if (hard.format) must.push({ key: "unified_format", match: { value: hard.format } });
  // Funnel Phase 2 (D7): must-only filters cannot say "OR IS NULL", so a qualified clause is dropped and the
  // post-filter governs — the pushed filter stays a superset.
  if ((hard.yearFrom !== undefined || hard.yearTo !== undefined) && !hard.includeUndated) {
    const range: { gte?: number; lte?: number } = {};
    if (hard.yearFrom !== undefined) range.gte = hard.yearFrom;
    if (hard.yearTo !== undefined) range.lte = hard.yearTo;
    must.push({ key: "year", range });
  }
  if (hard.subtype?.length) must.push({ key: "unified_subtype", match: { any: [...hard.subtype] } });
  if (hard.viewableOnline !== undefined) must.push({ key: "viewable_online", match: { value: hard.viewableOnline ? 1 : 0 } });
  if (hard.state?.length && !hard.includeUnplaced) must.push({ key: "state", match: { any: [...hard.state] } });
  if (hard.hasImage !== undefined) must.push({ key: "has_image", match: { value: hard.hasImage ? 1 : 0 } });
  if (hard.licenceCategory?.length) must.push({ key: "licence_category", match: { any: [...hard.licenceCategory] } });
  if (hard.institution?.length) must.push({ key: "institution", match: { any: [...hard.institution] } });
  return must.length ? { must } : undefined;
}

/** `OH_VECTOR_PUSHDOWN=true` turns the main-leg pushdown on (D6, default OFF). Read per call. */
export function vectorPushdownEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envVar("VECTOR_PUSHDOWN", env) === "true";
}
