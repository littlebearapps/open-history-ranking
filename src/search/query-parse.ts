/**
 * Query Parser — Regex-based structured extraction
 *
 * Extracts dates, decades, centuries, and era references from natural
 * language queries. Zero-cost, instant, no LLM needed.
 *
 * Examples:
 *   "Melbourne photographs 1880s" → { yearFrom: 1880, yearTo: 1889 }
 *   "gold rush Bendigo 1850-1860" → { yearFrom: 1850, yearTo: 1860 }
 *   "19th century railways" → { yearFrom: 1800, yearTo: 1899 }
 *   "post-war immigration" → { yearFrom: 1945, yearTo: 1960 }
 */

import { createLogger } from "../logger.js";
import { detectFormatIntent, detectSourceHints } from "./names.js";
import { findNameVariants, swapTerm, ALIAS_MAX_PLACES, type NameVariant } from "./place-aliases.js";
import type { QueryClass } from "./types.js";

const log = createLogger("search:parse");

// =============================================================================
// Types
// =============================================================================

export interface ParsedQuery {
  /** Original query text */
  original: string;
  /** Query with the matched date token removed — INCLUDING era words (`gold rush`) */
  cleanedQuery: string;
  /**
   * What the FTS5 leg receives (#288): the query minus the NUMERIC date token the
   * parser consumed (`1850s`, `1850-1860`, `19th century`, `in 1854`). Era words
   * stay — they are lexical content. Falls back to the original when the date
   * token was the whole query.
   */
  lexicalQuery: string;
  /** Extracted date range */
  yearFrom?: number;
  yearTo?: number;
  /** Detected format intent (image, text, object, av, place) */
  formatIntent?: string;
  /** Source hints detected from keywords */
  sourceHints: string[];
  /** Places named in the query, with every alias and its status (search-qa Phase 9) */
  nameVariants: NameVariant[];
  /** The query, then one rewrite per matched place (its top alias), for the vector leg */
  reformulations: string[];
  /** Whether the query looks like a known-item/catalogue lookup */
  isLexicalExact: boolean;
  /**
   * #380: a PROV series number named in the query, canonicalised to the stored
   * `flags.series_id` form (`VPRS 1189` / `vprs1189` / `VPRS 01189` → `VPRS1189`).
   */
  provSeries?: string;
  /**
   * prov-unit-seek D5: the unit of `provSeries` (`VPRS 937 unit 12` → `12`; `VPRS 937/P0/12` → `12.P0`), zeros stripped,
   * so `${provSeries}.${provUnit}` is the stored `catalogue_ref` prefix. `VPRS 937/P0, 12` (a record ID) never sets it.
   */
  provUnit?: string;
  /**
   * #388: an NMA object identifier (`1988.0094.0018`) or a VHD VHR number (`VHR H0951` → `H0951`)
   * named in the query, in the stored `catalogue_ref` form, with the one source it can belong to.
   */
  catalogueRef?: { source: "nma" | "vhd"; ref: string };
  /** search-eval 2b-1 (#989): `queryClass()`; the engine may lift `descriptive` to `known-item` after its FTS leg. */
  queryClass: QueryClass;
}

// =============================================================================
// Date Extraction Patterns
// =============================================================================

