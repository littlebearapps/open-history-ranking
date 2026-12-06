/**
 * Picked-place search (entity hubs P2b, #991; D17, D18, D27): the rings a picked place widens through, each record's
 * place tier, the score basis per request and the post-rerank tier sort. D18's ranking rule is ruled; its numbers are
 * not (D31), so every function takes them through a `PlaceParams` object.
 *
 * Pure: imports only the place backbone and `ranking-constants.ts` (the PLACE_* numbers), so it can join the
 * public export. `executeSearch()` resolves a `place=` request through it (slice B1); the retrieval leg is `place-leg.ts`.
 * Plan: docs/plans/entity-hubs-2026-11-13/02b-place-ranking.md § Scope 1.
 */
import { children, containers, defaultBackbone, ID_RE, overlap, type PlaceBackbone } from "./place-backbone.js";
import {
  PLACE_AREA_RING_K, PLACE_AREA_RING_MAX_KM, PLACE_AREA_RING_MIN_KM, PLACE_DECAY_K, PLACE_FLOOR_FRACTION, PLACE_FLOOR_MIN,
  PLACE_FUSION_FLOOR_FRACTION, PLACE_LEG_N_LEAD, PLACE_LEG_WEIGHT, PLACE_OVERLAP_HI, PLACE_OVERLAP_LO,
} from "./ranking-constants.js";

const RINGS = ["in", "area", "region", "state"] as const;
export type Ring = (typeof RINGS)[number];
export type PlaceTier = "in" | "mostly" | "nearby" | "wider";
export interface TierInfo { tier: PlaceTier | null; distanceKm?: number; overlap?: number; decay?: number }
/** A `record_place_links` row; only `about` links tier (D27). */
export interface PlaceLink { place_id: string; role: string }

/** D31's numbers. */
export interface PlaceParams {
  /** Floor on a Voyage rerank basis: on-topic = score ≥ max(floorMin, floorFraction · best). */
  floorFraction: number; floorMin: number;
  /** The same pair when the Qwen fallback reranked (Codex C3). */
  floorFractionQwen: number; floorMinQwen: number;
  /** Floor on the fused score when nothing reranked (no absolute minimum). */
  fusionFloorFraction: number;
  /** The area ring reaches clamp(K · r_P, MIN, MAX) km past P's edge. */
  areaRingK: number; areaRingMinKm: number; areaRingMaxKm: number;
  /** Nearby decay: gauss(d_edge; offset 0, scale decayK · r_P, decay 0.5). */
  decayK: number;
  /** Container overlap 2·O/(Q+D): ≥ HI is "mostly", [LO, HI) is "wider", < LO no tier. */
  overlapHi: number; overlapLo: number;
  /** The place leg (D24, slice B2): its link-walk cap (entries, every role) and its fusion weight per list. */
  legNLead: number; legWeight: number;
}

// The PLACE_* constants (provisional until D31 rules each; see the shortcut there). Key order is the generation string's.
export const PROVISIONAL_PLACE_PARAMS: Readonly<PlaceParams> = Object.freeze({
  floorFraction: PLACE_FLOOR_FRACTION, floorMin: PLACE_FLOOR_MIN,
  floorFractionQwen: PLACE_FLOOR_FRACTION, floorMinQwen: PLACE_FLOOR_MIN, // shared with Voyage unless the Qwen sweep separates them
  fusionFloorFraction: PLACE_FUSION_FLOOR_FRACTION,
  areaRingK: PLACE_AREA_RING_K, areaRingMinKm: PLACE_AREA_RING_MIN_KM, areaRingMaxKm: PLACE_AREA_RING_MAX_KM,
  decayK: PLACE_DECAY_K,
  overlapHi: PLACE_OVERLAP_HI, overlapLo: PLACE_OVERLAP_LO,
  legNLead: PLACE_LEG_N_LEAD, legWeight: PLACE_LEG_WEIGHT,
});

/** The picked-place request params (Scope 2), as `executeSearch()` takes them. */
export interface PlaceRequest { place?: string; ring?: Ring; placeRole?: "about" | "published"; includeUnlinked?: true }

/**
 * `place` / `ring` / `placeRole` / `includeUnlinked` from GET (strings) or POST, the trust boundary: an id must be
 * edition-qualified, and a qualifier without the filter it qualifies is a 400 (funnel Phase 2). `held` is
 * place-filters' P6 `heldIn=`, not this role.
 */
