/**
 * #258 — explicit hard filters vs parser-inferred boost signals.
 *
 * Before the fix one `filters` object carried both the explicit API params AND the parser's
 * inferences, so (a) parser-inferred years were a HARD SQL filter in the FTS leg while (b) the
 * only hard-filter site for format/years on the fused pool was gated `mode === "vector"` — in
 * hybrid mode (the portal's only mode) an explicit Year range or Format degraded to a boost.
 *
 * Two layers, per testing-conventions.md ("test the real predicate"):
 *   1. splitFilters — pure: explicit params land in `hard` (and `boost`); inferences land in
 *      `boost` ONLY; explicit beats inferred; invalid format intent is dropped.
 *   2. passesPostFilter — the REAL post-filter predicate over a realistic ThinRecord shape.
 *      It has NO `mode` input by construction, so "all modes" is structural, not a branch.
 */
import { describe, it, expect } from "vitest";
import { splitFilters, passesPostFilter, firstFailingFilter, qualifierError, normaliseStates, parsePublicationIds, type PostFilterRecord } from "./filter-split.js";
import { parseQuery } from "./query-parse.js";
import type { SearchFilters } from "./types.js";

// --- fixtures -------------------------------------------------------------

function rec(over: Partial<PostFilterRecord> = {}): PostFilterRecord {
  return {
    id: "slv-1",
    year: 1885,
    lat: -37.8136,
    lon: 144.9631,
    unified_format: "image",
    unified_subtype: "photograph",
    viewable_online: 1,
    state: "VIC",
    has_image: 1,
    licence_category: "cc-by",
    institution: "State Library Victoria",
    ...over,
  };
}

// --- splitFilters ----------------------------------------------------------

describe("splitFilters — explicit params are hard, inferences boost only (#258)", () => {
  it("explicit format + years are carried in BOTH hard and boost", () => {
    const { hard, boost } = splitFilters({ format: "image", yearFrom: 1850, yearTo: 1860 }, {});
    expect(hard).toMatchObject({ format: "image", yearFrom: 1850, yearTo: 1860 });
    expect(boost).toMatchObject({ format: "image", yearFrom: 1850, yearTo: 1860 });
  });

  it("an inferred decade never reaches the hard filters — boost only", () => {
    // "melbourne 1880s" → parser yearFrom 1880 / yearTo 1889, no explicit params.
    const { hard, boost } = splitFilters({}, { yearFrom: 1880, yearTo: 1889 });
    expect(hard.yearFrom).toBeUndefined();
    expect(hard.yearTo).toBeUndefined();
    expect(boost.yearFrom).toBe(1880);
    expect(boost.yearTo).toBe(1889);
  });

  it("a parsed open-ended bound ('before 1900') stays boost-only (#610)", () => {
    const parsed = parseQuery("photographs before 1900");
    const { hard, boost } = splitFilters({}, { yearFrom: parsed.yearFrom, yearTo: parsed.yearTo });
    expect(hard.yearFrom).toBeUndefined();
    expect(hard.yearTo).toBeUndefined();
    expect([boost.yearFrom, boost.yearTo]).toEqual([undefined, 1899]);
  });

  it("an explicit year bound overrides the inferred range ENTIRELY (no inverted range)", () => {
    // Explicit yearFrom=1900 with an inferred 1880–1889: the old per-field `??` produced
    // {1900, 1889}. Explicit wins as a unit.
    const { hard, boost } = splitFilters({ yearFrom: 1900 }, { yearFrom: 1880, yearTo: 1889 });
    expect(hard).toMatchObject({ yearFrom: 1900 });
    expect(hard.yearTo).toBeUndefined();
    expect(boost.yearFrom).toBe(1900);
    expect(boost.yearTo).toBeUndefined();
  });

  it("a parser format intent becomes a boost signal only, never a hard filter", () => {
    const { hard, boost } = splitFilters({}, { formatIntent: "image" });
    expect(hard.format).toBeUndefined();
    expect(boost.format).toBe("image");
  });

  it("drops a format intent that is not a unified_format value", () => {
    const { hard, boost } = splitFilters({}, { formatIntent: "photograph" });
    expect(hard.format).toBeUndefined();
    expect(boost.format).toBeUndefined();
  });

  it("explicit format beats an inferred intent", () => {
    const { boost } = splitFilters({ format: "text" }, { formatIntent: "image" });
    expect(boost.format).toBe("text");
  });

  it("carries sources, geo and the Phase C filters through to hard unchanged", () => {
    const explicit: SearchFilters = {
      sources: ["trove", "vhd"],
      lat: -37.8, lon: 144.9, radiusKm: 10,
      subtype: ["photograph"], viewableOnline: true, state: ["VIC"], hasImage: false,
      licenceCategory: ["cc-by"], institution: ["State Library Victoria"],
    };
    const { hard } = splitFilters(explicit, { yearFrom: 1880, yearTo: 1889, formatIntent: "image" });
    expect(hard).toMatchObject(explicit);
  });
});