const PATTERNS = {
  /** Explicit year range: "1850-1860", "1850 to 1860", "1850 until 1860" (#610) */
  yearRange: /\b(\d{4})\s*(?:until|till|up\s+to|through|[-–—to]+)\s*(\d{4})\b/i,

  /**
   * Open-ended range (#610): "before 1900", "pre-1900s", "prior to 1850", "until 1901" → yearTo;
   * "after 1950", "post–1945", "since the 1880s" → yearFrom; one of each → a closed range. Checked
   * after a closed range. "from" is deliberately absent: "photos from 1900" means OF 1900, and
   * "post-war" has no digits so it stays the era.
   */
  openBefore: /\b(before|pre|prior\s+to|until|till|up\s+to)[\s\-–—]*(?:the\s+)?(\d{3}0s|\d{4})\b/gi,
  // "post" only when the year is attached ("post-1945", "post1945") — "Cairns Post 1910" is a masthead.
  openAfter: /\b(after|since|post(?=[-–—\d]))[\s\-–—]*(?:the\s+)?(\d{3}0s|\d{4})\b/gi,

  /** Decade: "1880s", "the 1920s" */
  decade: /\b(?:the\s+)?(\d{3})0s\b/i,

  /** Single year: "1901", "in 1854" */
  singleYear: /\b(?:in\s+)?(\d{4})\b/,

  /** Century: "19th century", "18th century" */
  century: /\b(\d{1,2})(?:st|nd|rd|th)\s+century\b/i,

  /** Era keywords */
  eras: new Map<RegExp, { yearFrom: number; yearTo: number }>([
    [/\bcolonial\b/i, { yearFrom: 1788, yearTo: 1901 }],
    [/\bgold\s*rush\b/i, { yearFrom: 1851, yearTo: 1870 }],
    [/\bfederation\b/i, { yearFrom: 1895, yearTo: 1910 }],
    [/\bgreat\s*war\b|\bwwi\b|\bww[- ]?1\b|\bworld\s*war\s*(?:one|1|i)\b/i, { yearFrom: 1914, yearTo: 1918 }],
    [/\bwwii\b|\bww[- ]?2\b|\bworld\s*war\s*(?:two|2|ii)\b|\bsecond\s*world\s*war\b/i, { yearFrom: 1939, yearTo: 1945 }],
    [/\bpost[- ]?war\b/i, { yearFrom: 1945, yearTo: 1960 }],
    [/\bdepression\b/i, { yearFrom: 1929, yearTo: 1939 }],
    [/\bvictorian\s+era\b/i, { yearFrom: 1837, yearTo: 1901 }],
    [/\bedwardian\b/i, { yearFrom: 1901, yearTo: 1910 }],
    [/\bconvict\s+era\b|\bconvict\s+period\b/i, { yearFrom: 1788, yearTo: 1868 }],
  ]),

  /**
   * Event days (#398): one-day events whose name implies the year. Checked AFTER a
   * single year, because they are commemorated yearly — "Armistice Day 1930" means 1930.
   */
  eventDays: new Map<RegExp, { yearFrom: number; yearTo: number }>([
    [/\bv[- ]?[ejp][- ]?day\b/i, { yearFrom: 1945, yearTo: 1945 }],
    [/\barmistice\s+day\b/i, { yearFrom: 1918, yearTo: 1918 }],
  ]),
};

// =============================================================================
// Quoted phrases (#292 item 3)
// =============================================================================

