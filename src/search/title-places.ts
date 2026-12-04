/**
 * Trove newspaper titles placed per title (entity hubs P1c, #991; D19, D23, D25, D27): each title's place of
 * publication (a P1b backbone id), a curated `reach` and an `audience`, from the committed
 * `reference-data/trove-titles/title-places.jsonl`. An article gets a `published_in` place by joining its
 * `trove_publication_id` here, never by a row of its own (D23), and published in never sets a place tier (D27).
 *
 * Two halves, both pure (no db, qdrant or sources import):
 * - the rules `scripts/build-title-places.ts` runs over the stored title rows' metadata (`title-place/1`,
 *   `title-reach/1`, the audience keywords and the curated merge), kept here so the tests reach them;
 * - the loader, with `loadGazetteer()`'s contract: memoised, never throws, a bad file or line turns `generation` to
 *   `'off'`. Nothing imports it yet: P2's record API and P2b's "Published here" role are the consumers.
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createLogger, errorData } from "../logger.js";
import { normaliseState } from "../lib/normalise.js";
import { tokens } from "./gazetteer.js";
import { ID_RE, resolveAlias, type PlaceBackbone } from "./place-backbone.js";

const log = createLogger("search:title-places");

export const PLACE_RULE = "title-place/2";
export const REACH_RULE = "title-reach/1";
// `national` / `overseas`: no Australian town by nature. `estimated`: a hand row's best guess, shown with a flag and never
// used by a hard filter (D16 amendment, Nathan 2026-11-23).
export const PLACE_SRCS = ["bracket", "title", "glam-workbench", "curated", "estimated", "national", "overseas", "none"] as const;
export const REACHES = ["national", "state-wide", "metropolitan-daily", "regional", "suburban", "local"] as const;
export type PlaceSrc = (typeof PLACE_SRCS)[number];
export type Reach = (typeof REACHES)[number];
const AUDIENCE_RE = /^(general|specialist:(religious|community|labour|sport|society|trade))$/;

export interface TitlePlace {
  publication_id: string; title: string; town: string | null; place_id: string | null; state: string | null;
  reach: Reach; audience: string; place_src: PlaceSrc; reach_src: "rule" | "curated";
}
/** One stored title row, as the build reads it (metadata only). */
export interface TitleInput {
  publication_id: string; publication: string; state: string | null; rich_state: string | null;
  issue_count: number | null; start_year: number | null; end_year: number | null;
}
/** A hand row (`curated.jsonl`): any field it carries wins over the rules. */
export interface CuratedRow {
  publication_id: string; place_id?: string; reach?: Reach; audience?: string; note: string;
  /** `estimated` (needs a place_id); `overseas` or `none` (no place_id: published abroad, or deliberately unplaced). */
  place_src?: "estimated" | "overseas" | "none";
}
export interface RuleContext {
  bb: PlaceBackbone;
  /** `stopnames.txt`, tokenised (`loadGazetteer().stopnames`). */
  stopnames: Set<string>;
  /** `bigtowns.txt` as backbone ids (`ucl-2021-<code>`). */
  bigTowns: Set<string>;
  /** GLAM Workbench title id → its distinct place names. */
  glam: Map<string, string[]>;
}