export function parsePlaceRequest(get: (name: string) => unknown): { values: PlaceRequest } | { error: string } {
  const [place, ring, role, unlinked] = ["place", "ring", "placeRole", "includeUnlinked"].map(get);
  const includeUnlinked = unlinked === true || unlinked === "true" ? (true as const) : undefined;
  if (place === undefined || place === "") {
    if (includeUnlinked) return { error: "includeUnlinked qualifies place — set place too" };
    if (ring !== undefined || role !== undefined) return { error: "ring and placeRole qualify place — set place too" };
    return { values: {} };
  }
  if (typeof place !== "string" || !ID_RE.test(place)) return { error: "place must be an edition-qualified place id (e.g. ucl-2021-203001)" };
  if (role === "held") return { error: "placeRole=held is not supported — held-in is the heldIn filter (place-filters P6)" };
  if (ring !== undefined && !RINGS.includes(ring as Ring)) return { error: `ring must be one of ${RINGS.join(", ")}` };
  if (role !== undefined && role !== "about" && role !== "published") return { error: "placeRole must be one of about, published" };
  const placeRole = role ?? "about";
  if (includeUnlinked && placeRole !== "about") return { error: "includeUnlinked qualifies placeRole=about" };
  return { values: { place, ring: (ring as Ring | undefined) ?? "in", placeRole, ...(includeUnlinked ? { includeUnlinked } : {}) } };
}

/** Bump when the rule's code changes how a picked-place list orders (Codex C4: the ranking generation in the cursor hash). */
export const PLACE_RULE_VERSION = 2; // 2: includeUnlinked fuses the linked-only FTS pool (#1513)
/** The place ranking generation (Codex C4): the rule version and every number, so changing either refuses old cursors. */
export const placeRankingGeneration = (params: PlaceParams = PROVISIONAL_PLACE_PARAMS): string =>
  `v${PLACE_RULE_VERSION}:${Object.values(params).join(",")}`;

const kindOf = (id: string) => id.split("-")[0];

