/**
 * #353 (a) Phase 1 — the Qdrant pushdown filter must be the SAME predicate as the post-filter
 * (`passesPostFilter`), so pushing it into the vector leg can only change recall, never which
 * records are admissible (D1/D4). A tiny interpreter evaluates the emitted Qdrant clauses against
 * `buildFilterPayload(row)` and is compared with `passesPostFilter(row)` over a records × filters
 * matrix built from live row shapes (2026-10-10).
 */
import { describe, it, expect } from "vitest";
import { buildFilterPayload, toQdrantFilter, FILTER_PAYLOAD_VERSION, type QdrantCondition } from "../src/search/vector-filter.js";
import { passesPostFilter, type PostFilterRecord } from "../src/search/filter-split.js";
import type { SearchFilters } from "../src/search/types.js";

const base: PostFilterRecord = {
  year: null, lat: null, lon: null, unified_format: null, unified_subtype: null, viewable_online: null,
  state: null, has_image: null, licence_category: null, institution: null,
} as unknown as PostFilterRecord;
const rec = (o: Partial<PostFilterRecord>): PostFilterRecord => ({ ...base, ...o }) as PostFilterRecord;

// Live shapes: an NMA gown, a pm-transcripts speech, a PROV image, a GHAP place, a Trove undated image.
const RECORDS: PostFilterRecord[] = [
  rec({ unified_format: "object", unified_subtype: "costume", year: 1925, state: "ACT", viewable_online: 1, has_image: 1, licence_category: "cc-by-nc", institution: "National Museum of Australia", lat: -35.29, lon: 149.12 }),
  rec({ unified_format: "text", unified_subtype: "speech", year: 1970, state: null, viewable_online: 1, has_image: 0, licence_category: "cc-by", institution: "Department of the Prime Minister and Cabinet" }),
  rec({ unified_format: "image", unified_subtype: "image", year: 1898, state: "VIC", viewable_online: 1, has_image: 1, licence_category: "unknown", institution: "Public Record Office Victoria" }),
  rec({ unified_format: "place", unified_subtype: "locality", year: null, state: "SA", viewable_online: 1, has_image: 0, licence_category: "cc-by", institution: "TLCMap", lat: -34.93, lon: 138.6 }),
  rec({ unified_format: "image", unified_subtype: "photograph", year: null, state: null, viewable_online: 0, has_image: 0, licence_category: null, institution: null }),
];

const FILTERS: SearchFilters[] = [
  {},
  { sources: ["nma"] },
  { format: "object" },
  { format: "object", yearFrom: 1920, yearTo: 1959 },
  { yearFrom: 1970 },
  { yearTo: 1900 },
  { subtype: ["speech"] },
  { subtype: ["speech", "costume"], yearFrom: 1925, yearTo: 1970 },
  { subtype: [] },
  { state: ["VIC", "SA"] },
  { viewableOnline: true },
  { viewableOnline: false },
  { hasImage: true },
  { hasImage: false },
  { licenceCategory: ["cc-by"] },
  { institution: ["TLCMap"] },
  { lat: -34.93, lon: 138.6, radiusKm: 10 },
  { lat: -35.3, lon: 149.13, radiusKm: 5, format: "object" },
  { lat: -20, lon: 120, radiusKm: 50 },
];

/** Evaluate a Qdrant `must` list against a payload the way Qdrant does for these clause kinds. */
function qdrantMatches(must: QdrantCondition[] | undefined, p: Record<string, unknown>): boolean {
  return (must ?? []).every((c) => {
    const v = p[c.key];
    if ("match" in c) {
      if ("any" in c.match) return v !== null && v !== undefined && (c.match.any as unknown[]).includes(v);
      return v === c.match.value;
    }
    if ("range" in c) {
      if (typeof v !== "number") return false;
      return (c.range.gte === undefined || v >= c.range.gte) && (c.range.lte === undefined || v <= c.range.lte);
    }
    const g = v as { lat: number; lon: number } | null;
    if (!g) return false;
    const b = c.geo_bounding_box;
    return g.lat <= b.top_left.lat && g.lat >= b.bottom_right.lat && g.lon >= b.top_left.lon && g.lon <= b.bottom_right.lon;
  });
}

describe("toQdrantFilter ≡ passesPostFilter (#353 a, D1/D4)", () => {
  it.each(FILTERS.map((f) => [JSON.stringify(f), f] as const))("filter %s", (_name, f) => {
    for (const r of RECORDS) {
      const q = toQdrantFilter(f);
      expect(qdrantMatches(q?.must, buildFilterPayload(r)), JSON.stringify(r)).toBe(passesPostFilter(r, f));
    }
  });

  it("returns undefined when only `sources` (already pushed) or nothing is set", () => {
    expect(toQdrantFilter({})).toBeUndefined();
    expect(toQdrantFilter({ sources: ["nma"] })).toBeUndefined();
    expect(toQdrantFilter({ subtype: [] })).toBeUndefined();
  });
});

describe("buildFilterPayload (#353 a, D1/D5)", () => {
  it("carries every D1 key + the schema marker, with explicit nulls and a geo point only for valid coords", () => {
    const p = buildFilterPayload(RECORDS[4]!);
    expect(p).toEqual({
      fp_v: FILTER_PAYLOAD_VERSION, unified_format: "image", unified_subtype: "photograph", year: null, state: null,
      viewable_online: 0, has_image: 0, licence_category: null, institution: null, location: null,
    });
    expect(buildFilterPayload(RECORDS[3]!).location).toEqual({ lat: -34.93, lon: 138.6 });
    expect(buildFilterPayload(rec({ lat: 0, lon: 0 })).location).toBeNull();
  });
});

describe("toQdrantFilter under the funnel qualifiers (funnel Phase 2, D7)", () => {
  it("drops the state clause with includeUnplaced and the year clause with includeUndated", () => {
    expect(toQdrantFilter({ state: ["VIC"], includeUnplaced: true })).toBeUndefined();
    expect(toQdrantFilter({ yearTo: 1899, includeUndated: true })).toBeUndefined();
    expect(toQdrantFilter({ format: "image", state: ["VIC"], includeUnplaced: true, yearTo: 1899 })?.must.map((c) => c.key))
      .toEqual(["unified_format", "year"]);
  });

  it("the pushed filter is a superset of the post-filter: it never drops a row the post-filter keeps", () => {
    const qualified: SearchFilters[] = [
      { state: ["VIC"], includeUnplaced: true },
      { yearFrom: 1890, yearTo: 1930, includeUndated: true },
      { format: "image", state: ["VIC"], includeUnplaced: true, yearTo: 1899, includeUndated: true },
    ];
    for (const f of qualified) {
      for (const r of [...RECORDS, rec({ state: null, year: null })]) {
        if (passesPostFilter(r, f)) expect(qdrantMatches(toQdrantFilter(f)?.must, buildFilterPayload(r)), JSON.stringify([f, r])).toBe(true);
      }
    }
  });
});
