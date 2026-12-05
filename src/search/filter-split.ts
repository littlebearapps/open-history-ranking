/**
 * Explicit-vs-inferred filter split + the all-modes post-filter predicate (#258).
 *
 * The search engine receives two kinds of narrowing signal:
 *
 *   - **Explicit hard filters** — the API params the caller actually set (`format`, `yearFrom`,
 *     `yearTo`, `sources`, geo, and the Phase C filters). These are enforced: in the FTS leg's
 *     WHERE clause, in the post-filter over the fused pool (in EVERY mode), and in the cursor hash.
 *     `sources` is the exception in the post-filter: every leg is source-scoped instead (#494).
 *   - **Inferred boost signals** — what the regex query parser guessed from the query text
 *     (`melbourne 1880s` → 1880–1889; `photographs of …` → `image`). A guess must never exclude a
 *     record; it only re-ranks (year-proximity + format-match boosts in `applyBoosts`).
 *
 * Before this module one `filters` object carried both, so parser-inferred years hard-gated the
 * FTS leg while the vector leg ignored even the explicit format/years in hybrid mode (the only
 * mode the public portal sends). Consensus at the time (GPT-5.4 + Gemini 3.1 Pro) had already
 * ruled that inferred *format* must not be a hard filter; this extends the same rule to inferred
 * years and removes the `mode === "vector"` gate on the explicit ones.
 */

import type { ThinRecord, UnifiedFormat } from "../types.js";
import type { SearchFilters } from "./types.js";

const UNIFIED_FORMATS: ReadonlySet<string> = new Set<UnifiedFormat>(["image", "text", "object", "av", "place"]);

/** What the query parser inferred — never a hard filter. */
export interface InferredSignals {
  yearFrom?: number;
  yearTo?: number;
  /** `detectFormatIntent()` output — a `unified_format` value or an unmapped word. */
  formatIntent?: string;
}

export interface FilterSplit {
  /** Explicit API params ONLY. Feeds `searchFTS`, `passesPostFilter`, and the cursor hash. */
  hard: SearchFilters;
  /** `hard` overlaid with the parser's inferences. Feeds `applyBoosts` and nothing else. */
  boost: SearchFilters;
}

/**
 * Split explicit params from parser inferences.
 *
 * Years are overridden as a UNIT: if the caller set either bound, the inferred range is dropped
 * entirely (the old per-field `??` could produce an inverted `{yearFrom: 1900, yearTo: 1889}`
 * from an explicit lower bound plus an inferred decade). A format intent is only kept when it is
 * a real `unified_format` value.
 */
export function splitFilters(explicit: SearchFilters, inferred: InferredSignals): FilterSplit {
  const hard: SearchFilters = { ...explicit };
  const explicitYears = explicit.yearFrom !== undefined || explicit.yearTo !== undefined;
  const boost: SearchFilters = {
    ...explicit,
    yearFrom: explicitYears ? explicit.yearFrom : inferred.yearFrom,
    yearTo: explicitYears ? explicit.yearTo : inferred.yearTo,
    format: explicit.format ?? inferredFormat(inferred.formatIntent),
  };
  return { hard, boost };
}

function inferredFormat(intent: string | undefined): UnifiedFormat | undefined {
  return intent !== undefined && UNIFIED_FORMATS.has(intent) ? (intent as UnifiedFormat) : undefined;
}

/** The record columns the post-filter reads (a `ThinRecord` satisfies this). */
export type PostFilterRecord = Pick<
  ThinRecord,
  | "id" | "year" | "lat" | "lon" | "unified_format" | "unified_subtype" | "viewable_online"
  | "state" | "has_image" | "licence_category" | "institution" | "trove_publication_id" | "illustrated" | "prov_series" | "deleted_at"
>;

/**
 * The post-fusion hard-filter predicate. Deliberately has NO `mode` input: explicit filters
 * apply to every candidate regardless of which retriever produced it. Point+radius geo maps to
 * a WGS84 bounding box (CLAUDE.md invariant).
 */
