/**
 * Search `sort=year_asc|year_desc` parameter (docs/plans/search-portal-2026-06-07/03).
 *
 * Covers the pure year-ordering helper (`sortBoostedByYear`), the cursor-hash hardening
 * that makes a cross-sort cursor replay fail with a 400, and the grouped-primary
 * consequence of sorting `boosted` before `groupByEntity`.
 */
import { describe, it, expect } from "vitest";
import { sortBoostedByYear, YEAR_SORT_RELEVANCE_FLOOR } from "../src/search/sort.js";
import { computeQueryHash, encodeCursor, decodeCursor } from "../src/search/pagination.js";
import { groupByEntity } from "../src/search/dedup.js";
import type { ThinRecord } from "../src/types.js";

// --- fixtures -------------------------------------------------------------

/** A candidate as it exists in the `boosted` array post-rerank — only `.id` is read. */
function cand(id: string) {
  return { id };
}

/** A year lookup mirroring `recordMap: Map<string, ThinRecord>`. */
function yearMap(entries: Array<[string, number | null]>) {
  return new Map(entries.map(([id, year]) => [id, { year }]));
}

function ids<T extends { id: string }>(arr: T[]): string[] {
  return arr.map((r) => r.id);
}

// --- the year-ordering helper --------------------------------------------

describe("sortBoostedByYear relevance floor (#357)", () => {
  // The Maldon shape: the relevant records sit in the top of the relevance order, the pool's
  // low-relevance tail (RRF + the n−1 relaxed pass) carries OLDER years on other topics.
  const N = 60;
  const boosted = () => Array.from({ length: N }, (_, i) => cand(i < YEAR_SORT_RELEVANCE_FLOOR ? `maldon-${i}` : `other-${i}`));
  const map = yearMap(Array.from({ length: N }, (_, i): [string, number | null] =>
    i < YEAR_SORT_RELEVANCE_FLOOR ? [`maldon-${i}`, 1900 + (i % 7) * 10] : [`other-${i}`, 1870]));

  it("year-sorts only the top YEAR_SORT_RELEVANCE_FLOOR by relevance; the tail follows in relevance order", () => {
    expect(YEAR_SORT_RELEVANCE_FLOOR).toBe(25); // Nathan, 2026-10-09 (#357 decision request A′)
    const b = boosted();
    sortBoostedByYear(b, map, "year_asc");
    const head = ids(b).slice(0, YEAR_SORT_RELEVANCE_FLOOR);
    expect(head.every((id) => id.startsWith("maldon-"))).toBe(true); // page 1 stays on-topic
    const years = head.map((id) => map.get(id)!.year!);
    expect(years).toEqual([...years].sort((x, y) => x - y));
    expect(ids(b).slice(YEAR_SORT_RELEVANCE_FLOOR)).toEqual(Array.from({ length: N - YEAR_SORT_RELEVANCE_FLOOR }, (_, i) => `other-${YEAR_SORT_RELEVANCE_FLOOR + i}`));
  });

  it("meets the falsifier on the live Maldon pool shape (≥ 10 of page 1 on-topic under year_asc)", () => {
    // Live 2026-10-08 (q=Maldon Main Street hotel&format=image): Voyage put all 18 Maldon-titled
    // records at relevance ranks 0–17 (mostly 1964–1975); ranks 18+ are other towns' "Main Street
    // … hotel" photos, mostly 1890–1920. Under the whole-pool sort page 1 held 3 Maldon records.
    const live = Array.from({ length: 202 }, (_, i) => cand(i < 18 ? `maldon-${i}` : `other-${i}`));
    const liveYears = yearMap(Array.from({ length: 202 }, (_, i): [string, number | null] =>
      i < 18 ? [`maldon-${i}`, 1964 + (i % 12)] : [`other-${i}`, 1890 + (i % 31)]));
    sortBoostedByYear(live, liveYears, "year_asc");
    const page1 = ids(live).slice(0, 20);
    expect(page1.filter((id) => id.startsWith("maldon-")).length).toBeGreaterThanOrEqual(10);
  });

  it("year_desc obeys the same floor, and a pool at or under the floor sorts whole", () => {
    const b = boosted();
    sortBoostedByYear(b, map, "year_desc");
    expect(ids(b).slice(YEAR_SORT_RELEVANCE_FLOOR).every((id) => id.startsWith("other-"))).toBe(true);
    const small = [cand("a"), cand("b")];
    sortBoostedByYear(small, yearMap([["a", 1990], ["b", 1880]]), "year_asc");
    expect(ids(small)).toEqual(["b", "a"]);
  });
});