/** Double-quote delimiters: ASCII `"` and the curly pair, all one UTF-16 unit (indices are shared). */
const QUOTE_CHARS = /["\u201C\u201D]/g;

/**
 * The balanced quote spans of `query`, as `[open, close]` indices of the delimiters. Quotes pair
 * left to right; an odd last one stays unpaired (a plain separator). Shared by the FTS sanitiser
 * (`ftsTokens`) and `lexicalQuery`'s date guard, so both read the same boundaries.
 */
export function quoteSpans(query: string): Array<[number, number]> {
  const at = [...query.matchAll(QUOTE_CHARS)].map((m) => m.index!);
  const spans: Array<[number, number]> = [];
  for (let i = 0; i + 1 < at.length; i += 2) spans.push([at[i], at[i + 1]]);
  return spans;
}

// =============================================================================
// Date Extraction
// =============================================================================

/** A year a historical archive query plausibly means (shared by every numeric date rule). */
function isPlausibleYear(year: number): boolean {
  return year >= 1600 && year <= 2030;
}

/**
 * The first plausible open-ended bound (#610). `1900` spans one year, `1880s` ten, `1800s` a century;
 * "before/pre/prior to" end before the span, "until/till/up to" end with it, "after/post" start after
 * it, "since" starts with it. Scans past an implausible number ("up to 2500 records before 1900").
 */
function openBound(query: string, pattern: RegExp, side: "to" | "from"): { year: number; match: RegExpMatchArray } | undefined {
  for (const match of query.matchAll(pattern)) {
    const token = match[2];
    const start = parseInt(token, 10);
    const width = !token.endsWith("s") ? 1 : start % 100 === 0 ? 100 : 10;
    if (!isPlausibleYear(start)) continue;
    const word = match[1].toLowerCase();
    const year =
      side === "to"
        ? /^(until|till|up\s+to)$/.test(word) ? start + width - 1 : start - 1
        : word === "since" ? start : start + width;
    return { year, match };
  }
  return undefined;
}

type DateTokenKind = "range" | "open" | "decade" | "century" | "era" | "year";

function extractDates(
  query: string,
): { yearFrom?: number; yearTo?: number; matched?: string | string[]; index?: number; kind?: DateTokenKind } {
  // Try patterns in order of specificity

  // 1. Explicit year range
  const rangeMatch = query.match(PATTERNS.yearRange);
  if (rangeMatch) {
    return {
      yearFrom: parseInt(rangeMatch[1], 10),
      yearTo: parseInt(rangeMatch[2], 10),
      matched: rangeMatch[0],
      index: rangeMatch.index,
      kind: "range",
    };
  }

  // 1b. Open-ended bounds (#610) — "after 1850 before 1900" combines into one range;
  // "before and after 1900" means around 1900, so it falls through to the single year.
  const aroundYear = /\bbefore\s+and\s+after\b/i.test(query);
  const to = aroundYear ? undefined : openBound(query, PATTERNS.openBefore, "to");
  const from = aroundYear ? undefined : openBound(query, PATTERNS.openAfter, "from");
  if (to || from) {
    const first = [to, from].filter((b) => b !== undefined).sort((a, b) => a!.match.index! - b!.match.index!)[0]!;
    return {
      yearFrom: from?.year,
      yearTo: to?.year,
      matched: [to?.match[0], from?.match[0]].filter((m): m is string => m !== undefined),
      index: first.match.index,
      kind: "open",
    };
  }

  // 2. Decade
  const decadeMatch = query.match(PATTERNS.decade);
  if (decadeMatch) {
    const decadeStart = parseInt(decadeMatch[1], 10) * 10;
    // "the 1800s" means the century in ordinary English (#288) — an `NN00s`
    // token spans NN00–NN99, not the first decade.
    const isCentury = decadeStart % 100 === 0;
    return {
      yearFrom: decadeStart,
      yearTo: decadeStart + (isCentury ? 99 : 9),
      matched: decadeMatch[0],
      index: decadeMatch.index,
      kind: isCentury ? "century" : "decade",
    };
  }

  // 3. Century
  const centuryMatch = query.match(PATTERNS.century);
  if (centuryMatch) {
    const centuryNum = parseInt(centuryMatch[1], 10);
    return {
      yearFrom: (centuryNum - 1) * 100,
      yearTo: centuryNum * 100 - 1,
      matched: centuryMatch[0],
      index: centuryMatch.index,
      kind: "century",
    };
  }

  // 4. Era keywords
  for (const [pattern, dates] of PATTERNS.eras) {
    const eraMatch = query.match(pattern);
    if (eraMatch) {
      return { ...dates, matched: eraMatch[0], index: eraMatch.index, kind: "era" };
    }
  }

  // 5. Single year (least specific — use as approximate range ±5)
  const yearMatch = query.match(PATTERNS.singleYear);
  if (yearMatch) {
    const year = parseInt(yearMatch[1], 10);
    if (isPlausibleYear(year)) {
      return {
        yearFrom: year,
        yearTo: year,
        matched: yearMatch[0],
      index: yearMatch.index,
        kind: "year",
      };
    }
  }

  // 6. Event days — after a single year (see PATTERNS.eventDays)
  for (const [pattern, dates] of PATTERNS.eventDays) {
    const eventMatch = query.match(pattern);
    if (eventMatch) {
      return { ...dates, matched: eventMatch[0], index: eventMatch.index, kind: "era" };
    }
  }

  return {};
}

// =============================================================================
// Query Cleaning
// =============================================================================

const WHOLE_QUOTE = /^"[^"]{3,}"$/;