export function passesPostFilter(record: PostFilterRecord, hard: SearchFilters): boolean {
  return firstFailingFilter(record, hard) === null;
}

/**
 * The first hard filter `record` fails, or null when it passes them all. This is the single
 * predicate behind {@link passesPostFilter}, so the explain trace (search-qa Phase 3) reports
 * exactly the verdict the post-filter applied. The key names match `SearchFilters`; `geo` covers
 * lat/lon/radiusKm.
 */
export function firstFailingFilter(record: PostFilterRecord, hard: SearchFilters): string | null {
  // #546: a soft-deleted row is out of every search, filtered or not (twin of the FTS lookup's `deleted_at IS NULL`).
  if (record.deleted_at != null) return "deleted";
  const { lat, lon, radiusKm } = hard;
  if (lat !== undefined && lon !== undefined && radiusKm !== undefined) {
    if (record.lat === null || record.lon === null) return "geo";
    const deltaLat = radiusKm / 111.32;
    const deltaLon = radiusKm / (111.32 * Math.cos((lat * Math.PI) / 180));
    if (
      record.lat < lat - deltaLat || record.lat > lat + deltaLat ||
      record.lon < lon - deltaLon || record.lon > lon + deltaLon
    ) return "geo";
  }

  // Explicit format + year range — enforced in ALL modes (#258).
  if (hard.format && record.unified_format !== hard.format) return "format";
  const undatedOk = hard.includeUndated === true && record.year === null; // funnel Phase 2
  if (hard.yearFrom !== undefined && !undatedOk && (record.year === null || record.year < hard.yearFrom)) return "yearFrom";
  if (hard.yearTo !== undefined && !undatedOk && (record.year === null || record.year > hard.yearTo)) return "yearTo";

  // Phase C filters (always applied in all modes).
  if (hard.subtype?.length && (!record.unified_subtype || !hard.subtype.includes(record.unified_subtype))) return "subtype";
  if (hard.viewableOnline !== undefined && record.viewable_online !== (hard.viewableOnline ? 1 : 0)) return "viewableOnline";
  if (hard.state?.length && !(hard.includeUnplaced === true && record.state === null)
    && (!record.state || !hard.state.includes(record.state))) return "state";
  if (hard.hasImage !== undefined && record.has_image !== (hard.hasImage ? 1 : 0)) return "hasImage";
  if (hard.licenceCategory?.length && (!record.licence_category || !hard.licenceCategory.includes(record.licence_category))) return "licenceCategory";
  if (hard.institution?.length && (!record.institution || !institutionSet(hard.institution).has(record.institution))) return "institution";
  if (hard.publication?.length && (!record.trove_publication_id || !hard.publication.includes(record.trove_publication_id))) return "publication";
  if (hard.illustrated && record.illustrated !== 1) return "illustrated";
  if (hard.creator && !hard.creator.ids.has(record.id)) return "creator";
  // source-provenance P9 — in one of the agency's series (no DB read), else named by the agency itself.
  const pa = hard.provAgency;
  if (pa && !(record.prov_series && pa.series.has(record.prov_series)) && !pa.direct(record.id)) return "provAgency";
  if (hard.place && !hard.place.passes(record.id)) return "place"; // entity-hubs P2b — the record's about links

  return null;
}

/** institution-identity P3 (Codex #11) — a body expands to ≈ 3,300 keys: build the lookup Set once per filter array. */
const institutionSets = new WeakMap<readonly string[], ReadonlySet<string>>();
function institutionSet(list: readonly string[]): ReadonlySet<string> {
  let set = institutionSets.get(list);
  if (!set) institutionSets.set(list, (set = new Set(list)));
  return set;
}

/**
 * Funnel Phase 2: a qualifier without the filter it qualifies does nothing, so the API answers 400
 * (the caller learns it had no effect). Null when the pair is valid.
 */