describe("sortBoostedByYear", () => {
  it("relevance is a no-op — the pipeline order stands", () => {
    const boosted = [cand("a"), cand("b"), cand("c")];
    const map = yearMap([["a", 1990], ["b", 1880], ["c", 2000]]);
    sortBoostedByYear(boosted, map, "relevance");
    expect(ids(boosted)).toEqual(["a", "b", "c"]);
  });

  it("year_desc orders newest→oldest with null/unknown years last", () => {
    const boosted = [cand("a"), cand("b"), cand("c"), cand("d")];
    const map = yearMap([["a", 1990], ["b", 1880], ["c", 2000], ["d", null]]);
    sortBoostedByYear(boosted, map, "year_desc");
    expect(ids(boosted)).toEqual(["c", "a", "b", "d"]); // 2000, 1990, 1880, null
  });

  it("year_asc orders oldest→newest with null/unknown years last", () => {
    const boosted = [cand("a"), cand("b"), cand("c"), cand("d")];
    const map = yearMap([["a", 1990], ["b", 1880], ["c", 2000], ["d", null]]);
    sortBoostedByYear(boosted, map, "year_asc");
    expect(ids(boosted)).toEqual(["b", "a", "c", "d"]); // 1880, 1990, 2000, null
  });

  it("treats an id missing from the record map as null-year (sorts last)", () => {
    const boosted = [cand("present"), cand("missing")];
    const map = yearMap([["present", 1950]]); // 'missing' absent
    sortBoostedByYear(boosted, map, "year_desc");
    expect(ids(boosted)).toEqual(["present", "missing"]);
    sortBoostedByYear(boosted, map, "year_asc");
    expect(ids(boosted)).toEqual(["present", "missing"]);
  });

  it("preserves post-rerank relevance order within an equal year", () => {
    // Relevance order is b, a, c; all share year 1900 → order must be unchanged.
    const boosted = [cand("b"), cand("a"), cand("c")];
    const map = yearMap([["a", 1900], ["b", 1900], ["c", 1900]]);
    sortBoostedByYear(boosted, map, "year_desc");
    expect(ids(boosted)).toEqual(["b", "a", "c"]);
  });

  it("keeps relevance order among same-year ties while ordering distinct years", () => {
    // Relevance: a,b,c,d. Years: a=1950, b=1950, c=1900, d=1950.
    const boosted = [cand("a"), cand("b"), cand("c"), cand("d")];
    const map = yearMap([["a", 1950], ["b", 1950], ["c", 1900], ["d", 1950]]);
    sortBoostedByYear(boosted, map, "year_desc");
    // 1950 block keeps relevance order (a,b,d), then 1900 (c).
    expect(ids(boosted)).toEqual(["a", "b", "d", "c"]);
  });

  it("produces a total order → page slices partition with no overlap or gap", () => {
    const boosted = Array.from({ length: 7 }, (_, i) => cand(`r${i}`));
    const map = yearMap([
      ["r0", 1990], ["r1", null], ["r2", 1990], ["r3", 1885],
      ["r4", 2010], ["r5", null], ["r6", 1990],
    ]);
    sortBoostedByYear(boosted, map, "year_desc");
    const all = ids(boosted);
    const page1 = all.slice(0, 3);
    const page2 = all.slice(3, 6);
    const page3 = all.slice(6, 9);
    // Union == full set, no duplicates across pages.
    const union = [...page1, ...page2, ...page3];
    expect(union).toEqual(all);
    expect(new Set(union).size).toBe(7);
  });
});

// --- cursor-hash hardening (cross-sort replay → mismatch → 400) -----------

