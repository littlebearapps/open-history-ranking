/**
 * Display-time title composition for search results.
 *
 * Strict metadata-only: NEVER derives from articleText, snippet persisted at
 * index time, or any field covered by Trove ToU §4.4(e). Inputs are restricted
 * to fields already in `tiny_metadata` / `rich_metadata` / top-level columns.
 *
 * See docs/DATA_GOVERNANCE.md "Sherratt case study" and
 * docs/data-sources/trove/compliance-and-q2-q3-remediation-2026-04-17.md.
 */

import type { ThinRecord, RichMetadata } from "../types.js";
import { createLogger, errorData } from "../logger.js";

const log = createLogger("search");

/** Headings where the raw heading is too generic to be useful on its own. */
const TROVE_GENERIC_HEADINGS = new Set<string>([
  "advertising",
  "article",
  "detailed lists, results, guides",
  "family notices",
  "literature",
  "news",
  "no title",
  "none",
  "shipping intelligence",
  "untitled",
]);

/** Small words that should stay lowercase in title-case output. */
const TITLECASE_LOWER = new Set<string>([
  "a", "an", "and", "as", "at", "but", "by", "for", "from", "in", "nor",
  "of", "on", "or", "so", "the", "to", "up", "yet",
]);

/** Acronyms / abbreviations to preserve when title-casing. */
const PRESERVE_CASE = new Set<string>([
  "NSW", "VIC", "QLD", "SA", "WA", "TAS", "NT", "ACT",
  "WWI", "WWII", "AIF", "ANZAC", "RAAF", "RAN", "RAA",
  "MP", "MLA", "MHR", "PM", "DSO", "VC", "MC", "DCM", "OBE", "CBE", "MBE",
  "UK", "USA", "US", "EU",
]);

/**
 * Title-case a heading that is commonly ALL-CAPS from OCR.
 * Preserves known acronyms and lowercases small words.
 */
export function normaliseHeading(heading: string): string {
  if (!heading) return heading;

  // Heuristic: only normalise if >70% of letters are uppercase and string is long enough
  const letters = heading.replace(/[^a-zA-Z]/g, "");
  if (letters.length < 4) return heading;
  const upper = letters.replace(/[^A-Z]/g, "").length;
  if (upper / letters.length < 0.7) return heading;

  const words = heading.toLowerCase().split(/(\s+|[-—,.:;])/);
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!w || /^\s+$/.test(w) || /^[-—,.:;]$/.test(w)) {
      out.push(w);
      continue;
    }
    const upperW = w.toUpperCase();
    if (PRESERVE_CASE.has(upperW)) {
      out.push(upperW);
      continue;
    }
    // Small words lowercase unless first/last word
    const isFirst = out.every(x => /^\s*$/.test(x) || /^[-—,.:;]$/.test(x));
    const isLast = i === words.length - 1 || words.slice(i + 1).every(x => /^\s*$/.test(x) || /^[-—,.:;]$/.test(x));
    if (!isFirst && !isLast && TITLECASE_LOWER.has(w)) {
      out.push(w);
      continue;
    }
    out.push(w.charAt(0).toUpperCase() + w.slice(1));
  }
  return out.join("").trim();
}

/** Format a Trove date string to DD Mon YYYY (e.g. "1935-01-12" → "12 Jan 1935"). */
function formatDate(date: string | null | undefined): string | null {
  if (!date) return null;
  const m = date.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) {
    const y = date.match(/(\d{4})/);
    return y ? y[1] : null;
  }
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mon = months[parseInt(m[2], 10) - 1];
  return mon ? `${parseInt(m[3], 10)} ${mon} ${m[1]}` : m[1];
}

/**
 * Compose a richer display title for a Trove article.
 * Falls back to the raw heading (normalised) when no enrichment is possible.
 *
 * Strategy:
 *   - Normalise ALL-CAPS headings to title case.
 *   - For generic headings (e.g. "Advertising"), append publication + date + category.
 *   - For specific headings, append a short publication/state/date tail.
 *
 * Returns null for non-Trove records or records without enough metadata.
 */