export function qualifierError(f: SearchFilters): string | null {
  if (f.includeUnplaced && !f.state?.length) return "includeUnplaced qualifies state — set state too";
  if (f.includeUndated && f.yearFrom === undefined && f.yearTo === undefined) {
    return "includeUndated qualifies the year bounds — set yearFrom and/or yearTo too";
  }
  return null;
}

/** `state` from GET (CSV) or POST (array) → trimmed upper-case codes, or undefined when none (#612). */
export function normaliseStates(raw: unknown): string[] | undefined {
  const list: unknown[] = typeof raw === "string" ? raw.split(",") : Array.isArray(raw) ? raw : [];
  const out = list.filter((s): s is string => typeof s === "string").map((s) => s.trim().toUpperCase()).filter(Boolean);
  return out.length ? out : undefined;
}

/** #398 P2 — at most this many title ids per search (the API answers 400 above it). */
export const MAX_PUBLICATION_IDS = 20;

/**
 * `publication` from GET (CSV) or POST (array) → de-duplicated Trove title ids. The trust boundary: an id is digits
 * only, so a malformed value is a 400, never a silently empty filter.
 */
export function parsePublicationIds(raw: unknown): { ids: string[] | undefined } | { error: string } {
  if (raw === undefined || raw === null) return { ids: undefined };
  const list: unknown[] = typeof raw === "string" ? raw.split(",") : Array.isArray(raw) ? raw : [raw];
  if (!list.every((s) => typeof s === "string")) return { error: "publication must be Trove title ids (digits)" };
  const ids = [...new Set((list as string[]).map((s) => s.trim()).filter(Boolean))];
  if (!ids.every((s) => /^\d{1,10}$/.test(s))) return { error: "publication must be Trove title ids (digits)" };
  if (ids.length > MAX_PUBLICATION_IDS) return { error: `at most ${MAX_PUBLICATION_IDS} publication ids` };
  return { ids: ids.length ? ids : undefined };
}

type NumberSpec = { int?: boolean; min?: number; max?: number; clampMax?: boolean };
/** #1192 — the numeric search params and their bounds; `limit`/`pageSize` keep their existing max of 100. */
const SEARCH_NUMBERS = {
  limit: { int: true, min: 1, max: 100, clampMax: true }, // above 100 is capped, as before #1192
  pageSize: { int: true, min: 1, max: 100, clampMax: true },
  yearFrom: { int: true },
  yearTo: { int: true },
  lat: { min: -90, max: 90 },
  lon: { min: -180, max: 180 },
  radiusKm: { min: 0 },
} satisfies Record<string, NumberSpec>;
type SearchNumbers = Partial<Record<keyof typeof SEARCH_NUMBERS, number>>;

/**
 * #1192 — the trust boundary for the numeric search params, from GET (strings) or POST (numbers): a non-finite,
 * fractional-where-integer or out-of-range value is a 400 naming the parameter, never a NaN bound to SQLite as NULL.
 */
export function parseSearchNumbers(get: (name: string) => unknown): { values: SearchNumbers } | { error: string } {
  const values: SearchNumbers = {};
  for (const [name, spec] of Object.entries(SEARCH_NUMBERS) as [keyof SearchNumbers, NumberSpec][]) {
    const raw = get(name);
    if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) continue;
    const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
    if (!Number.isFinite(n) || (spec.int && !Number.isInteger(n))) {
      return { error: `${name} must be ${spec.int ? "an integer" : "a finite number"}` };
    }
    if (spec.clampMax && spec.max !== undefined && n > spec.max) { values[name] = spec.max; continue; }
    if ((spec.min !== undefined && n < spec.min) || (spec.max !== undefined && n > spec.max)) {
      return { error: `${name} must be ${spec.max === undefined ? `at least ${spec.min}` : `between ${spec.min} and ${spec.max}`}` };
    }
    values[name] = n;
  }
  return { values };
}
