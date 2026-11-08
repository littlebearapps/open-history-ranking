/**
 * Normalise raw upstream licence strings into the canonical category taxonomy
 * used by `search_records.licence_category`. Replaces the narrow
 * `LICENCE_CATEGORY_MAP` lookup formerly at `src/ingest.ts:154` so variants
 * like "CC BY 4.0" / "Creative Commons Attribution" / "Public Domain Mark"
 * map correctly instead of bucketing to `unknown`.
 *
 * Categories:
 *   cc-by         — CC-BY (any version, with or without the "Attribution" wording)
 *   cc-by-nc      — CC-BY-NC (non-commercial)
 *   cc-by-nc-sa   — CC-BY-NC-SA (non-commercial, share-alike)
 *   cc0-pd        — CC0 / Public Domain Mark / NoC-US / "no known copyright"
 *   restricted    — All Rights Reserved / Copyright / Closed
 *   unknown       — no mappable signal (including "See source" per Trove ToU §4.4(e))
 *
 * See docs/plans/sqlite-dq-hardening-2026-04-24/tier-0-foundation.md § T0.8a.
 */

export const LICENCE_RULE = "licence-v2"; // v2 (#532): ND → unknown, creativecommons.org URLs

export type LicenceCategory =
  | "cc-by"
  | "cc-by-nc"
  | "cc-by-nc-sa"
  | "cc0-pd"
  | "restricted"
  | "unknown";

/**
 * Rules evaluated IN ORDER — first match wins. More-specific patterns come
 * first (e.g. cc-by-nc-sa before cc-by-nc before cc-by) so they aren't
 * shadowed by the shorter prefix.
 */
const RULES: Array<{ pattern: RegExp; category: LicenceCategory }> = [
  // No-derivatives (BY-ND / BY-NC-ND) — no bucket here, and cc-by / cc-by-nc imply adaptation is allowed,
  // so an ND grant is "see source" (#532). Must come first: `\bcc[\s-]?by\b` would match `CC BY-ND`.
  { pattern: /\bcc[\s-]?by(?:[\s-]?nc)?[\s-]?nd\b|creativecommons\.org\/licenses\/by(?:-nc)?-nd\b|no[\s-]?deriv/i, category: "unknown" },

  // creativecommons.org licence URLs (#532)
  { pattern: /creativecommons\.org\/licenses\/by-nc-sa\b/i, category: "cc-by-nc-sa" },
  { pattern: /creativecommons\.org\/licenses\/by-nc\b/i, category: "cc-by-nc" },
  { pattern: /creativecommons\.org\/licenses\/by\b/i, category: "cc-by" },

  // CC-BY-NC-SA (must come before NC and BY)
  { pattern: /\bcc[\s-]?by[\s-]?nc[\s-]?sa\b/i, category: "cc-by-nc-sa" },
  { pattern: /creative\s+commons\s+attribution[\s-]+non[\s-]?commercial[\s-]+share[\s-]?alike/i, category: "cc-by-nc-sa" },

  // CC-BY-NC (must come before BY)
  { pattern: /\bcc[\s-]?by[\s-]?nc\b/i, category: "cc-by-nc" },
  { pattern: /creative\s+commons\s+attribution[\s-]+non[\s-]?commercial/i, category: "cc-by-nc" },

  // CC-BY
  { pattern: /\bcc[\s-]?by\b/i, category: "cc-by" },
  { pattern: /creative\s+commons\s+attribution(?!\s*[-\s]*non)/i, category: "cc-by" },

  // CC0 / Public Domain family
  { pattern: /\bcc0\b/i, category: "cc0-pd" },
  { pattern: /\bpublic\s+domain(\s+mark)?\b/i, category: "cc0-pd" },
  { pattern: /\bpdm\b/i, category: "cc0-pd" },
  { pattern: /no\s+known\s+copyright(\s+restrictions)?/i, category: "cc0-pd" },
  { pattern: /\bno[cC][-_\s]?us\b/i, category: "cc0-pd" },

  // Restricted / All Rights Reserved
  { pattern: /\ball\s+rights\s+reserved\b/i, category: "restricted" },
  { pattern: /\b(in\s+copyright|copyright(ed)?)\b/i, category: "restricted" },
  { pattern: /©/, category: "restricted" },
  { pattern: /\bclosed\b/i, category: "restricted" },
  // Standalone "Restricted" — seen as the raw upstream label on ~28,797 GHAP
  // records. Preserves behavioural parity with the legacy LICENCE_CATEGORY_MAP.
  { pattern: /^\s*restricted\s*$/i, category: "restricted" },
  // PARADISEC / Open (PDSC) legacy labelling — kept for behavioural parity with deriveLicenceCategory.
  { pattern: /\bopen\s*\(pdsc\)/i, category: "restricted" },
];

/**
 * Map a raw licence string into the canonical taxonomy. Returns `"unknown"`
 * when no rule matches OR when input is null/empty (including "See source",
 * which is our deliberate Trove stand-in for "no per-record rights metadata
 * — see Sherratt case study").
 */
export function normaliseLicence(raw: string | null | undefined): LicenceCategory {
  if (raw == null) return "unknown";
  const s = raw.trim();
  if (s.length === 0) return "unknown";
  if (/^see\s+source\s*$/i.test(s)) return "unknown";
  for (const { pattern, category } of RULES) {
    if (pattern.test(s)) return category;
  }
  return "unknown";
}

/**
 * Returns true when `normaliseLicence` produced a category AND the raw string
 * differs from the canonical form (i.e. the mapping did something non-trivial).
 * Used by callers that want to emit a provenance flag only on actual work.
 */
export function wasLicenceDerived(raw: string | null | undefined, category: LicenceCategory): boolean {
  if (category === "unknown") return false;
  if (raw == null) return false;
  return raw.trim().toLowerCase() !== category.toLowerCase();
}
