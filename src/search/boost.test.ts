/** #610 — a one-sided year bound boosts every record inside it, not only those near the bound. */
import { describe, it, expect } from "vitest";
import { applyBoosts } from "./boost.js";
import type { ThinRecord } from "../types.js";

function rec(id: string, year: number | null): ThinRecord {
  return { id, year, tiny_metadata: JSON.stringify({ title: `record ${id}` }), lat: null, lon: null } as unknown as ThinRecord;
}

function yearBoost(year: number | null, filters: { yearFrom?: number; yearTo?: number }): number {
  const records = new Map([["a", rec("a", year)]]);
  const [r] = applyBoosts([{ id: "a", score: 1, retrievers: ["vector"], ranks: {} }], records, "zzz", filters);
  return r.boosts.find((b) => b.signal === "year_proximity")?.factor ?? 1;
}

describe("year proximity with a one-sided bound (#610)", () => {
  it("'before 1900' (yearTo 1899) boosts 1850 as fully as 1899", () => {
    expect(yearBoost(1850, { yearTo: 1899 })).toBeCloseTo(yearBoost(1899, { yearTo: 1899 }), 6);
    expect(yearBoost(1850, { yearTo: 1899 })).toBeGreaterThan(1.2);
  });

  it("decays outside the bound — 1950 gets no boost under yearTo 1899", () => {
    expect(yearBoost(1950, { yearTo: 1899 })).toBe(1);
  });

  it("'after 1950' (yearFrom 1951) boosts 2000 fully and not 1900", () => {
    expect(yearBoost(2000, { yearFrom: 1951 })).toBeGreaterThan(1.2);
    expect(yearBoost(1900, { yearFrom: 1951 })).toBe(1);
  });

  it("a closed range boosts all of itself equally ('colonial' 1788–1901: 1899 as much as 1845), decaying outside", () => {
    expect(yearBoost(1899, { yearFrom: 1788, yearTo: 1901 })).toBeCloseTo(yearBoost(1845, { yearFrom: 1788, yearTo: 1901 }), 6);
    expect(yearBoost(1910, { yearFrom: 1788, yearTo: 1901 })).toBeLessThan(yearBoost(1899, { yearFrom: 1788, yearTo: 1901 }));
  });

  it("a single year is unchanged — exact year full, decays with distance", () => {
    expect(yearBoost(1900, { yearFrom: 1900, yearTo: 1900 })).toBeCloseTo(1.3, 6);
    expect(yearBoost(1905, { yearFrom: 1900, yearTo: 1900 })).toBeLessThan(1.3);
  });
});