function haversineKm(a: [number, number], b: [number, number]): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((b[0] - a[0]) * rad) / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(((b[1] - a[1]) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** Centroid distance − r_P: the distance past P's edge (D17's approximation). Null without geometry. */
function edgeKm(id: string, p: string, bb: PlaceBackbone): number | null {
  const u = bb.units.get(id)?.centroid;
  const pu = bb.units.get(p);
  return u && pu?.centroid && pu.r_km !== null ? Math.max(0, haversineKm(u, pu.centroid) - pu.r_km) : null;
}

type Rings = Record<Ring, Set<string>>;
// A picked-place search computes one P's rings once, then tiers every result against them.
let memo: { bb: PlaceBackbone; key: string; rings: Rings } | null = null;

function placeRings(p: string, bb: PlaceBackbone, params: PlaceParams): Rings {
  const key = `${p}\0${params.areaRingK}\0${params.areaRingMinKm}\0${params.areaRingMaxKm}\0${params.overlapHi}`;
  if (memo?.bb === bb && memo.key === key) return memo.rings;
  const pu = bb.units.get(p);
  const rings: Rings = { in: new Set(), area: new Set(), region: new Set(), state: new Set() };
  if (pu) {
    // in: P and the units whose dominant parent of P's kind is P (a SAL straddling two UCLs belongs to the larger share).
    rings.in.add(p);
    for (const c of children(p, bb)) if (containers(c.id, bb).find((s) => kindOf(s.id) === pu.kind)?.id === p) rings.in.add(c.id);
    // Mostly (ruled (b) 2026-12-04, #991): a container at or above the HI overlap joins `in`, so the default ring shows it.
    for (const s of containers(p, bb)) if (overlap(p, s.id, bb) >= params.overlapHi) rings.in.add(s.id);
    // area: in ∪ every unit (postcodes aside: an input alias, never a link target) within the radius of P's edge.
    rings.area = new Set(rings.in);
    if (pu.r_km !== null) {
      const radius = Math.min(Math.max(params.areaRingK * pu.r_km, params.areaRingMinKm), params.areaRingMaxKm);
      for (const id of bb.units.keys()) {
        if (kindOf(id) === "poa") continue;
        const d = edgeKm(id, p, bb);
        if (d !== null && d <= radius) rings.area.add(id);
      }
    }
    // region and state: the dominant container of that kind (or P itself) and all its units; each ring ∪ the last.
    const widen = (from: Set<string>, kind: string) => {
      const top = pu.kind === kind ? p : containers(p, bb).find((s) => kindOf(s.id) === kind)?.id;
      const out = new Set(from);
      if (top) { out.add(top); for (const c of children(top, bb)) out.add(c.id); }
      return out;
    };
    rings.region = widen(rings.area, "sa4");
    rings.state = widen(rings.region, "ste");
  }
  memo = { bb, key, rings };
  return rings;
}

/** The place ids a picked place's ring admits (D17; `in` adds Mostly containers, ruled (b)). Rings nest: in ⊂ area ⊂ region ⊂ state. Unknown P → empty. */
export function ringIds(placeId: string, ring: Ring, bb: PlaceBackbone = defaultBackbone(), params: PlaceParams = PROVISIONAL_PLACE_PARAMS): Set<string> {
  return placeRings(placeId, bb, params)[ring];
}

const TIER_RANK: Record<PlaceTier, number> = { in: 0, mostly: 1, nearby: 2, wider: 3 };
const rankOf = (t: TierInfo) => (t.tier === null ? 4 : TIER_RANK[t.tier]);

function linkTier(id: string, p: string, ring: Ring, rings: Rings, bb: PlaceBackbone, params: PlaceParams): TierInfo {
  // Containers first: a Mostly container sits in the `in` ring (ruled (b)) but keeps its own tier.
  if (containers(p, bb).some((s) => s.id === id)) {
    const ov = overlap(p, id, bb);
    return { tier: ov >= params.overlapHi ? "mostly" : ov >= params.overlapLo ? "wider" : null, overlap: ov };
  }
  if (rings.in.has(id)) return { tier: "in" };
  if (rings.area.has(id)) {
    const d = edgeKm(id, p, bb) ?? 0;
    const scale = Math.max(params.decayK * (bb.units.get(p)?.r_km ?? 0), 1e-9);
    return { tier: "nearby", distanceKm: d, decay: 0.5 ** ((d / scale) ** 2) };
  }
  return { tier: rings[ring].has(id) ? "wider" : null };
}

/**
 * A record's tier for picked place P: its best `about` link (D27: other roles never tier). `in` = P or inside it;
 * `mostly` = a container with overlap ≥ HI; `nearby` = inside the area ring (with `distanceKm` past P's edge and its
 * `decay`); `wider` = inside the chosen ring past the area, or a container with LO ≤ overlap < HI; else null.
 */
export function placeTier(
  links: ReadonlyArray<PlaceLink>, placeId: string, ring: Ring, bb: PlaceBackbone = defaultBackbone(), params: PlaceParams = PROVISIONAL_PLACE_PARAMS,
): TierInfo {
  const rings = placeRings(placeId, bb, params);
  let best: TierInfo = { tier: null };
  for (const l of links) {
    if (l.role !== "about") continue;
    const t = linkTier(l.place_id, placeId, ring, rings, bb, params);
    if (rankOf(t) < rankOf(best) || (rankOf(t) === rankOf(best) && (t.decay ?? 0) > (best.decay ?? 0))) best = t;
  }
  return best;
}

/** The engine's rerank state after Pass 4 (`executeSearch()`). */
export interface ScoreBasisInput {
  /** The request's `rerank` flag. */
  rerank: boolean;
  /** `rerankAvailable(process.env)`. */
  configured: boolean;
  /** `rerankSkipReason()`; never `clear_leader` once slice B stops that skip when `place` is set. */
  skipReason: string;
  /** `rerankScoreMap`: null when nothing reranked. */
  rerankScores: ReadonlyMap<string, number> | null;
  rerankFellBack: boolean;
}
export interface ScoreBasis {
  /** `voyage` | `qwen` | `fusion:<reason>` — the `placeBasis` log field. */
  basis: string;
  best: number; floorFraction: number; floorMin: number;
  /** The record's score on this basis; undefined = never reranked (outside the window, or no text). */
  scoreOf(r: { id: string; boostedScore: number }): number | undefined;
  onTopic(r: { id: string; boostedScore: number }): boolean;
}

/** The score contract (Codex C3): which score, best and floor pair decide "on-topic" for this request. */
export function placeScoreBasis(
  results: ReadonlyArray<{ id: string; boostedScore: number }>, s: ScoreBasisInput, params: PlaceParams = PROVISIONAL_PLACE_PARAMS,
): ScoreBasis {
  const fusionReason = !s.rerank ? "rerank_off" : !s.configured ? "not_configured" : s.skipReason || (s.rerankScores ? "" : "unavailable");
  const map = s.rerankScores;
  const [basis, scoreOf, floorFraction, floorMin] = fusionReason || !map
    ? [`fusion:${fusionReason}`, (r: { boostedScore: number }) => r.boostedScore, params.fusionFloorFraction, 0]
    : s.rerankFellBack
      ? ["qwen", (r: { id: string }) => map.get(r.id), params.floorFractionQwen, params.floorMinQwen]
      : ["voyage", (r: { id: string }) => map.get(r.id), params.floorFraction, params.floorMin];
  let best = -Infinity;
  for (const r of results) best = Math.max(best, scoreOf(r) ?? -Infinity);
  const floor = Math.max(floorMin, floorFraction * best);
  return {
    basis, best, floorFraction, floorMin, scoreOf,
    onTopic: (r) => { const v = scoreOf(r); return best > 0 && v !== undefined && v >= floor; },
  };
}

/**
 * D18's post-rerank order: (1) on-topic first, (2) tier in, mostly, nearby, wider, none, (3) relevance, with `nearby`
 * as relevance × decay; unscored records follow scored ones in their input order. Stable; returns a new array.
 */
export function sortByPlaceTier<T extends { id: string; boostedScore: number }>(
  results: ReadonlyArray<T>, tierOf: (r: T) => TierInfo, basis: ScoreBasis,
): T[] {
  const keyed = results.map((r) => {
    const t = tierOf(r);
    const score = basis.scoreOf(r);
    return { r, on: basis.onTopic(r) ? 0 : 1, rank: rankOf(t), rel: score === undefined ? -Infinity : t.tier === "nearby" ? score * (t.decay ?? 1) : score };
  });
  keyed.sort((a, b) => a.on - b.on || a.rank - b.rank || (b.rel === a.rel ? 0 : b.rel > a.rel ? 1 : -1));
  return keyed.map((k) => k.r);
}
