/**
 * Shared normalisers for fields whose upstream values drift across sources
 * (state, eventually: access_status, subtype aliases). Kept deliberately
 * thin — one exported function per field, lookup tables next to them, no
 * cross-field logic.
 *
 * Paired with `normalisation_flags` JSON column (migration 018) via
 * `src/lib/provenance.ts` — every normaliser that changes a value returns
 * both the new value and an optional provenance entry the caller folds
 * into the record.
 *
 * See docs/plans/sqlite-dq-hardening-2026-04-24/tier-0-foundation.md § T0.3.
 */

import type { ProvenanceEntry } from "./provenance.js";
import { emitProvenance, mergeProvenance, parseProvenance, serialiseProvenance } from "./provenance.js";

export const STATE_RULE = "state-v1";

/** Canonical AU state / territory codes used in the corpus. */
export const AU_STATE_CODES = ["VIC", "NSW", "QLD", "WA", "SA", "TAS", "NT", "ACT"] as const;
export type AuStateCode = typeof AU_STATE_CODES[number];

const AU_STATE_SET = new Set<string>(AU_STATE_CODES);

/** Long-form → code mapping (both case-folded). */
const LONG_FORM: Record<string, AuStateCode> = {
  "victoria": "VIC",
  "new south wales": "NSW",
  "queensland": "QLD",
  "western australia": "WA",
  "south australia": "SA",
  "tasmania": "TAS",
  "northern territory": "NT",
  "australian capital territory": "ACT",
};

/** Values we recognise as "not a specific AU jurisdiction" → NULL with reason. */
const NON_AU_REASONS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /^\s*(o\/s|overseas|international|non[-\s]?australian)\s*$/i, reason: "overseas" },
  { pattern: /^\s*\[unknown\]\s*$/i, reason: "unknown-sentinel" },
  { pattern: /^\s*(australian\s+territory|external\s+territory)\s*$/i, reason: "non-specific-territory" },
  { pattern: /^\s*(national|commonwealth)\s*$/i, reason: "national-scope" },
];

/** Explicit list of non-AU territory names the GA-HAP map emits. */
const NON_AU_NAMED = new Set(
  ["tonga", "png", "papua new guinea", "coral sea", "indonesia", "solomon islands", "fiji", "vanuatu"]
);

export interface NormaliseStateResult {
  /** Canonical value, or NULL when input is absent / non-mappable. */
  state: AuStateCode | null;
  /** Provenance entry to merge into `normalisation_flags`, or undefined if source-supplied / absent. */
  flag?: ProvenanceEntry;
}

/**
 * Canonicalise a raw state value.
 *
 * Returns the input AS-IS when it's already a canonical AU code (no flag).
 * Returns NULL with a provenance flag carrying the original + reason when
 * the value is a known non-AU / drift / sentinel value.
 * Returns NULL without a flag when the input itself is null / empty.
 */
export function normaliseState(raw: string | null | undefined): NormaliseStateResult {
  if (raw == null) return { state: null };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { state: null };

  const upper = trimmed.toUpperCase();
  if (AU_STATE_SET.has(upper)) {
    // Already canonical — only flag if the input required trim/upper (signal that
    // source emitted a slight variant).
    if (upper === trimmed) return { state: upper as AuStateCode };
    return {
      state: upper as AuStateCode,
      flag: { src: "normalised", rule: STATE_RULE, from: raw, reason: "case-trim" },
    };
  }

  const lower = trimmed.toLowerCase();
  const longForm = LONG_FORM[lower];
  if (longForm) {
    return {
      state: longForm,
      flag: { src: "normalised", rule: STATE_RULE, from: raw, reason: "long-form" },
    };
  }

  for (const { pattern, reason } of NON_AU_REASONS) {
    if (pattern.test(trimmed)) {
      // unknown-sentinel is a pass-through to null without a flag carrying
      // ambiguous provenance (the source literally said "unknown").
      if (reason === "unknown-sentinel") return { state: null };
      return {
        state: null,
        flag: { src: "normalised", rule: STATE_RULE, from: raw, reason },
      };
    }
  }

  if (NON_AU_NAMED.has(lower)) {
    return {
      state: null,
      flag: { src: "normalised", rule: STATE_RULE, from: raw, reason: "non-au-territory" },
    };
  }

  // Any other unknown value — preserve it in the provenance flag so we can
  // later mine for new drift categories. Return NULL rather than let arbitrary
  // strings through; downstream queries filter on the canonical enum.
  return {
    state: null,
    flag: { src: "normalised", rule: STATE_RULE, from: raw, reason: "unmapped" },
  };
}

