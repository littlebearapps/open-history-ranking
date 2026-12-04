/**
 * Entity hubs P2b (#991): picked-place rings, tiers, the score contract and the post-rerank tier sort, on a small
 * fixture backbone. Plan: `docs/plans/entity-hubs-2026-11-13/02b-place-ranking.md` § Tests 1, 2, 3 and the pure
 * half of 4 (the score-contract rows on `placeScoreBasis()` + `sortByPlaceTier()`; the `executeSearch()` half is P2b
 * slice B's).
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadPlaceBackbone } from "./place-backbone.js";
import * as K from "./ranking-constants.js";
import {
  PLACE_RULE_VERSION, PROVISIONAL_PLACE_PARAMS as P, parsePlaceRequest, placeRankingGeneration, placeScoreBasis, placeTier, ringIds,
  sortByPlaceTier, type ScoreBasisInput, type TierInfo,
} from "./place-tier.js";

const unit = (id: string, name: string, area: number, c: [number, number] | null, r: number | null, state: string | null = "VIC") =>
  ({ id, kind: id.split("-")[0], code: id.split("-")[2], name, state, area_km2: area, bbox: c && [c[0] - 0.1, c[1] - 0.1, c[0] + 0.1, c[1] + 0.1], centroid: c, r_km: r });
const edges = (child: string, ...parents: Array<[string, number]>) => parents.map(([parent, share]) => ({ child, parent, share }));

const VIC = "ste-2026-2";
const SA4_BAL = "sa4-2026-201";
const SA4_BEN = "sa4-2026-202";
const BALLARAT = "ucl-2021-203001"; // centroid and r_P from the committed backbone
const BALLARAT_LGA = "lga-2026-20570";
const WENDOUREE = "sal-2026-22749";
const CENTRAL = "sal-2026-20112";
const STRADDLE_IN = "sal-2026-20285"; // 25 % inside Ballarat, its only UCL → dominant parent Ballarat
const STRADDLE_OUT = "sal-2026-20357"; // 30 % Ballarat, 70 % Creswick UCL → dominant parent Creswick
const CRESWICK = "sal-2026-20673"; // ≈ 16 km from Ballarat's centroid, same SA4, no UCL link
const CRESWICK_UCL = "ucl-2021-215028";
const BEAUFORT = "sal-2026-20180"; // ≈ 41 km west: same SA4, outside the area ring
const BENDIGO = "ucl-2021-203002"; // another SA4
const QUEENSCLIFF = "ucl-2021-299001"; // a town that fills most of its LGA
const QUEENSCLIFFE_LGA = "lga-2026-25900";

const FILES: Record<string, unknown[]> = {
  "backbone-2026.jsonl": [
    { edition: "fixture" },
    unit(VIC, "Victoria", 227000, [-36.85, 144.28], 480),
    unit(SA4_BAL, "Ballarat", 10000, [-37.4, 143.7], 70),
    unit(SA4_BEN, "Bendigo", 9000, [-36.6, 144.2], 70),
    unit(BALLARAT, "Ballarat", 220, [-37.5665, 143.84172], 12.6),
    unit(BALLARAT_LGA, "Ballarat", 739, [-37.49284, 143.78148], 27),
    unit(WENDOUREE, "Wendouree", 9.5, [-37.53077, 143.82839], 2.7),
    unit(CENTRAL, "Ballarat Central", 5, [-37.56, 143.85], 1.5),
    unit(STRADDLE_IN, "Mount Clear", 12, [-37.61, 143.87], 3),
    unit(STRADDLE_OUT, "Invermay", 20, [-37.5, 143.88], 3.5),
    unit(CRESWICK, "Creswick", 40, [-37.42413, 143.89091], 6.8),
    unit(CRESWICK_UCL, "Creswick", 4, [-37.41628, 143.8946], 4),
    unit(BEAUFORT, "Beaufort", 30, [-37.43, 143.38], 3),
    unit(BENDIGO, "Bendigo", 230, [-36.75, 144.28], 14),
    unit(QUEENSCLIFF, "Queenscliff", 8, [-38.27, 144.66], 2.5),
    unit(QUEENSCLIFFE_LGA, "Queenscliffe", 10, [-38.27, 144.65], 3),
    unit("poa-2026-3350", "3350", 15, [-37.56, 143.84], 4, null),
  ],
  "containment-2026.jsonl": [
    ...edges(SA4_BAL, [VIC, 1]), ...edges(SA4_BEN, [VIC, 1]),
    ...edges(BALLARAT, [BALLARAT_LGA, 1], [SA4_BAL, 1], [VIC, 1]),
    ...edges(BALLARAT_LGA, [SA4_BAL, 1], [VIC, 1]),
    ...edges(WENDOUREE, [BALLARAT, 1], [BALLARAT_LGA, 1], [SA4_BAL, 1], [VIC, 1]),
    ...edges(CENTRAL, [BALLARAT, 1], [BALLARAT_LGA, 1], [SA4_BAL, 1], [VIC, 1]),
    ...edges(STRADDLE_IN, [BALLARAT, 0.25], [BALLARAT_LGA, 1], [SA4_BAL, 1], [VIC, 1]),
    ...edges(STRADDLE_OUT, [CRESWICK_UCL, 0.7], [BALLARAT, 0.3], [SA4_BAL, 1], [VIC, 1]),
    ...edges(CRESWICK, [SA4_BAL, 1], [VIC, 1]),
    ...edges(CRESWICK_UCL, [SA4_BAL, 1], [VIC, 1]),
    ...edges(BEAUFORT, [SA4_BAL, 1], [VIC, 1]),
    ...edges(BENDIGO, [SA4_BEN, 1], [VIC, 1]),
    ...edges(QUEENSCLIFF, [QUEENSCLIFFE_LGA, 1], [VIC, 1]),
    ...edges(QUEENSCLIFFE_LGA, [VIC, 1]),
  ],
  "poa-2026.jsonl": [], "remap-sal-2021-2026.jsonl": [], "aliases.jsonl": [], "aliases-curated.jsonl": [],
};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "place-tier-"));
  for (const [f, rows] of Object.entries(FILES)) writeFileSync(join(dir, f), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const bb = loadPlaceBackbone(dir);
  expect(bb.generation).not.toBe("off");
  return bb;
}
const bb = fixture();
const about = (...ids: string[]) => ids.map((place_id) => ({ place_id, role: "about" }));
const tier = (links: Array<{ place_id: string; role: string }>, ring: "in" | "area" | "region" | "state" = "state", place = BALLARAT) =>
  placeTier(links, place, ring, bb, P);

describe("ringIds (test 2)", () => {
  it("nests in ⊂ area ⊂ region ⊂ state for every fixture place", () => {
    for (const id of bb.units.keys()) {
      if (id.startsWith("poa-")) continue;
      const [i, a, r, s] = (["in", "area", "region", "state"] as const).map((ring) => ringIds(id, ring, bb, P));
      expect(i.has(id)).toBe(true);
      for (const [small, big] of [[i, a], [a, r], [r, s]] as const) for (const x of small) expect(big.has(x)).toBe(true);
    }
  });

  it("in = the place and the children whose dominant parent it is", () => {
    expect([...ringIds(BALLARAT, "in", bb, P)].sort()).toEqual([CENTRAL, STRADDLE_IN, WENDOUREE, BALLARAT].sort());
  });

  it("area holds Creswick but not Beaufort; region holds Beaufort but not Bendigo; state holds Bendigo", () => {
    const area = ringIds(BALLARAT, "area", bb, P);
    expect(area.has(CRESWICK)).toBe(true);
    expect(area.has(BEAUFORT)).toBe(false);
    expect(area.has("poa-2026-3350")).toBe(false); // postcodes are an input alias, never a link target
    const region = ringIds(BALLARAT, "region", bb, P);
    expect(region.has(BEAUFORT)).toBe(true);
    expect(region.has(BENDIGO)).toBe(false);
    expect(ringIds(BALLARAT, "state", bb, P).has(BENDIGO)).toBe(true);
  });

  it("the area radius scales with the place and clamps (MIN, MAX)", () => {
    // Ballarat: K·12.6 km past its edge reaches Creswick (≈ 16 km centroid to centroid). A 1 km cap drops it.
    expect(ringIds(BALLARAT, "area", bb, { ...P, areaRingMaxKm: 1 }).has(CRESWICK)).toBe(false);
    // A tiny place still gets the minimum radius.
    expect(ringIds(CENTRAL, "area", bb, P).has(WENDOUREE)).toBe(true);
  });

  it("in also holds containers at or above the overlap HI cut-off (Mostly, ruled (b) 2026-12-04, #991)", () => {
    expect(ringIds(QUEENSCLIFF, "in", bb, P).has(QUEENSCLIFFE_LGA)).toBe(true);
    expect(ringIds(BALLARAT, "in", bb, P).has(BALLARAT_LGA)).toBe(false); // overlap ≈ 0.46 < HI
    expect(ringIds(QUEENSCLIFF, "in", bb, { ...P, overlapHi: 0.99 }).has(QUEENSCLIFFE_LGA)).toBe(false);
  });

  it("an unknown place has empty rings", () => {
    expect(ringIds("sal-2026-99999", "state", bb, P).size).toBe(0);
  });
});

describe("placeTier (tests 2, 3)", () => {
  it("in: the place itself or a unit inside it (Wendouree is in Ballarat)", () => {
    expect(tier(about(BALLARAT)).tier).toBe("in");
    expect(tier(about(WENDOUREE)).tier).toBe("in");
    expect(tier(about(STRADDLE_OUT)).tier).toBe("nearby"); // its dominant UCL is Creswick's
  });

  it("nearby: Creswick, with its edge distance and a decay in (0, 1]", () => {
    const t = tier(about(CRESWICK));
    expect(t.tier).toBe("nearby");
    expect(t.distanceKm).toBeGreaterThan(0);
    expect(t.distanceKm).toBeLessThan(10);
    expect(t.decay).toBeGreaterThan(0);
    expect(t.decay).toBeLessThanOrEqual(1);
  });

  it("wider: inside the chosen ring outside the area; outside the ring → null", () => {
    expect(tier(about(BEAUFORT), "region").tier).toBe("wider");
    expect(tier(about(BENDIGO), "state").tier).toBe("wider");
    expect(tier(about(BENDIGO), "region").tier).toBeNull(); // the filter drops it
  });

  it("containers: an LGA with overlap ≥ HI is mostly; LO ≤ overlap < HI is wider; a state-only link is null", () => {
    const m = tier(about(QUEENSCLIFFE_LGA), "state", QUEENSCLIFF);
    expect(m.tier).toBe("mostly");
    expect(m.overlap).toBeGreaterThanOrEqual(P.overlapHi);
    const w = tier(about(BALLARAT_LGA)); // 2·220/(220+739) ≈ 0.46
    expect(w.tier).toBe("wider");
    expect(w.overlap).toBeCloseTo(440 / 959, 6);
    expect(tier(about(VIC)).tier).toBeNull();
    expect(tier(about(SA4_BAL)).tier).toBeNull(); // 2·220/(220+10000) ≈ 0.043 < LO, though its centroid is in the area
  });

  it("a Mostly record survives ring=in and keeps its mostly tier (ruled (b))", () => {
    expect(tier(about(QUEENSCLIFFE_LGA), "in", QUEENSCLIFF).tier).toBe("mostly");
  });

  it("reads about links only (D27, D28): associated or published_in alone is null; no links is null", () => {
    expect(tier([{ place_id: BALLARAT, role: "associated" }, { place_id: BALLARAT, role: "published_in" }]).tier).toBeNull();
    expect(tier([]).tier).toBeNull();
  });

  it("several about links take the best tier", () => {
    expect(tier(about(VIC, CRESWICK, BALLARAT)).tier).toBe("in");
    expect(tier(about(VIC, BEAUFORT, CRESWICK), "region").tier).toBe("nearby");
  });
});

type Row = { id: string; boostedScore: number };
const voyage = (scores: Record<string, number>): ScoreBasisInput =>
  ({ rerank: true, configured: true, skipReason: "", rerankFellBack: false, rerankScores: new Map(Object.entries(scores)) });

describe("sortByPlaceTier: the worked example (test 1)", () => {
  // "trains Ballarat", Ballarat picked.
  const links: Record<string, string[]> = { balTrain: [BALLARAT], cresTrain: [CRESWICK], balOff: [WENDOUREE] };
  const rows: Row[] = [{ id: "cresTrain", boostedScore: 0.03 }, { id: "balTrain", boostedScore: 0.02 }, { id: "balOff", boostedScore: 0.01 }];
  const tierOf = (r: Row) => tier(about(...links[r.id]!), "area");
  const order = (scores: Record<string, number>) => {
    const basis = placeScoreBasis(rows, voyage(scores), P);
    return sortByPlaceTier(rows, tierOf, basis).map((r) => r.id);
  };

  it("on-topic Ballarat > on-topic Creswick > off-topic Ballarat", () => {
    expect(order({ cresTrain: 0.9, balTrain: 0.8, balOff: 0.1 })).toEqual(["balTrain", "cresTrain", "balOff"]);
  });

  it("swapping the on-topic scores inside the floor keeps the tier order", () => {
    expect(order({ cresTrain: 0.8, balTrain: 0.9, balOff: 0.1 })).toEqual(["balTrain", "cresTrain", "balOff"]);
  });

  it("is stable and pure: the input array is untouched", () => {
    const before = rows.map((r) => r.id);
    order({ cresTrain: 0.9, balTrain: 0.8, balOff: 0.1 });
    expect(rows.map((r) => r.id)).toEqual(before);
  });
});

// The mechanics tests pin the floor at 0.5 so their fixtures don't move with the tuned constant (0.8 since 12-04).
const P05 = { ...P, floorFraction: 0.5, floorFractionQwen: 0.5 };

describe("sortByPlaceTier: keys 2 and 3", () => {
  const T: Record<string, TierInfo> = {
    a: { tier: null }, b: { tier: "wider" }, c: { tier: "nearby", decay: 0.2 }, d: { tier: "nearby", decay: 1 },
    e: { tier: "mostly" }, f: { tier: "in" },
  };
  const rows: Row[] = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id, boostedScore: 1 }));
  const basis = placeScoreBasis(rows, voyage({ a: 1, b: 0.9, c: 0.9, d: 0.6, e: 0.9, f: 0.55 }), P05);

  it("tier order in, mostly, nearby, wider, none; nearby by relevance × decay", () => {
    // c: 0.9 × 0.2 = 0.18 < d: 0.6 × 1 — the closer record leads inside nearby only.
    expect(sortByPlaceTier(rows, (r) => T[r.id]!, basis).map((r) => r.id)).toEqual(["f", "e", "d", "c", "b", "a"]);
  });
});

describe("placeScoreBasis: the score contract (test 4, pure rows)", () => {
  const rows: Row[] = [
    { id: "top", boostedScore: 0.05 }, { id: "mid", boostedScore: 0.04 }, { id: "empty", boostedScore: 0.03 }, { id: "outside", boostedScore: 0.02 },
  ];
  const base: ScoreBasisInput = { rerank: true, configured: true, skipReason: "", rerankFellBack: false, rerankScores: null };
  // "empty" sat in the window with no embedding text, so the reranker never scored it; "outside" was past RERANK_COUNT.
  const scored = new Map([["top", 0.9], ["mid", 0.6]]);
  const onTopic = (b: ReturnType<typeof placeScoreBasis>) => rows.filter((r) => b.onTopic(r)).map((r) => r.id);

  it("Voyage: rerank scores, the top rerank score, the Voyage floor pair; unscored ids are below the floor", () => {
    const b = placeScoreBasis(rows, { ...base, rerankScores: scored }, P05);
    expect(b).toMatchObject({ basis: "voyage", best: 0.9, floorFraction: 0.5, floorMin: P.floorMin });
    expect(onTopic(b)).toEqual(["top", "mid"]);
  });

  it("Qwen fallback: the Qwen floor pair", () => {
    const b = placeScoreBasis(rows, { ...base, rerankScores: scored, rerankFellBack: true }, { ...P, floorFractionQwen: 0.7, floorMinQwen: 0.2 });
    expect(b).toMatchObject({ basis: "qwen", best: 0.9, floorFraction: 0.7, floorMin: 0.2 });
    expect(onTopic(b)).toEqual(["top"]); // 0.6 < 0.7 × 0.9
  });

  it.each([
    ["both providers down", { rerankScores: null }, "fusion:unavailable"],
    ["lexical_exact skip", { skipReason: "lexical_exact" }, "fusion:lexical_exact"],
    ["rerank=false", { rerank: false }, "fusion:rerank_off"],
    ["rerank not configured", { configured: false }, "fusion:not_configured"],
  ] as const)("%s → fused scores, the fusion floor, no window reasons", (_, over, name) => {
    const b = placeScoreBasis(rows, { ...base, ...over }, { ...P, fusionFloorFraction: 0.5 });
    expect(b).toMatchObject({ basis: name, best: 0.05, floorFraction: 0.5, floorMin: 0 });
    // Every candidate has a fused score: "empty" and "outside" are judged on it (0.03 ≥ 0.025; 0.02 < 0.025).
    expect(onTopic(b)).toEqual(["top", "mid", "empty"]);
  });

  it("best ≤ 0 on any basis: nothing is on-topic, so tier then relevance", () => {
    const zero = [{ id: "x", boostedScore: 0 }, { id: "y", boostedScore: 0 }];
    expect(onTopic(placeScoreBasis(zero, { ...base, rerank: false }, P))).toEqual([]);
    const neg = placeScoreBasis(rows, { ...base, rerankScores: new Map([["top", -1], ["mid", -2]]) }, P);
    expect(rows.filter((r) => neg.onTopic(r))).toEqual([]);
    const T: Record<string, TierInfo> = { top: { tier: null }, mid: { tier: "in" }, empty: { tier: "wider" }, outside: { tier: "in" } };
    expect(sortByPlaceTier(rows, (r) => T[r.id]!, neg).map((r) => r.id)).toEqual(["mid", "outside", "empty", "top"]);
  });
});

describe("parsePlaceRequest — the API trust boundary (Scope 2)", () => {
  const parse = (q: Record<string, unknown>) => parsePlaceRequest((k) => q[k]);

  it("no place param is today's request, untouched", () => {
    expect(parse({})).toEqual({ values: {} });
  });

  it("place defaults ring=in and placeRole=about; GET strings and POST values agree", () => {
    expect(parse({ place: "ucl-2021-203001" })).toEqual({ values: { place: "ucl-2021-203001", ring: "in", placeRole: "about" } });
    expect(parse({ place: "ucl-2021-203001", ring: "region", placeRole: "published" }))
      .toEqual({ values: { place: "ucl-2021-203001", ring: "region", placeRole: "published" } });
    expect(parse({ place: "sal-2026-20673", includeUnlinked: "true" })).toMatchObject({ values: { includeUnlinked: true } });
    expect(parse({ place: "sal-2026-20673", includeUnlinked: true })).toMatchObject({ values: { includeUnlinked: true } });
  });

  it("a malformed id, ring or role is a 400; placeRole=held is a 400 (place-filters P6 builds heldIn)", () => {
    expect(parse({ place: "Ballarat" })).toHaveProperty("error");
    expect(parse({ place: ["ucl-2021-203001"] })).toHaveProperty("error");
    expect(parse({ place: "ucl-2021-203001", ring: "world" })).toHaveProperty("error");
    expect(parse({ place: "ucl-2021-203001", placeRole: "elsewhere" })).toHaveProperty("error");
    expect(parse({ place: "ucl-2021-203001", placeRole: "held" })).toEqual({ error: expect.stringMatching(/held/) });
  });

  it("a qualifier without place is a 400; includeUnlinked qualifies the about role only", () => {
    expect(parse({ includeUnlinked: "true" })).toEqual({ error: "includeUnlinked qualifies place — set place too" });
    expect(parse({ ring: "area" })).toHaveProperty("error");
    expect(parse({ place: "ucl-2021-203001", placeRole: "published", includeUnlinked: "true" })).toHaveProperty("error");
  });
});

it("the place ranking generation moves with the rule version and every number (Codex C4)", () => {
  const g = placeRankingGeneration(P);
  expect(g).toMatch(new RegExp(`^v${PLACE_RULE_VERSION}:`));
  for (const k of Object.keys(P) as Array<keyof typeof P>) expect(placeRankingGeneration({ ...P, [k]: P[k] + 0.01 })).not.toBe(g);
});

it("takes its default numbers from ranking-constants.ts, the Qwen pair sharing Voyage's (Scope 7, D31)", () => {
  expect(P).toEqual({
    floorFraction: K.PLACE_FLOOR_FRACTION, floorMin: K.PLACE_FLOOR_MIN, floorFractionQwen: K.PLACE_FLOOR_FRACTION, floorMinQwen: K.PLACE_FLOOR_MIN,
    fusionFloorFraction: K.PLACE_FUSION_FLOOR_FRACTION, areaRingK: K.PLACE_AREA_RING_K, areaRingMinKm: K.PLACE_AREA_RING_MIN_KM,
    areaRingMaxKm: K.PLACE_AREA_RING_MAX_KM, decayK: K.PLACE_DECAY_K, overlapHi: K.PLACE_OVERLAP_HI, overlapLo: K.PLACE_OVERLAP_LO,
    legNLead: K.PLACE_LEG_N_LEAD, legWeight: K.PLACE_LEG_WEIGHT,
  });
});

it("imports only ranking-constants, types and place-backbone (the public export rule)", () => {
  const src = readFileSync(join(import.meta.dirname, "place-tier.ts"), "utf8");
  const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
  expect(imports.length).toBeGreaterThan(0);
  for (const i of imports) expect(i).toMatch(/^\.\/(ranking-constants|types|place-backbone)\.js$/);
});
