/**
 * Entity hubs P1b (#991): the pure place-backbone loader. Plan: `docs/plans/entity-hubs-2026-11-13/01b-backbone.md`
 * § Tests 2, 5, 6, 7.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BACKBONE_FILES, backboneGeneration, centroid, children, containers, loadPlaceBackbone, overlap, postcodeToSals,
  radiusKm, resolveAlias,
} from "./place-backbone.js";

const unit = (id: string, name: string, state: string | null, area: number, c: [number, number] | null = [-37.5, 143.8]) =>
  ({ id, kind: id.split("-")[0], code: id.split("-")[2], name, state, area_km2: area, bbox: c && [c[0] - 0.1, c[1] - 0.1, c[0] + 0.1, c[1] + 0.1], centroid: c, r_km: c && 15.7 });

const FILES: Record<string, unknown[]> = {
  "backbone-2026.jsonl": [
    { edition: "fixture", built: "2026-11-14", sha256: {} },
    unit("ste-2026-2", "Victoria", "VIC", 227000),
    unit("ucl-2021-203001", "Ballarat", "VIC", 220),
    unit("ucl-2021-203002", "Bendigo", "VIC", 230, [-36.75, 144.28]),
    unit("sal-2026-20112", "Ballarat Central", "VIC", 5),
    unit("sal-2026-22300", "Sandhurst (Vic.)", "VIC", 3, [-38.08, 145.2]),
    unit("sal-2026-20113", "Ballarat East", "VIC", 10),
    unit("poa-2026-3350", "3350", null, 15),
    unit("sal-2026-99994", "Migratory - Offshore - Shipping (Vic.)", "VIC", 0, null),
  ],
  "containment-2026.jsonl": [
    { child: "sal-2026-20112", parent: "ste-2026-2", share: 1 },
    { child: "sal-2026-20112", parent: "ucl-2021-203001", share: 1 },
    { child: "sal-2026-20113", parent: "ste-2026-2", share: 1 },
    { child: "sal-2026-20113", parent: "ucl-2021-203001", share: 0.6 },
    { child: "ucl-2021-203001", parent: "ste-2026-2", share: 1 },
  ],
  "poa-2026.jsonl": [
    { poa: "poa-2026-3350", sal: "sal-2026-20112", share: 0.4 },
    { poa: "poa-2026-3350", sal: "sal-2026-20113", share: 0.6 },
  ],
  "remap-sal-2021-2026.jsonl": [{ from: "sal-2021-20111", to: "sal-2026-20112", ratio: 1 }],
  "aliases.jsonl": [
    { alias: "Ballaarat", id: "ucl-2021-203001", from: null, to: null, src: "wikidata:Q17856" },
    { alias: "Sandhurst", id: "ucl-2021-203002", from: null, to: null, src: "wikidata:Q497793" },
  ],
  "aliases-curated.jsonl": [
    { alias: "Sandhurst", id: "ucl-2021-203002", from: null, to: 1891, src: "curated" },
  ],
};

function fixtureDir(override: Record<string, string | null> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "backbone-"));
  for (const [f, rows] of Object.entries(FILES)) {
    const text = f in override ? override[f] : rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    if (text !== null) writeFileSync(join(dir, f), text);
  }
  return dir;
}

describe("loadPlaceBackbone", () => {
  const bb = loadPlaceBackbone(fixtureDir());

  it("loads every file with a generation and no skips", () => {
    expect(bb.skipped).toBe(0);
    expect(bb.units.size).toBe(8);
    expect(bb.generation).toMatch(/^[0-9a-f]{16}$/);
    expect(BACKBONE_FILES).toHaveLength(6);
  });

  it("answers containers, children, centroid and radius", () => {
    expect(containers("sal-2026-20113", bb)).toEqual([{ id: "ste-2026-2", share: 1 }, { id: "ucl-2021-203001", share: 0.6 }]);
    expect(children("ucl-2021-203001", bb).map((c) => c.id)).toEqual(["sal-2026-20112", "sal-2026-20113"]);
    expect(centroid("ucl-2021-203002", bb)).toEqual([-36.75, 144.28]);
    expect(radiusKm("sal-2026-20112", bb)).toBe(15.7);
    expect(centroid("sal-2026-99994", bb)).toBeNull();
    expect(containers("nope", bb)).toEqual([]);
  });

  // Test 2.
  it("overlap 2·O/(Q+D): 1 against itself, 0 for disjoint, tiny for a town against its state", () => {
    expect(overlap("sal-2026-20112", "sal-2026-20112", bb)).toBe(1);
    expect(overlap("sal-2026-20112", "sal-2026-20113", bb)).toBe(0);
    const town = overlap("ucl-2021-203001", "ste-2026-2", bb);
    expect(town).toBeCloseTo((2 * 220) / (220 + 227000), 9);
    expect(town).toBeLessThan(0.002);
    expect(overlap("ste-2026-2", "ucl-2021-203001", bb)).toBe(town);
    expect(overlap("sal-2026-20113", "ucl-2021-203001", bb)).toBeCloseTo((2 * 6) / 230, 9);
  });

  // Test 5.
  it("resolves historical names by period; a curated row overrides a generated one", () => {
    expect(resolveAlias("Ballaarat", {}, bb).map((m) => m.id)).toEqual(["ucl-2021-203001"]);
    expect(resolveAlias("sandhurst", { year: 1880 }, bb).map((m) => m.id)).toEqual(["ucl-2021-203002"]);
    // The generated Sandhurst → Bendigo row has no period; the curated `to: 1891` replaces it, so a modern date (or
    // no date) falls through to today's Melbourne locality.
    expect(resolveAlias("Sandhurst", { year: 2020 }, bb).map((m) => m.id)).toEqual(["sal-2026-22300"]);
    expect(resolveAlias("Sandhurst", {}, bb).map((m) => m.id)).toEqual(["sal-2026-22300"]);
    expect(resolveAlias("Atlantis", {}, bb)).toEqual([]);
  });

  // Test 6.
  it("postcode → SALs with shares summing to 1; a PO-Box-only code → none", () => {
    const sals = postcodeToSals("3350", bb);
    expect(sals.map((s) => s.id)).toEqual(["sal-2026-20113", "sal-2026-20112"]);
    expect(sals.reduce((a, s) => a + s.share, 0)).toBeCloseTo(1, 9);
    expect(postcodeToSals("poa-2026-3350", bb)).toEqual(sals);
    expect(postcodeToSals("3001", bb)).toEqual([]);
  });
});

// Test 7.
describe("loader failure modes", () => {
  it("a missing file → generation 'off', skipped > 0, no throw", () => {
    const bb = loadPlaceBackbone(fixtureDir({ "containment-2026.jsonl": null }));
    expect(bb.generation).toBe("off");
    expect(bb.skipped).toBeGreaterThan(0);
  });

  it("a malformed line → generation 'off', skipped > 0, the rest still loads", () => {
    const bb = loadPlaceBackbone(fixtureDir({ "aliases.jsonl": '{"alias":"X"}\nnot json\n' }));
    expect(bb.generation).toBe("off");
    expect(bb.skipped).toBe(2);
    expect(bb.units.size).toBe(8);
  });

  it("a bad id in the backbone is skipped", () => {
    const bad = [FILES["backbone-2026.jsonl"][0], { ...unit("ste-2026-2", "Victoria", "VIC", 1), id: "STE2" }];
    const bb = loadPlaceBackbone(fixtureDir({ "backbone-2026.jsonl": bad.map((r) => JSON.stringify(r)).join("\n") }));
    expect(bb.skipped).toBe(1);
    expect(bb.generation).toBe("off");
  });

  it("the committed backbone loads with a real generation", () => {
    expect(backboneGeneration()).toMatch(/^[0-9a-f]{16}$/);
  });

  it("imports no db, qdrant or sources module (the export allowlist rule)", () => {
    const src = readFileSync(join(import.meta.dirname, "place-backbone.ts"), "utf8");
    const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const i of imports) expect(i).not.toMatch(/(^|\/)(db|qdrant)(\.js)?$|\/sources\//);
  });
});