// --- passesPostFilter -----------------------------------------------------

describe("passesPostFilter — explicit format/years enforced with no mode gate (#258)", () => {
  it("has no mode input — the predicate applies identically in hybrid, vector and keyword", () => {
    // Structural falsifier for the deleted `if (mode === "vector")` gate: the signature is
    // (record, hard). If a mode parameter ever returns, this length assertion trips.
    expect(passesPostFilter.length).toBe(2);
  });

  it("explicit format excludes a record of another format and one with no format", () => {
    const hard: SearchFilters = { format: "image" };
    expect(passesPostFilter(rec({ unified_format: "image" }), hard)).toBe(true);
    expect(passesPostFilter(rec({ unified_format: "text" }), hard)).toBe(false);
    expect(passesPostFilter(rec({ unified_format: null }), hard)).toBe(false);
  });

  it("explicit years exclude out-of-range and undated records", () => {
    const hard: SearchFilters = { yearFrom: 1850, yearTo: 1860 };
    expect(passesPostFilter(rec({ year: 1855 }), hard)).toBe(true);
    expect(passesPostFilter(rec({ year: 1850 }), hard)).toBe(true);
    expect(passesPostFilter(rec({ year: 1860 }), hard)).toBe(true);
    expect(passesPostFilter(rec({ year: 1849 }), hard)).toBe(false);
    expect(passesPostFilter(rec({ year: 1925 }), hard)).toBe(false);
    expect(passesPostFilter(rec({ year: null }), hard)).toBe(false);
  });

  it("an inferred decade does NOT gate the pool — undated / out-of-decade candidates survive", () => {
    // The end-to-end shape for "melbourne 1880s": the split leaves hard empty of years, so the
    // vector AND fts candidates that are undated or outside the decade stay in the pool (they
    // are merely ranked lower by the year-proximity boost).
    const { hard } = splitFilters({}, { yearFrom: 1880, yearTo: 1889 });
    expect(passesPostFilter(rec({ year: null }), hard)).toBe(true);
    expect(passesPostFilter(rec({ year: 1925 }), hard)).toBe(true);
  });

  it("explicit years + inferred decade: only the explicit range gates", () => {
    const { hard } = splitFilters({ yearFrom: 1900, yearTo: 1910 }, { yearFrom: 1880, yearTo: 1889 });
    expect(passesPostFilter(rec({ year: 1885 }), hard)).toBe(false);
    expect(passesPostFilter(rec({ year: 1905 }), hard)).toBe(true);
  });

  it("geo point+radius maps to a bounding box and excludes records without coords", () => {
    const hard: SearchFilters = { lat: -37.8136, lon: 144.9631, radiusKm: 5 };
    expect(passesPostFilter(rec(), hard)).toBe(true);
    expect(passesPostFilter(rec({ lat: -33.8688, lon: 151.2093 }), hard)).toBe(false); // Sydney
    expect(passesPostFilter(rec({ lat: null, lon: null }), hard)).toBe(false);
  });

  it("Phase C filters keep parity with the previous inline predicate", () => {
    expect(passesPostFilter(rec(), { subtype: ["photograph"] })).toBe(true);
    expect(passesPostFilter(rec({ unified_subtype: "map" }), { subtype: ["photograph"] })).toBe(false);
    expect(passesPostFilter(rec({ unified_subtype: null }), { subtype: ["photograph"] })).toBe(false);

    expect(passesPostFilter(rec({ viewable_online: 0 }), { viewableOnline: true })).toBe(false);
    expect(passesPostFilter(rec({ viewable_online: 0 }), { viewableOnline: false })).toBe(true);

    expect(passesPostFilter(rec({ state: "NSW" }), { state: ["VIC"] })).toBe(false);
    expect(passesPostFilter(rec({ state: null }), { state: ["VIC"] })).toBe(false);

    expect(passesPostFilter(rec({ has_image: 0 }), { hasImage: true })).toBe(false);
    expect(passesPostFilter(rec({ has_image: 0 }), { hasImage: false })).toBe(true);

    expect(passesPostFilter(rec({ licence_category: "unknown" }), { licenceCategory: ["cc-by"] })).toBe(false);
    expect(passesPostFilter(rec({ licence_category: null }), { licenceCategory: ["cc-by"] })).toBe(false);

    // institution is an EXACT key (comma-safe, #64 Phase 3)
    expect(passesPostFilter(rec({ institution: "Department of Education, NSW" }), { institution: ["Department of Education, NSW"] })).toBe(true);
    expect(passesPostFilter(rec({ institution: "Department of Education" }), { institution: ["Department of Education, NSW"] })).toBe(false);
    expect(passesPostFilter(rec({ institution: null }), { institution: ["x"] })).toBe(false);
  });

  it("publication (#398 P2): an exact Trove title id; a NULL column fails, so only article rows pass", () => {
    expect(passesPostFilter(rec({ trove_publication_id: "13" }), { publication: ["13", "35"] })).toBe(true);
    expect(firstFailingFilter(rec({ trove_publication_id: "130" }), { publication: ["13"] })).toBe("publication");
    expect(firstFailingFilter(rec({ trove_publication_id: null }), { publication: ["13"] })).toBe("publication");
    expect(firstFailingFilter(rec(), { publication: ["13"] })).toBe("publication"); // column absent (non-Trove row)
    expect(passesPostFilter(rec({ trove_publication_id: null }), {})).toBe(true);
  });

  it("illustrated (#1499): true keeps only illustrated=1 rows (NULL and 0 fail); false/absent filters nothing", () => {
    expect(passesPostFilter(rec({ illustrated: 1 }), { illustrated: true })).toBe(true);
    expect(firstFailingFilter(rec({ illustrated: 0 }), { illustrated: true })).toBe("illustrated");
    expect(firstFailingFilter(rec({ illustrated: null }), { illustrated: true })).toBe("illustrated");
    expect(firstFailingFilter(rec(), { illustrated: true })).toBe("illustrated"); // column absent (non-Trove row)
    expect(passesPostFilter(rec({ illustrated: 0 }), { illustrated: false })).toBe(true);
  });

  it("no hard filters → every record passes", () => {
    expect(passesPostFilter(rec({ year: null, unified_format: null, lat: null, lon: null }), {})).toBe(true);
  });
});

