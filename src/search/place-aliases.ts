/**
 * Place-name aliases (search-qa Phase 9, D12): the names a place is known by — Indigenous, dual and historical —
 * so a query using one name also reaches records filed under another (Narrm/Naarm ↔ Melbourne, Uluru ↔ Ayers Rock,
 * Sandhurst ↔ Bendigo). Additive both ways: the matched name always stays in the query; an alias only adds
 * retrieval legs (FTS alias legs + one vector reformulation per place).
 *
 * Data: `reference-data/place-aliases/place-aliases.jsonl` (provenance policy in its README). Loaded once, fail-open:
 * a malformed line is logged and skipped, an unreadable file logs and leaves expansion off — search never breaks.
 */
import { readFileSync } from "node:fs";
import { createLogger, errorData } from "../logger.js";

const log = createLogger("search:aliases");

export const ALIAS_STATUSES = ["gazetted-dual", "official-usage", "community-usage", "historical"] as const;
export type AliasStatus = (typeof ALIAS_STATUSES)[number];

export interface PlaceAliasName {
  name: string;
  kind: "indigenous" | "historical";
  language?: string;
  austlang?: string[];
  status: AliasStatus;
  /** Required for every non-historical name; `null` only on a `legacy_uncited` historical name. */
  authority_url: string | null;
  legacy_uncited?: boolean;
  spellings: string[];
}

export interface PlaceAliasEntry {
  /** The group key: the place's current English register name. Implies no precedence. */
  canonical: string;
  names: PlaceAliasName[];
  state: string | null;
  reviewed_at: string;
}

/** One matched place, as `_parsed.nameVariants` shows it. */
export interface NameVariant {
  /** The name as matched in the query (lowercase). */
  original: string;
  place: string;
  /** Every other name and spelling of the place, lowercase, canonical first then file order. */
  variants: string[];
  aliases: Array<{ name: string; status: AliasStatus }>;
}

/** FTS alias legs per matched place, and matched places that get legs / a vector reformulation. */
export const ALIAS_MAX_PER_PLACE = 3;
export const ALIAS_MAX_PLACES = 2;

/**
 * Names that never TRIGGER an expansion (#491) — each is also another place, a feature or a common surname
 * (Newtown NSW/Geelong, Fitzroy Crossing/River, Stuart Highway, Palmerston NT, Yuille). They still appear as
 * variants of an unambiguous name (Darwin → Palmerston).
 */
export const AMBIGUOUS_NAMES = new Set(["fitzroy", "newtown", "stuart", "palmerston", "yuille"]);
/** Phrases blanked before matching, so a name inside them never triggers ("charles darwin" is not Darwin). */
export const BLOCKING_PHRASES = [/\bcharles\s+darwin\b/gi];

const DEFAULT_PATH = new URL("../../reference-data/place-aliases/place-aliases.jsonl", import.meta.url);

const isStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/** Why a parsed line is not a valid entry, or null when it is. */
function invalidReason(e: unknown): string | null {
  const o = e as Partial<PlaceAliasEntry> | null;
  if (!o || typeof o !== "object") return "not an object";
  if (!isStr(o.canonical)) return "canonical missing";
  if (!isStr(o.reviewed_at)) return "reviewed_at missing";
  if (!Array.isArray(o.names) || o.names.length === 0) return "names empty";
  for (const n of o.names) {
    if (!n || !isStr(n.name)) return "name missing";
    if (n.kind !== "indigenous" && n.kind !== "historical") return `${n.name}: bad kind`;
    if (!ALIAS_STATUSES.includes(n.status)) return `${n.name}: bad status`;
    if (!Array.isArray(n.spellings) || !n.spellings.every(isStr)) return `${n.name}: bad spellings`;
    const cited = isStr(n.authority_url) && n.authority_url.startsWith("https://");
    const legacy = n.status === "historical" && n.authority_url === null && n.legacy_uncited === true;
    if (!cited && !legacy) return `${n.name}: no cited authority`;
  }
  return null;
}