/** Patterns indicating a known-item/catalogue lookup — not exploratory. */
const LEXICAL_EXACT_PATTERNS = [
  /^VPRS\s*\d+/i,              // PROV series: "VPRS 1189"
  /^V[HR]\s*[HBS]?\d{4}/i,     // VHD heritage: "VH B1234"
  /^VHR\s*H\s*\d{1,4}\b/i,      // VHR number, the form extractCatalogueRef reads: "VHR H0951", "vhr h951" (#600)
  /^R\d{4,}/i,                  // NMA registration: "R12345"
  /^\d{4}\.(0\d{3}(\.\d{1,5})*|\d{4}(\.\d{1,5})+)(\.[A-Za-z]\d?)?$/, // NMA object identifier "1988.0094.0018" (#388; lettered part #539), not "1850.1860"
  WHOLE_QUOTE,                 // Quoted exact phrase
];

function isLexicalExactQuery(query: string): boolean {
  return LEXICAL_EXACT_PATTERNS.some((p) => p.test(query.trim()));
}

/**
 * search-eval 2b-1 (#989, D18): `id` (an identifier pattern other than the whole-query quote, or a series / catalogue
 * ref anywhere) · `quoted` (any balanced `"…"` phrase, #292) · else `descriptive`. `known-item` is the engine's call.
 */
export function queryClass(query: string): Exclude<QueryClass, "known-item"> {
  const q = query.trim();
  if (LEXICAL_EXACT_PATTERNS.some((p) => p !== WHOLE_QUOTE && p.test(q)) || extractProvSeries(query) || extractCatalogueRef(query)) return "id";
  return quoteSpans(query).length > 0 ? "quoted" : "descriptive";
}

/** D18 F4: `title` holds every query word of > 2 chars (applyBoosts' split); a query with no such word never covers. */
export function coversTitle(query: string, title: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  const t = title.toLowerCase();
  return words.length > 0 && words.every((w) => t.includes(w));
}

/** #380 — the series number in `VPRS 1189`, anywhere in the query, as `VPRS1189`. */
export function extractProvSeries(query: string): string | undefined {
  const m = /\bVPRS\s*0*(\d{1,6})\b/i.exec(query);
  return m ? `VPRS${m[1]}` : undefined;
}

/** prov-unit-seek D5 — `VPRS <n>[/P<c>][,] unit <u>` or `VPRS <n>/P<c>/<u>`, for the series `extractProvSeries` reads. */
export function extractProvUnit(query: string): string | undefined {
  const m =
    /\bVPRS\s*0*(\d{1,6})\s*\/\s*P\s*0*(\d{1,4})\s*\/\s*0*(\d{1,6})\b/i.exec(query) ??
    /\bVPRS\s*0*(\d{1,6})(?:\s*\/\s*P\s*0*(\d{1,4}))?\s*,?\s*unit\s+0*(\d{1,6})\b/i.exec(query);
  if (!m || `VPRS${m[1]}` !== extractProvSeries(query)) return undefined;
  return m[2] === undefined ? m[3] : `${m[3]}.P${m[2]}`;
}

/**
 * #388 — a catalogue identifier anywhere in the query: `VHR H0951` / `VHR H951` → vhd `H0951`;
 * a dotted NMA identifier `1988.0094.0018` (≥ two 4-digit groups, optionally a lettered part `.A`) → nma. A bare `H0951` is not
 * taken (too easily a word); a year range like `1850.1860` is not an identifier (needs 4+4 digits
 * AND at least one more group, or a zero-padded second group).
 */