describe("computeQueryHash sort/filter hardening", () => {
  const base = { q: "gold", mode: "hybrid" as const };

  it("the funnel qualifiers change the hash; absent ones leave it byte-identical (funnel Phase 2)", () => {
    const plain = computeQueryHash({ ...base, state: ["VIC"], yearTo: 1899 });
    expect(computeQueryHash({ ...base, state: ["VIC"], yearTo: 1899, includeUnplaced: undefined, includeUndated: undefined })).toBe(plain);
    const unplaced = computeQueryHash({ ...base, state: ["VIC"], yearTo: 1899, includeUnplaced: true });
    const undated = computeQueryHash({ ...base, state: ["VIC"], yearTo: 1899, includeUndated: true });
    expect(new Set([plain, unplaced, undated]).size).toBe(3);
  });

  it("a cursor minted under year_desc does not match year_asc or relevance", () => {
    const hDesc = computeQueryHash({ ...base, sort: "year_desc" });
    const hAsc = computeQueryHash({ ...base, sort: "year_asc" });
    const hRel = computeQueryHash({ ...base, sort: "relevance" });
    expect(hDesc).not.toBe(hAsc);
    expect(hDesc).not.toBe(hRel);

    // Simulate the engine's replay check: a cursor carries the minting hash.
    const cursor = encodeCursor({ offset: 20, queryHash: hDesc });
    const decoded = decodeCursor(cursor);
    expect(decoded).not.toBeNull();
    expect(decoded!.queryHash).toBe(hDesc);
    expect(decoded!.queryHash).not.toBe(hAsc); // → engine throws → 400
  });

  it("pageSize and result-shaping filters also invalidate a stale cursor", () => {
    const h20 = computeQueryHash({ ...base, sort: "relevance", pageSize: 20 });
    const h50 = computeQueryHash({ ...base, sort: "relevance", pageSize: 50 });
    expect(h20).not.toBe(h50);

    const noFilter = computeQueryHash({ ...base, sort: "relevance" });
    const withState = computeQueryHash({ ...base, sort: "relevance", state: ["VIC"] });
    const withImage = computeQueryHash({ ...base, sort: "relevance", hasImage: true });
    expect(withState).not.toBe(noFilter);
    expect(withImage).not.toBe(noFilter);
  });

  it("identical params yield an identical hash (stable pagination)", () => {
    const a = computeQueryHash({ ...base, sort: "year_desc", pageSize: 20, state: ["VIC"] });
    const b = computeQueryHash({ ...base, sort: "year_desc", pageSize: 20, state: ["VIC"] });
    expect(a).toBe(b);
  });
});

// --- grouped primary follows the year sort -------------------------------

describe("year sort + groupByEntity → newest/oldest duplicate becomes primary", () => {
  function record(id: string, year: number | null, title: string): ThinRecord {
    return {
      id, source: "trove", external_id: id, url: `https://example.org/${id}`,
      license: "See source", attribution: "Trove", vector_id: null,
      tiny_metadata: JSON.stringify({ title, thumb_url: null }),
      rich_metadata: null, year, lat: null, lon: null,
      unified_format: "text", access_status: null, institution: null,
      unified_subtype: "newspaper_article", viewable_online: null, state: null,
      has_image: null, decade: null, licence_category: null,
      normalisation_flags: null, content_hash: null, last_verified_at: null,
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    };
  }

  it("year_desc makes the latest-year member of a duplicate group its primary", () => {
    // Two near-duplicates (same title, years 3 apart → within YEAR_TOLERANCE=5 → grouped).
    // Relevance order has the OLDER one first; after year_desc the NEWER one leads.
    const boosted = [cand("old"), cand("new"), cand("solo")];
    const map = yearMap([["old", 1900], ["new", 1903], ["solo", 1880]]);
    sortBoostedByYear(boosted, map, "year_desc");

    const records: Record<string, ThinRecord> = {
      old: record("old", 1900, "Federation Celebrations"),
      new: record("new", 1903, "Federation Celebrations"),
      solo: record("solo", 1880, "An Unrelated Headline"),
    };
    const ordered = boosted.map((c) => records[c.id]);
    const groups = groupByEntity(ordered);

    const dupGroup = groups.find((g) => g.variants.length > 0);
    expect(dupGroup).toBeDefined();
    expect(dupGroup!.primary.id).toBe("new"); // newest duplicate is primary
    expect(dupGroup!.primary.year).toBe(1903);
  });
});