/** Parse the JSONL text; a bad line is logged and skipped. Never throws. */
export function parseAliasFile(text: string): { entries: PlaceAliasEntry[]; skipped: number } {
  const entries: PlaceAliasEntry[] = [];
  let skipped = 0;
  text.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    let reason: string | null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
      reason = invalidReason(parsed);
    } catch (err) {
      reason = `bad JSON: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (reason) {
      skipped++;
      log.error("Place-alias line skipped", { line: i + 1, reason });
    } else {
      entries.push(parsed as PlaceAliasEntry);
    }
  });
  return { entries, skipped };
}

/** Load the alias file. Never throws: an unreadable file logs and returns no entries (expansion off). */
export function loadPlaceAliases(path: string | URL = DEFAULT_PATH): PlaceAliasEntry[] {
  try {
    return parseAliasFile(readFileSync(path, "utf8")).entries;
  } catch (err) {
    log.error("Place-alias file unreadable — name expansion off", { ...errorData(err) });
    return [];
  }
}

let defaults: PlaceAliasEntry[] | null = null;
const defaultEntries = (): PlaceAliasEntry[] => (defaults ??= loadPlaceAliases());

/** Every matchable name of a place, lowercase, canonical first, deduplicated. */
function groupTerms(e: PlaceAliasEntry): string[] {
  return [...new Set([e.canonical, ...e.names.flatMap((n) => [n.name, ...n.spellings])].map((t) => t.toLowerCase()))];
}

/** #1486: a name right after one of these is part of a longer place ("North Melbourne", "Mount Bendigo"). Not "st": "Collins St Melbourne" is a street. */
const COMPOUND_PREFIX = String.raw`(?<!\b(?:north|south|east|west|port|mount|mt)\.?\s+)`;

/** Whole-word, case-insensitive, whitespace-tolerant matcher for a name, never inside a compound place name. */
function termRegex(term: string, flags = "i"): RegExp {
  const body = term.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  return new RegExp(`${COMPOUND_PREFIX}\\b${body}\\b`, flags);
}

/** `text` with the whole-word `term` replaced by `alias` (first occurrence). */
export function swapTerm(text: string, term: string, alias: string): string {
  return text.replace(termRegex(term), alias);
}

/**
 * Every place named in the query, in query order. Longest names match first and consume their span, so
 * "Port Melbourne" is Port Melbourne, not Melbourne. A place matched twice is listed once.
 */
export function findNameVariants(query: string, entries: PlaceAliasEntry[] = defaultEntries()): NameVariant[] {
  let masked = BLOCKING_PHRASES.reduce((q, re) => q.replace(re, (m) => " ".repeat(m.length)), query);
  const terms = entries
    .flatMap((entry) => groupTerms(entry).map((term) => ({ term, entry })))
    .filter(({ term }) => !AMBIGUOUS_NAMES.has(term))
    .sort((a, b) => b.term.length - a.term.length);
  const hits: Array<{ index: number; term: string; entry: PlaceAliasEntry }> = [];
  for (const { term, entry } of terms) {
    const m = termRegex(term).exec(masked);
    if (!m) continue;
    masked = masked.slice(0, m.index) + " ".repeat(m[0].length) + masked.slice(m.index + m[0].length);
    if (!hits.some((h) => h.entry === entry)) hits.push({ index: m.index, term, entry });
  }
  return hits
    .sort((a, b) => a.index - b.index)
    .map(({ term, entry }) => ({
      original: term,
      place: entry.canonical,
      variants: groupTerms(entry).filter((t) => t !== term),
      aliases: entry.names.map((n) => ({ name: n.name, status: n.status })),
    }));
}

/**
 * The FTS alias legs: the lexical query with each matched place's name swapped for one alias — up to
 * {@link ALIAS_MAX_PER_PLACE} aliases for each of the first {@link ALIAS_MAX_PLACES} places.
 */
export function aliasLegQueries(lexicalQuery: string, nameVariants: NameVariant[]): string[] {
  const out = new Set<string>();
  for (const v of nameVariants.slice(0, ALIAS_MAX_PLACES)) {
    for (const alias of v.variants.slice(0, ALIAS_MAX_PER_PLACE)) {
      const q = swapTerm(lexicalQuery, v.original, alias);
      if (q !== lexicalQuery) out.add(q);
    }
  }
  return [...out];
}