export function extractCatalogueRef(query: string): { source: "nma" | "vhd"; ref: string } | undefined {
  const vhr = /\bVHR\s*H\s*0*(\d{1,4})\b/i.exec(query);
  if (vhr) return { source: "vhd", ref: `H${vhr[1].padStart(4, "0")}` };
  // #539: an optional lettered part (`….002.A`) is upper-cased, as `catalogue_ref` stores it.
  const nma = /(?<![\d.])(\d{4}\.\d{4}(?:\.\d{1,5})*)(?:(\.[A-Za-z]\d?)(?![\w.])|(?![\d.]))/.exec(query);
  if (nma && (nma[1].split(".").length >= 3 || /^\d{4}\.0/.test(nma[1]))) {
    return { source: "nma", ref: nma[1] + (nma[2]?.toUpperCase() ?? "") };
  }
  return undefined;
}

/** Remove extracted date tokens from query to get a cleaner search string */
function cleanQuery(query: string, matched?: string | string[]): string {
  if (!matched) return query;
  const tokens = typeof matched === "string" ? [matched] : matched;
  return tokens.reduce((q, t) => q.replace(t, ""), query).replace(/\s+/g, " ").trim();
}

// =============================================================================
// Reformulation Generation
// =============================================================================

/**
 * The vector leg's queries: the original first, then — for each of the first {@link ALIAS_MAX_PLACES} matched
 * places — the query with that place's name swapped for its top alias.
 */
function generateReformulations(query: string, nameVariants: NameVariant[]): string[] {
  const lower = query.toLowerCase();
  const rewrites = nameVariants
    .slice(0, ALIAS_MAX_PLACES)
    .map((v) => swapTerm(lower, v.original, v.variants[0] ?? v.original))
    .filter((q) => q !== lower);
  return [...new Set([query, ...rewrites])];
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Parse a search query to extract structured signals.
 *
 * Zero-cost, instant, pure regex — no LLM needed.
 */
export function parseQuery(query: string): ParsedQuery {
  const words = query.split(/\s+/).filter((w) => w.length > 0);

  // Extract dates
  const dates = extractDates(query);
  const cleanedQuery = cleanQuery(query, dates.matched);
  // #288: an era keyword is lexical content; only a numeric date token leaves the MATCH.
  // #292 item 3: a date INSIDE a quoted phrase is part of the phrase and stays.
  const dateInPhrase =
    dates.index !== undefined &&
    quoteSpans(query).some(([open, close]) => dates.index! > open && dates.index! < close);
  const lexicalQuery =
    (dates.kind && dates.kind !== "era" && !dateInPhrase ? cleanQuery(query, dates.matched) : query) || query;

  // Detect format intent
  const formatIntent = detectFormatIntent(words);

  // Detect source hints
  const sourceHints = detectSourceHints(query);

  // Find place names (historical, Indigenous, dual)
  const nameVariants = findNameVariants(query);

  // Generate reformulations
  const reformulations = generateReformulations(query, nameVariants);

  const parsed: ParsedQuery = {
    original: query,
    cleanedQuery,
    lexicalQuery,
    yearFrom: dates.yearFrom,
    yearTo: dates.yearTo,
    formatIntent,
    sourceHints,
    nameVariants,
    reformulations,
    isLexicalExact: isLexicalExactQuery(query),
    provSeries: extractProvSeries(query),
    provUnit: extractProvUnit(query),
    catalogueRef: extractCatalogueRef(query),
    queryClass: queryClass(query),
  };

  if (nameVariants.length > 0 || dates.yearFrom !== undefined || formatIntent) {
    log.debug("Query parsed", {
      query: query.slice(0, 80),
      yearFrom: dates.yearFrom,
      yearTo: dates.yearTo,
      formatIntent,
      sourceHints,
      nameVariants: nameVariants.length,
      reformulations: reformulations.length,
    });
  }

  return parsed;
}