/** The capital-city UCLs: a title placed at one is a capital paper; anything else inside a Greater-capital GCCSA is suburban. */
export const CAPITAL_UCLS = new Set([
  "ucl-2021-101001", "ucl-2021-201001", "ucl-2021-301001", "ucl-2021-401001", "ucl-2021-501001", "ucl-2021-603001",
  "ucl-2021-703001", "ucl-2021-802001",
]);
/** National titles whose state field doesn't say so (`newspapers.md` § 4). */
const NATIONAL_IDS = new Set(["112"]); // The Australian Women's Weekly
/** Capital-city weeklies with country circulation (`newspapers.md` § 4); hand-assigned by title id. */
const STATE_WIDE_IDS = new Set([
  "621", "460", "319", // Weekly Times, The Australasian, Leader (Melbourne)
  "697", "698", "703", "52", // Sydney Mail (three runs), Australian Town and Country Journal
  "42", "101", "823", "291", // The Queenslander, Western Mail (Perth), Observer and The Chronicle (Adelaide)
]);
/** Masthead words that are also place names somewhere; they never place a title. */
const MASTHEAD_WORDS = new Set([
  "the", "and", "star", "times", "gazette", "southern cross", "herald", "mail", "argus", "age", "sun", "leader",
  "record", "standard", "guardian", "express", "news", "chronicle", "advertiser", "advocate", "observer", "courier",
  "mercury", "telegraph", "reporter", "journal", "spectator", "punch", "sentinel", "ensign", "echo", "post", "press",
  "independent", "banner", "examiner", "budget", "critic", "truth", "call", "free press", "tribune", "times and",
]);
const AUDIENCE_KEYWORDS: Array<[string, RegExp]> = [
  ["religious", /\b(catholic|church|methodist|presbyterian|baptist|anglican|wesleyan|christian|tablet|freeman'?s journal|war cry)\b/],
  ["community", /\b(jewish|hebrew|chinese|deutsche|german|italian|italiana|greek|aboriginal|abo call|dutch|irish)\b/],
  ["labour", /\b(labor|labour|worker'?s?|socialist|communist|union)\b/],
  ["sport", /\b(sporting|sportsman|sport|racing|turf|referee|football|cricket)\b/],
  ["society", /\b(punch|table talk|lorgnette|society)\b/],
  ["trade", /\b(stock and property|commercial|trade|pastoral|shipping gazette)\b/],
];

const isStateToken = (p: string) => p === "National" || normaliseState(p.replace(/\./g, "")).state !== null;

/** `The Argus (Melbourne, Vic. : 1848 - 1957)` → masthead + bracketed town; the last parenthetical is Trove's imprint. */
export function parseTitle(publication: string): { masthead: string; town: string | null } {
  const s = publication.trim();
  const open = s.lastIndexOf("(");
  if (open < 0) return { masthead: s, town: null };
  // The place part ends at the first ":" or digit ("Vic. 1849; …"); the second imprint ("Echuca, Vic. : Moama, NSW") is dropped.
  const parts = s.slice(open + 1).split(":")[0].replace(/\d.*$/, "").split(",").map((p) => p.trim()).filter(Boolean);
  const town = parts.length && !isStateToken(parts[0]) ? parts[0] : null;
  return { masthead: s.slice(0, open).trim(), town };
}

/**
 * A town name to ONE backbone id in the title's state: historical names (period-bound by the title's first year) and
 * today's names together; UCL preferred, then SAL. A stopname, no match or two same-kind matches → null, never a
 * guess.
 */
export function resolveTown(town: string, state: string | null, year: number | null, ctx: RuleContext, imprint = false): string | null {
  const k = tokens(town).join(" ");
  // Stopnames guard masthead words ("The Young Chronicle"); inside Trove's imprint "(Young, NSW : …)" the word is the town.
  if (!k || !state || (!imprint && ctx.stopnames.has(k))) return null;
  const inState = (ids: string[]) => [...new Set(ids)].filter((id) => {
    const u = ctx.bb.units.get(id);
    return u !== undefined && (u.kind === "ucl" || u.kind === "sal") && u.state === state;
  });
  const ids = inState([...resolveAlias(k, year === null ? {} : { year }, ctx.bb).map((m) => m.id), ...(ctx.bb.names.get(k) ?? [])]);
  const ucl = ids.filter((id) => id.startsWith("ucl-"));
  const pick = ucl.length ? ucl : ids;
  return pick.length === 1 ? pick[0] : null;
}

/** True when some n-gram names an in-state UCL/SAL, resolvable or not: the title rule's leftmost candidate. */
function namesAPlace(k: string, state: string, ctx: RuleContext): boolean {
  const hit = (id: string) => { const u = ctx.bb.units.get(id); return u?.state === state && (u.kind === "ucl" || u.kind === "sal"); };
  return (ctx.bb.names.get(k) ?? []).some(hit) || (ctx.bb.aliases.get(k) ?? []).some((a) => hit(a.id));
}

/** `title-place/1`: the bracketed town → a town in the masthead (only when the imprint names none) → the GLAM CSV. */
export function placeTitle(t: TitleInput, ctx: RuleContext): { place_id: string | null; place_src: PlaceSrc } {
  const { masthead, town } = parseTitle(t.publication);
  const none = { place_id: null, place_src: "none" as const };
  if (town) {
    // The imprint is authoritative, so a masthead name never overrides it ("Clarence and Richmond Examiner (Grafton)").
    const id = resolveTown(town, t.state, t.start_year, ctx, true) ?? resolveTown(town.split(/\s+(?:and|&)\s+/)[0], t.state, t.start_year, ctx, true);
    return id ? { place_id: id, place_src: "bracket" } : none;
  }
  if (t.state) {
    const toks = tokens(masthead);
    scan: for (let i = 0; i < toks.length; i++) {
      for (let n = Math.min(4, toks.length - i); n >= 1; n--) {
        const k = toks.slice(i, i + n).join(" ");
        if (k.length < 3 || MASTHEAD_WORDS.has(k) || ctx.stopnames.has(k) || !namesAPlace(k, t.state, ctx)) continue;
        const id = resolveTown(k, t.state, t.start_year, ctx);
        if (id) return { place_id: id, place_src: "title" };
        break scan; // the leftmost place name is ambiguous: fall through, never try the next name
      }
    }
  }
  const glam = ctx.glam.get(t.publication_id) ?? [];
  const id = glam.length === 1 ? resolveTown(glam[0], t.state, t.start_year, ctx) : null;
  return id ? { place_id: id, place_src: "glam-workbench" } : none;
}

/** Issues per year of the run (under-reads a gapped run; `newspapers.md` § 4). */
export const issuesPerYear = (t: TitleInput): number =>
  t.issue_count && t.start_year && t.end_year ? t.issue_count / (t.end_year - t.start_year + 1) : 0;

/** `title-reach/1`, in order: national · state-wide · metropolitan-daily · regional · suburban · local. */
export function reachOf(t: TitleInput, placeId: string | null, ctx: RuleContext): Reach {
  if (t.rich_state === "National" || NATIONAL_IDS.has(t.publication_id)) return "national";
  if (STATE_WIDE_IDS.has(t.publication_id)) return "state-wide";
  if (!placeId) return "local";
  const daily = issuesPerYear(t) >= 250;
  const capital = CAPITAL_UCLS.has(placeId);
  if (capital) return daily ? "metropolitan-daily" : "local";
  const up = ctx.bb.up.get(placeId) ?? []; // sorted: the dominant share first
  // A SAL counts as a big town through its dominant UCL ("Mildura" SAL in "Mildura - Buronga"), never through a capital.
  const ucl = up.find((s) => s.id.startsWith("ucl-"))?.id;
  if (daily || ctx.bigTowns.has(placeId) || (ucl && !CAPITAL_UCLS.has(ucl) && ctx.bigTowns.has(ucl))) return "regional";
  const gccsa = up.find((s) => s.id.startsWith("gccsa-"));
  return gccsa && /^gccsa-\d{4}-\dG/.test(gccsa.id) ? "suburban" : "local";
}

export function audienceOf(masthead: string): string {
  const m = masthead.toLowerCase();
  const hit = AUDIENCE_KEYWORDS.find(([, re]) => re.test(m));
  return hit ? `specialist:${hit[0]}` : "general";
}

/** One output row: the rules, then the hand row's fields on top (hand rows win). */
export function buildTitleRow(t: TitleInput, ctx: RuleContext, hand?: CuratedRow): TitlePlace {
  const ruled = placeTitle(t, ctx);
  const national = t.rich_state === "National" || NATIONAL_IDS.has(t.publication_id);
  const { place_id, place_src }: { place_id: string | null; place_src: PlaceSrc } =
    hand?.place_src === "overseas" || hand?.place_src === "none" ? { place_id: null, place_src: hand.place_src }
    : hand?.place_id ? { place_id: hand.place_id, place_src: hand.place_src ?? "curated" }
    : ruled.place_id === null && national ? { place_id: null, place_src: "national" }
    : ruled;
  return {
    publication_id: t.publication_id,
    title: t.publication,
    town: place_id ? (ctx.bb.units.get(place_id)?.name ?? null) : null,
    place_id,
    state: t.state,
    reach: hand?.reach ?? reachOf(t, place_id, ctx),
    audience: hand?.audience ?? audienceOf(parseTitle(t.publication).masthead),
    place_src,
    reach_src: hand?.reach ? "curated" : "rule",
  };
}

// --- the loader ---

export interface TitlePlaces { byId: Map<string, TitlePlace>; byPlace: Map<string, string[]>; skipped: number; generation: string }

const DEFAULT_PATH = fileURLToPath(new URL("../../reference-data/trove-titles/title-places.jsonl", import.meta.url));

function invalidRow(o: Partial<TitlePlace>): string | null {
  if (typeof o.publication_id !== "string" || !o.publication_id || typeof o.title !== "string") return "bad id or title";
  if (!(o.place_id === null || (typeof o.place_id === "string" && ID_RE.test(o.place_id)))) return "bad place_id";
  if (!REACHES.includes(o.reach as Reach) || !PLACE_SRCS.includes(o.place_src as PlaceSrc)) return "bad reach or place_src";
  if (typeof o.audience !== "string" || !AUDIENCE_RE.test(o.audience)) return "bad audience";
  return null;
}

/** Load the title file. Never throws: an unreadable file or any bad line sets `generation: 'off'`. */
export function loadTitlePlaces(path: string = DEFAULT_PATH): TitlePlaces {
  const tp: TitlePlaces = { byId: new Map(), byPlace: new Map(), skipped: 0, generation: "off" };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    log.error("Title places file unreadable — published-in off", { path, ...errorData(err) });
    return { ...tp, skipped: 1 };
  }
  text.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    let reason: string | null;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === "object" && !("publication_id" in o) && "rules" in o) return; // the header line
      reason = o && typeof o === "object" ? invalidRow(o) : "not an object";
      if (!reason) {
        tp.byId.set(o.publication_id, o);
        if (o.place_id) tp.byPlace.set(o.place_id, [...(tp.byPlace.get(o.place_id) ?? []), o.publication_id]);
      }
    } catch (err) {
      reason = `bad JSON: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (reason) {
      tp.skipped++;
      log.error("Title places line skipped", { line: i + 1, reason });
    }
  });
  if (tp.skipped === 0 && tp.byId.size) tp.generation = createHash("sha256").update(text).digest("hex").slice(0, 16);
  return tp;
}

let defaults: TitlePlaces | null = null;
const defaultTitlePlaces = (): TitlePlaces => (defaults ??= loadTitlePlaces());
/** The title file's generation, or `'off'`: P2b's cursor hash (a `placeRole=published` list follows the mappings). */
export const titlePlacesGeneration = (): string => defaultTitlePlaces().generation;

/** A title's row by `trove_publication_id`; null when unknown or the file is off. */
export const titlePlace = (publicationId: string, tp = defaultTitlePlaces()): TitlePlace | null =>
  tp.generation === "off" ? null : (tp.byId.get(publicationId) ?? null);

/**
 * The titles published at any of these place ids: P2b's "Published here" feeds them to the `publication=` filter, a
 * hard filter, so an `estimated` title is left out unless the caller asks (D16 amendment).
 */
export const titlesIn = (placeIds: string[], tp = defaultTitlePlaces(), opts: { includeEstimated?: boolean } = {}): string[] =>
  tp.generation === "off" ? [] : placeIds.flatMap((id) => tp.byPlace.get(id) ?? [])
    .filter((pid) => opts.includeEstimated || tp.byId.get(pid)?.place_src !== "estimated");