// --- funnel Phase 2: includeUnplaced / includeUndated (D3, D6) --------------

describe("includeUnplaced qualifies state; includeUndated qualifies the years (funnel Phase 2)", () => {
  // passesPlace(r) = state unset OR r.state ∈ state OR (includeUnplaced AND r.state IS NULL)
  const PLACE: Array<[string, SearchFilters, string | null, boolean]> = [
    ["no state", {}, "VIC", true], ["no state", {}, "NSW", true], ["no state", {}, null, true],
    ["no state + unplaced", { includeUnplaced: true }, null, true],
    ["state=VIC", { state: ["VIC"] }, "VIC", true], ["state=VIC", { state: ["VIC"] }, "NSW", false],
    ["state=VIC", { state: ["VIC"] }, null, false],
    ["state=VIC + unplaced", { state: ["VIC"], includeUnplaced: true }, "VIC", true],
    ["state=VIC + unplaced", { state: ["VIC"], includeUnplaced: true }, "NSW", false],
    ["state=VIC + unplaced", { state: ["VIC"], includeUnplaced: true }, null, true],
  ];
  it.each(PLACE)("%s × record state %s", (_l, f, state, want) => {
    expect(passesPostFilter(rec({ state }), f)).toBe(want);
  });

  // passesYears(r) = no bound OR r.year in range OR (includeUndated AND r.year IS NULL)
  const YEARS: Array<[string, SearchFilters, number | null, boolean]> = [
    ["no bound", {}, 1885, true], ["no bound", {}, null, true],
    ["≤1899", { yearTo: 1899 }, 1885, true], ["≤1899", { yearTo: 1899 }, 1950, false], ["≤1899", { yearTo: 1899 }, null, false],
    ["≤1899 + undated", { yearTo: 1899, includeUndated: true }, 1885, true],
    ["≤1899 + undated", { yearTo: 1899, includeUndated: true }, 1950, false],
    ["≤1899 + undated", { yearTo: 1899, includeUndated: true }, null, true],
    ["1850–1899 + undated", { yearFrom: 1850, yearTo: 1899, includeUndated: true }, 1849, false],
    ["1850–1899 + undated", { yearFrom: 1850, yearTo: 1899, includeUndated: true }, null, true],
    ["≥1850 + undated", { yearFrom: 1850, includeUndated: true }, null, true],
  ];
  it.each(YEARS)("%s × record year %s", (_l, f, year, want) => {
    expect(passesPostFilter(rec({ year }), f)).toBe(want);
  });

  it("the qualifiers are independent: unplaced never admits an undated row, and vice versa", () => {
    const f: SearchFilters = { state: ["VIC"], yearTo: 1899, includeUnplaced: true };
    expect(passesPostFilter(rec({ state: null, year: 1880 }), f)).toBe(true);
    expect(passesPostFilter(rec({ state: null, year: null }), f)).toBe(false);
    expect(passesPostFilter(rec({ state: null, year: null }), { ...f, includeUndated: true })).toBe(true);
  });

  it("a qualifier without the filter it qualifies is a 400 (the caller learns it had no effect)", () => {
    expect(qualifierError({ includeUnplaced: true })).toMatch(/includeUnplaced.*state/);
    expect(qualifierError({ includeUndated: true })).toMatch(/includeUndated.*yearFrom/);
    expect(qualifierError({ includeUnplaced: true, state: ["VIC"] })).toBeNull();
    expect(qualifierError({ includeUndated: true, yearTo: 1899 })).toBeNull();
    expect(qualifierError({})).toBeNull();
  });
});