export function composeTroveTitle(record: ThinRecord): string | null {
  if (record.source !== "trove") return null;
  if (record.unified_subtype !== "newspaper_article") return null;

  let tinyTitle: string | null = null;
  try {
    const tm = JSON.parse(record.tiny_metadata) as { title?: string };
    tinyTitle = tm.title?.trim() || null;
  } catch { /* logging-exempt: malformed tiny_metadata → fall back to generic; assay tracks. */ }
  if (!tinyTitle) return null;

  let rm: RichMetadata | null = null;
  if (record.rich_metadata) {
    try { rm = JSON.parse(record.rich_metadata) as RichMetadata; } catch { /* logging-exempt: malformed rich_metadata → no publication context; assay tracks. */ }
  }

  const heading = normaliseHeading(tinyTitle);
  const isGeneric = TROVE_GENERIC_HEADINGS.has(heading.toLowerCase().replace(/[.,:;—-].*$/, "").trim());

  const publication = rm?.publication ?? null;
  const state = record.state ?? null;
  // rich_metadata.category is e.g. "Advertising", "Article", "Detailed lists, results, guides"
  const category = (rm as unknown as { category?: string })?.category ?? null;
  // Article date lives in rich_metadata flags.date for some shapes — currently we only have year
  const date = record.year ? formatDate(`${record.year}`) : null;

  const pubPart = publication
    ? (state ? `${publication} (${state})` : publication)
    : (state ? state : null);

  // Generic heading → annotate heavily
  if (isGeneric) {
    const parts = [heading];
    if (category && category.toLowerCase() !== heading.toLowerCase()) parts.push(category);
    const tail = [pubPart, date].filter(Boolean).join(", ");
    if (tail) return `${parts.join(" — ")} — ${tail}`;
    return parts.join(" — ");
  }

  // Specific heading → just a short tail
  const tail = [pubPart, date].filter(Boolean).join(", ");
  if (tail) return `${heading} — ${tail}`;
  return heading;
}

/**
 * Enrich an array of records with `display_title` where applicable.
 * Mutates the records array (adds display_title field).
 */
export function enrichDisplayTitles(records: ThinRecord[]): void {
  for (const record of records) {
    const composed = composeTroveTitle(record);
    if (composed && composed !== "") {
      (record as ThinRecord & { display_title?: string }).display_title = composed;
    }
  }
}

/** Longest series title kept on a card label (PROV series titles run to ~300 chars). */
const SERIES_TITLE_MAX = 140;

/** "VPRS948" / "VPRS 948" → the series record's id + a spaced label; null for anything else (#396). */
export function provSeriesRef(seriesId: unknown): { recordId: string; label: string } | null {
  if (typeof seriesId !== "string") return null;
  const m = /^VPRS\s*(\d+)$/i.exec(seriesId.trim());
  return m ? { recordId: `prov-series-${m[1]}`, label: `VPRS ${m[1]}` } : null;
}

/**
 * #396 — attach `series_label` ("VPRS 948 · Outward Passengers to …") to PROV items and images,
 * which store only `flags.series_id`. One batched primary-key lookup for the distinct series on
 * the page; a missing series record or a lookup failure keeps the bare number. Mutates `records`.
 */
export function enrichProvSeriesLabels(records: ThinRecord[], lookup: (ids: string[]) => ThinRecord[]): void {
  const refs = new Map<ThinRecord, { recordId: string; label: string }>();
  for (const record of records) {
    if (record.source !== "prov" || record.id.startsWith("prov-series-") || !record.rich_metadata) continue;
    let flags: Record<string, unknown> | undefined;
    try {
      flags = (JSON.parse(record.rich_metadata) as RichMetadata).flags as Record<string, unknown> | undefined;
    } catch { // logging-exempt: malformed rich_metadata is surfaced by the audit's RICH_METADATA_MALFORMED code
      continue;
    }
    const ref = provSeriesRef(flags?.["series_id"]);
    if (ref) refs.set(record, ref);
  }
  if (refs.size === 0) return;

  const titles = new Map<string, string>();
  try {
    for (const series of lookup([...new Set([...refs.values()].map((r) => r.recordId))])) {
      const title = (JSON.parse(series.tiny_metadata) as { title?: unknown }).title;
      if (typeof title === "string" && title.trim()) {
        const t = title.trim();
        titles.set(series.id, t.length > SERIES_TITLE_MAX ? `${t.slice(0, SERIES_TITLE_MAX - 1).trimEnd()}…` : t);
      }
    }
  } catch (err) {
    log.warn("PROV series title lookup failed — showing the bare series number", errorData(err));
  }
  for (const [record, ref] of refs) {
    const title = titles.get(ref.recordId);
    (record as ThinRecord & { series_label?: string }).series_label = title ? `${ref.label} · ${title}` : ref.label;
  }
}

/** `tiny_metadata.title`, or null when absent or the JSON is malformed. Callers pick their own fallback. */
export function parseTinyMetadataTitle(tinyMetadata: string): string | null {
  try {
    const parsed = JSON.parse(tinyMetadata) as { title?: string };
    return parsed.title ?? null;
  } catch {
    // logging-exempt: query-time parse → the caller's fallback (graceful); assay tracks malformed records.
    return null;
  }
}