/**
 * Compose a partial ingest-record fragment that carries a normalised state
 * plus (if drift was detected) the corresponding provenance flag folded into
 * `normalisation_flags` JSON. Merges onto any existing provenance the
 * transform has already accumulated.
 *
 * Usage:
 *   const fragment = stateFields(rawState);  // or stateFields(rawState, priorFlags)
 *   return { ...restOfRecord, ...fragment };
 */
export function stateFields(
  raw: string | null | undefined,
  existingFlags?: string | null,
): { state: AuStateCode | null; normalisation_flags: string | null } {
  const r = normaliseState(raw);
  if (!r.flag) {
    return { state: r.state, normalisation_flags: existingFlags ?? null };
  }
  const merged = mergeProvenance(parseProvenance(existingFlags), emitProvenance("state", r.flag));
  return { state: r.state, normalisation_flags: serialiseProvenance(merged) };
}

// ============================================================================
// Year clamp (Tier 2 / 2026-04-29 audit I4)
// ----------------------------------------------------------------------------
// Trove (and other sources) sometimes emit sentinel year values: `9998` is
// used as an "unknown" placeholder by some catalogue suppliers; single-digit
// years (`5`) leak from malformed `0005-01-01` strings; far-future values
// occur on metadata typos. The expectations layer flags these via
// ReasonCodes.YEAR_OUT_OF_RANGE but doesn't NULL the column — so SQL like
// `MIN(year)` reports 5 and `MAX(year)` reports 9998.
//
// Lower bound 1600 matches expectations-trove.ts (Janszoon 1606, Tasman 1642
// are the earliest plausible Australian-content dates). Upper bound is dynamic
// (current UTC year + 1) to allow newly-indexed contemporary content.
// ============================================================================

export const YEAR_RULE = "year-v1";
export const YEAR_MIN = 1600;

export interface ClampYearResult {
  year: number | null;
  flag?: ProvenanceEntry;
}

/**
 * Clamp a raw year to the valid `[YEAR_MIN, currentYear+1]` window.
 * Returns `null` plus a provenance flag for out-of-range values; the
 * `9998` sentinel and non-integer / non-finite inputs get distinct
 * reason tags so audits can tell them apart.
 */
export function clampYear(raw: number | null | undefined, now: Date = new Date()): ClampYearResult {
  if (raw == null) return { year: null };
  if (!Number.isFinite(raw)) {
    return { year: null, flag: { src: "normalised", rule: YEAR_RULE, from: raw, reason: "non-finite" } };
  }
  if (raw === 9998) {
    return { year: null, flag: { src: "normalised", rule: YEAR_RULE, from: raw, reason: "sentinel-9998" } };
  }
  if (!Number.isInteger(raw)) {
    return { year: null, flag: { src: "normalised", rule: YEAR_RULE, from: raw, reason: "non-integer" } };
  }
  const yearMax = now.getUTCFullYear() + 1;
  if (raw < YEAR_MIN) {
    return { year: null, flag: { src: "normalised", rule: YEAR_RULE, from: raw, reason: "below-min" } };
  }
  if (raw > yearMax) {
    return { year: null, flag: { src: "normalised", rule: YEAR_RULE, from: raw, reason: "above-max" } };
  }
  return { year: raw };
}

/**
 * Compose a partial ingest-record fragment carrying a clamped year and
 * (if clamping changed the value) the corresponding provenance flag folded
 * into `normalisation_flags` JSON. Mirrors the `stateFields()` shape so the
 * two can be chained in transforms.
 *
 * Usage (chain with state):
 *   const sf = stateFields(rawState);
 *   const yf = yearFields(rawYear, sf.normalisation_flags);
 *   return {
 *     ...rest,
 *     state: sf.state,
 *     year: yf.year,
 *     normalisation_flags: yf.normalisation_flags,
 *   };
 */
export function yearFields(
  raw: number | null | undefined,
  existingFlags?: string | null,
  now: Date = new Date(),
): { year: number | null; normalisation_flags: string | null } {
  const r = clampYear(raw, now);
  if (!r.flag) {
    return { year: r.year, normalisation_flags: existingFlags ?? null };
  }
  const merged = mergeProvenance(parseProvenance(existingFlags), emitProvenance("year", r.flag));
  return { year: r.year, normalisation_flags: serialiseProvenance(merged) };
}