describe("normaliseStates — GET CSV and POST array agree (#612)", () => {
  it("upper-cases and trims both shapes, so POST [\"vic\"] filters like GET state=vic", () => {
    expect(normaliseStates("vic, nsw")).toEqual(["VIC", "NSW"]);
    expect(normaliseStates(["vic", " Nsw "])).toEqual(["VIC", "NSW"]);
    expect(passesPostFilter(rec({ state: "VIC" }), { state: normaliseStates(["vic"]) })).toBe(true);
  });
  it("absent or empty input is no filter", () => {
    expect(normaliseStates(undefined)).toBeUndefined();
    expect(normaliseStates("")).toBeUndefined();
    expect(normaliseStates([])).toBeUndefined();
    expect(normaliseStates("not-an-array" as unknown as string[])).toEqual(["NOT-AN-ARRAY"]);
    expect(normaliseStates(42 as unknown as string[])).toBeUndefined();
  });
});

describe("parsePublicationIds — the API trust boundary (#398 P2)", () => {
  it("GET CSV and POST array agree: trimmed, de-duplicated digit ids", () => {
    expect(parsePublicationIds("13, 35,13")).toEqual({ ids: ["13", "35"] });
    expect(parsePublicationIds(["13", "35"])).toEqual({ ids: ["13", "35"] });
  });
  it("absent or empty is no filter", () => {
    expect(parsePublicationIds(undefined)).toEqual({ ids: undefined });
    expect(parsePublicationIds("")).toEqual({ ids: undefined });
    expect(parsePublicationIds(" , ")).toEqual({ ids: undefined });
  });
  it("a non-digit id, a non-string, or more than 20 ids is a 400", () => {
    expect(parsePublicationIds("13,argus")).toHaveProperty("error");
    expect(parsePublicationIds("13;DROP")).toHaveProperty("error");
    expect(parsePublicationIds([13])).toHaveProperty("error");
    expect(parsePublicationIds(42)).toHaveProperty("error");
    expect(parsePublicationIds(Array.from({ length: 21 }, (_, i) => String(i + 1)).join(","))).toHaveProperty("error");
    expect(parsePublicationIds(Array.from({ length: 20 }, (_, i) => String(i + 1)))).toEqual({ ids: expect.any(Array) });
  });
});

// --- entity-hubs P2b: the picked-place params (#991, Scope 2) ----------------

describe("includeUnplaced with a picked place (entity-hubs P2b; the place params' own checks: place-tier.test.ts)", () => {
  it("includeUnplaced keeps its own rule with place set: it still needs state", () => {
    expect(qualifierError({ includeUnplaced: true, place: { ids: new Set(["x"]), includeUnlinked: true, passes: () => true } }))
      .toMatch(/includeUnplaced.*state/);
  });
});

describe("passesPostFilter — the place filter (entity-hubs P2b)", () => {
  const place = (ids: string[], includeUnlinked = false): NonNullable<SearchFilters["place"]> => {
    const links: Record<string, string[]> = { "in-ring": ["sal-1"], "out-ring": ["sal-9"], unlinked: [] };
    return { ids: new Set(ids), includeUnlinked, passes: (id) => (links[id]!.length ? links[id]!.some((p) => ids.includes(p)) : includeUnlinked) };
  };
  it.each([
    ["in-ring", false, true], ["out-ring", false, false], ["unlinked", false, false],
    ["in-ring", true, true], ["out-ring", true, false], ["unlinked", true, true],
  ] as const)("%s × includeUnlinked=%s → %s", (id, unlinked, want) => {
    const f: SearchFilters = { place: place(["sal-1"], unlinked) };
    expect(passesPostFilter(rec({ id }), f)).toBe(want);
    expect(firstFailingFilter(rec({ id }), f)).toBe(want ? null : "place");
  });
});
