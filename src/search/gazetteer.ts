/**
 * Query-side gazetteer (#987): resolve a town or suburb named in the query to one place with a bbox, from the ABS
 * ASGS Ed. 3 SAL + UCL file (`reference-data/gazetteer/`, CC BY 4.0). Pure apart from one fail-open load, mirroring
 * `place-aliases.ts`: a bad line is logged and skipped, an unreadable file logs and turns resolution off.
 *
 * Rules (decisions D3–D5): whole-word n-grams, longest first, each match masking its span; blocking phrases and
 * `stopnames.txt` never trigger; state words never resolve but narrow an adjacent match; a UCL and a SAL are one
 * place only when the UCL bbox contains the SAL centre; resolve only when exactly one distinct place remains;
 * `AMBIGUOUS_NAMES` and ACT suburbs (named after people: Curtin, Cook, Mawson) need a state cue; a ship's name
 * ("HMAS Sydney") never resolves; a bare one-word place needs a state cue or the alias register unless it is a UCL in
 * `bigtowns.txt` (D11: ABS SOSR band ≥ 20,000, minus named exclusions — smaller towns are often also given names or
 * common words: Don, Sale, Miles); a match right after an honorific or a given name is a surname and never resolves
 * (P1d: "Lord Melbourne", "Duke of Newcastle", "Sir Thomas Brisbane"); P1e (policy v5) also skips a place beside a
 * foreign country or a club word, a big town used as a given name before a surname and a person word, and a multi-word
 * place made of everyday words written lowercase with no state cue; an ambiguous co-match doesn't block a resolved one;
 * an alias resolves through its canonical + state, and an explicit `state=` wins.
 * P1: nothing imports this yet — the engine wiring is P2.
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger, errorData } from "../logger.js";
import { AU_STATE_CODES, normaliseState } from "../lib/normalise.js";
import { AMBIGUOUS_NAMES, BLOCKING_PHRASES, parseAliasFile, type NameVariant } from "./place-aliases.js";
import type { GeoPlaceResult } from "./types.js";

const log = createLogger("search:gazetteer");

/** Bump by hand when a matching rule changes, so the P2 cursor/cache hash moves with it (D7). */
export const RESOLVER_POLICY_VERSION = 5;
/** D4 starting points (asked at the P1 → P2 gate); they move into `RANKING_CONSTANTS` in P2. */
export const GAZETTEER_MIN_RADIUS_KM = 5;
export const GAZETTEER_MAX_RADIUS_KM = 50;
const MAX_NGRAM = 4;
const SHIP_PREFIXES = new Set(["hmas", "hms", "hmat", "ss"]);
/** A twin-town part that is only a direction ("Bonny Hills - West") is not a place of its own. */
const COMPASS = new Set(["north", "south", "east", "west"]);
/** P1d: a place right after one of these ("Lord Melbourne", "Duke of Newcastle") names a person, not the place. */
const HONORIFICS = new Set([
  "lord", "lady", "sir", "dame", "duke", "duchess", "earl", "countess", "marquess", "marquis", "marchioness", "viscount",
  "viscountess", "baron", "baroness", "king", "queen", "prince", "princess",
]);
/**
 * P1d: a place right after a given name ("Sir Thomas Brisbane", "Keith Murdoch") is a surname. Common English given
 * names of colonial and early-20th-century Australia, hand-listed before the fourth accept/ set and never tuned on an
 * accept set. Left out: names that are also a big town or alias (Sydney, Adelaide), so "Sydney Melbourne" stays two
 * places, and names that are common words (Rose, May, Grace, Glen, Bill, Mark).
 */
const GIVEN_NAMES = new Set([
  "john", "william", "james", "thomas", "george", "charles", "henry", "joseph", "robert", "edward", "arthur", "frederick",
  "albert", "alfred", "walter", "harry", "ernest", "francis", "richard", "david", "samuel", "peter", "michael",
  "patrick", "daniel", "hugh", "alexander", "andrew", "edwin", "herbert", "sidney", "frank", "leslie", "percy",
  "harold", "reginald", "norman", "douglas", "kenneth", "ronald", "donald", "keith", "allan", "alan", "ian", "bruce",
  "colin", "raymond", "lawrence", "matthew", "benjamin", "isaac", "stephen", "philip", "timothy", "christopher",
  "anthony", "horace", "cecil", "clarence", "roy", "victor", "wilfred", "bertram", "archibald", "angus", "duncan",
  "malcolm", "neil", "gordon", "lachlan", "hamish", "ross", "edmund", "oliver", "nicholas", "ralph", "jack", "tom",
  "ben", "sam", "fred", "alf", "bert", "ted", "jim", "joe", "mick", "ned", "charlie",
  "mary", "elizabeth", "margaret", "sarah", "ann", "anne", "annie", "jane", "emily", "emma", "ellen", "eliza",
  "catherine", "agnes", "alice", "edith", "florence", "ada", "ethel", "elsie", "lilian", "doris", "dorothy", "jean",
  "joan", "betty", "nellie", "louisa", "martha", "caroline", "charlotte", "harriet", "susan", "isabella", "jessie",
  "clara", "ruth", "helen", "kathleen", "gladys", "mabel", "maud", "hilda", "beatrice", "amy", "lucy", "julia",
  "frances", "marion", "marjorie", "muriel", "winifred", "vera", "nancy", "phyllis", "eileen", "irene", "evelyn",
  "edna", "bridget", "hannah", "esther", "rebecca", "rachel", "janet", "christina", "georgina", "henrietta", "matilda",
  // P1e: more common English given names, hand-listed under the same exclusions (no big town, alias or common word);
  // Felix and Olga are alias names, so they stay off.
  "stanley", "leonard", "lionel", "harvey", "howard", "eric", "maurice", "cyril", "claude", "gilbert", "wallace",
  "roland", "rupert", "vernon", "clifford", "arnold", "bernard", "cuthbert", "ambrose", "augustus", "oscar", "edgar",
  "eugene", "gerald", "geoffrey", "godfrey", "gregory", "horatio", "humphrey", "ivan", "jacob", "jonathan", "julian",
  "laurence", "leopold", "lewis", "louis", "luke", "mervyn", "montague", "nathaniel", "nigel", "noel", "owen",
  "randolph", "reuben", "rodney", "rowland", "rufus", "russell", "septimus", "silas", "simon", "solomon", "theodore",
  "tobias", "trevor", "vincent", "warren", "aubrey", "alec", "cedric", "clement", "conrad", "cornelius", "dudley",
  "elijah", "ellis", "enoch", "hector", "hubert", "jeremiah", "jerome", "josiah", "lancelot", "lucas", "marcus",
  "martin", "maxwell", "morris", "mortimer", "neville", "oswald", "percival", "roderick", "roger", "seymour",
  "sebastian", "terence", "wilfrid", "winston", "zachary", "alastair", "alistair", "brendan", "callum", "declan",
  "dermot", "desmond", "eamon", "ewan", "fergus", "gavin", "graham", "iain", "kieran", "liam", "niall", "rory",
  "seamus", "sean", "barry", "dennis", "derek", "gary", "graeme", "glenn", "jeffrey", "kevin", "terry", "wayne",
  "warwick", "clive", "lindsay",
  "adela", "adeline", "agatha", "alma", "amelia", "barbara", "beryl", "bessie", "blanche", "cecilia", "constance",
  "cora", "cynthia", "daphne", "deborah", "delia", "dora", "dulcie", "eleanor", "enid", "eva", "freda", "gertrude",
  "gwendoline", "gwen", "hester", "ida", "imogen", "isobel", "jemima", "jessica", "josephine", "judith", "kate",
  "katherine", "kitty", "laura", "lavinia", "lena", "lillian", "lois", "louise", "lydia", "madeleine", "maggie",
  "marian", "maria", "marie", "maureen", "mavis", "millicent", "minnie", "miriam", "mona", "nora", "norah", "olivia",
  "pamela", "patricia", "pauline", "peggy", "priscilla", "rhoda", "rosa", "rosalind", "sophia", "sophie", "stella",
  "sybil", "sylvia", "thelma", "theresa", "una", "ursula", "veronica", "zoe", "lorna", "shirley", "audrey", "brenda",
  "claire", "diana", "elaine", "jacqueline", "joyce", "judy", "linda", "lynette", "maxine", "moira", "norma", "rita",
  "sandra", "valerie", "wendy", "yvonne", "beatrix", "myra", "nina",
]);
/**
 * P1e: a namesake abroad or a team. A place right beside a foreign country, US state or Canadian province ("Albany New
 * York", "Perth Scotland"), "upon" ("Newcastle upon Tyne") or a club word ("Newcastle United") is not the Australian
 * place. Left out: names that are also Australian places (Texas, Virginia, Wellington, Toronto, Wales), and foreign
 * cities, because a city beside an Australian city is usually a route ("Sydney London air race").
 */
const FOREIGN_OR_CLUB = new Set([
  "england", "scotland", "ireland", "britain", "uk", "usa", "america", "canada", "new zealand", "india", "africa",
  "france", "germany", "italy", "china", "japan", "jamaica", "bermuda", "upon",
  "new york", "new jersey", "new hampshire", "california", "colorado", "ohio", "florida", "oregon", "georgia",
  "washington", "carolina", "pennsylvania", "massachusetts", "michigan", "illinois", "connecticut", "tennessee",
  "louisiana", "ontario", "quebec", "nova scotia", "british columbia", "manitoba",
  "united", "rovers", "wanderers", "athletic", "fc", "afc", "city fc", "hotspur",
]);
/**
 * P1e: big towns that are also given names. At the start of a query and followed by a capitalised surname-shaped word
 * plus a word that names a person's role or work ("Sydney Whitcombe watercolour painter"), they are a person. A
 * capitalised word alone can't tell a surname from a landmark ("Perth Mint"), so the person word is required.
 */
const GIVEN_NAME_TOWNS = new Set(["sydney", "adelaide", "darwin", "hobart", "perth", "albany"]);
/** Words that continue a town into a part of it ("Sydney Harbour", "Hobart Town"), never a surname. */
const PLACE_CONTINUATIONS = new Set([
  "harbour", "harbor", "street", "road", "river", "bay", "cove", "park", "beach", "north", "south", "east", "west",
  "cbd", "city", "region", "suburbs", "gaol", "jail", "town", "hall", "hills", "heads", "airport", "oval", "mint",
  "opera", "botanic", "observatory", "university", "hospital", "zoo", "museum", "gallery", "cathedral", "station",
  "railway", "cup",
]);
/** A person's role or work: the person cue for GIVEN_NAME_TOWNS. Archive formats (letters, diary, papers) are left out. */
const PERSON_CUES = new Set([
  "painter", "painting", "paintings", "artist", "drawings", "sketches", "watercolour", "watercolours", "portrait",
  "portraits", "poet", "poem", "poems", "poetry", "novelist", "novel", "author", "writer", "biography", "autobiography",
  "memoir", "obituary", "botanist", "naturalist", "explorer", "surveyor", "architect", "engraver", "illustrator",
  "sculptor", "actor", "actress", "singer", "soprano", "composer", "cricketer", "footballer", "boxer", "aviator",
  "politician", "born", "died",
]);
/**
 * P1e: everyday English words. A multi-word place made only of these ("Tin Whistle", "Home Rule", "Four Corners",
 * "The Entrance"), written lowercase with no state cue, is a phrase. Landform words (hill, creek, bay, beach, mount,
 * river, …) are left out, because "box hill" or "swan hill" reads as a place even in lowercase.
 */
const EVERYDAY_WORDS = new Set([
  "the", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "twenty", "hundred", "first",
  "half", "double", "number", "black", "white", "red", "green", "blue", "yellow", "brown", "grey", "golden", "silver",
  "pink", "old", "new", "big", "little", "small", "great", "long", "short", "high", "low", "deep", "dry", "wet", "cold",
  "hot", "warm", "sunny", "dark", "pretty", "good", "bad", "happy", "jolly", "gentle", "lucky", "lonely", "broken",
  "burnt", "crooked", "hidden", "running", "true", "free", "fine", "fair", "rich", "poor", "wild", "lazy", "quiet",
  "sweet", "salt", "fresh", "rough", "round", "square", "never", "home", "worlds", "end", "rule", "chance", "risk",
  "hope", "luck", "rest", "retreat", "paradise", "heaven", "devils", "angel", "kings", "queens", "bishops",
  "diggers", "miners", "soldiers", "angle", "strip", "sunset", "sunrise", "star", "moon", "sky", "wind", "rain",
  "snow", "frost", "fire", "smoke", "tea", "coffee", "sugar", "honey", "lemon", "apple", "cherry", "plum", "cabbage",
  "potato", "bean", "rice", "bread", "butter", "milk", "cheese", "egg", "wine", "beer", "rum", "marble", "iron",
  "copper", "tin", "steel", "glass", "stone", "brick", "timber", "gold", "coal", "diamond", "pearl", "coral",
  "cotton", "wool", "silk", "paper", "oil", "ash", "table", "chair", "bed", "door", "window", "house", "kitchen",
  "garden", "gardens", "yard", "yards", "farm", "mill", "road", "roads", "corner", "corners", "ways", "cross", "bar",
  "counter", "pan", "pot", "kettle", "whistle", "cup", "plate", "bowl", "box", "bag", "bell", "clock", "nest", "nose",
  "eye", "heart", "hand", "top", "tops", "tree", "trees", "pine", "oak", "oaks", "willow", "rose", "lily", "fern",
  "grass", "flower", "leaf", "seed", "pigeon", "crows", "hawks", "eagle", "swan", "duck", "emu", "kangaroo", "horse",
  "cow", "dog", "cat", "fish", "rabbit", "possum", "snake", "frog", "bee", "bull", "lion", "fox", "lead", "diggings",
  "camp", "place", "desert", "ground", "grounds", "barren", "gate", "market", "bank", "jetty", "entrance", "frying",
  "launching",
]);

type Bbox = [number, number, number, number];
export interface GazetteerEntry { id: string; name: string; state: string; kind: "ucl" | "sal"; bbox: Bbox }
export interface Gazetteer {
  byName: Map<string, GazetteerEntry[]>;
  stopnames: Set<string>;
  /** D11: UCL ids that resolve as a bare one-word name. */
  bigTowns: Set<string>;
  /** Alias canonical (tokenised) → its state, for the D5 bridge. */
  aliasState: Map<string, string | null>;
  entries: number;
  skipped: number;
  generation: string;
}

const DEFAULT_DIR = fileURLToPath(new URL("../../reference-data/gazetteer/", import.meta.url));
const DEFAULT_ALIASES = new URL("../../reference-data/place-aliases/place-aliases.jsonl", import.meta.url);
const NONE: GeoPlaceResult = { status: "none" };
const STATES = new Set<string>(AU_STATE_CODES);

/** Lowercase word tokens; apostrophes vanish and every other non-alphanumeric splits ("Ku-ring-gai" → ku ring gai). */
export const tokens = (s: string): string[] => s.toLowerCase().replace(/[’']/g, "").match(/[a-z0-9]+/g) ?? [];
const stateOf = (words: string[]): string | null => normaliseState(words.join(" ")).state;

/** Half the bbox diagonal in km (equirectangular; well under 1 % off at these sizes). */
export function halfDiagonalKm([latMin, lonMin, latMax, lonMax]: Bbox): number {
  const dLon = (lonMax - lonMin) * Math.cos((((latMin + latMax) / 2) * Math.PI) / 180);
  return 0.5 * 111.32 * Math.hypot(latMax - latMin, dLon);
}

/** D4: the bbox half-diagonal, clamped to [MIN, MAX]. */
export function radiusKm(bbox: Bbox): number {
  return Math.min(GAZETTEER_MAX_RADIUS_KM, Math.max(GAZETTEER_MIN_RADIUS_KM, Math.round(halfDiagonalKm(bbox) * 10) / 10));
}

/** `v<policy>:<sha8>` over the gazetteer, stopnames, alias and bigtowns file texts (D7). */
export function computeGeneration(version: number, ...texts: string[]): string {
  return `v${version}:${createHash("sha256").update(texts.join("\0")).digest("hex").slice(0, 8)}`;
}

/** The lookup keys of a name: the whole name, plus each part of a twin-town UCL ("Nowra - Bomaderry"). State names and compass parts never key. */
function keysOf(name: string): string[] {
  const keys = [name, ...name.split(/\s+-\s+/)].map((p) => tokens(p).join(" "));
  return [...new Set(keys)].filter((k) => k && !stateOf([k]) && !COMPASS.has(k));
}

function invalidReason(o: Partial<GazetteerEntry> | null): string | null {
  if (!o || typeof o !== "object") return "not an object";
  if (typeof o.id !== "string" || typeof o.name !== "string" || !o.name.trim()) return "id or name missing";
  if (!STATES.has(String(o.state))) return "bad state";
  if (o.kind !== "ucl" && o.kind !== "sal") return "bad kind";
  const b = o.bbox;
  if (!Array.isArray(b) || b.length !== 4 || !b.every(Number.isFinite) || b[0] > b[2] || b[1] > b[3]) return "bad bbox";
  return null;
}

/** Load the gazetteer + stopnames + alias states + bigtowns. Never throws: an unreadable file turns resolution off. */
export function loadGazetteer(dir: string = DEFAULT_DIR, aliasesPath: string | URL = DEFAULT_ALIASES): Gazetteer {
  const byName = new Map<string, GazetteerEntry[]>();
  let texts: string[];
  try {
    texts = [join(dir, "gazetteer.jsonl"), join(dir, "stopnames.txt"), aliasesPath, join(dir, "bigtowns.txt")].map((p) => readFileSync(p, "utf8"));
  } catch (err) {
    log.error("Gazetteer file unreadable — place resolution off", { ...errorData(err) });
    return { byName, stopnames: new Set(), bigTowns: new Set(), aliasState: new Map(), entries: 0, skipped: 0, generation: "off" };
  }
  const [gzText, stopText, aliasText, bigText] = texts;
  let entries = 0;
  let skipped = 0;
  gzText.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    let reason: string | null;
    let o: GazetteerEntry | null = null;
    try {
      o = JSON.parse(line);
      if (o && typeof o === "object" && !("id" in o) && "edition" in o) return; // the header line
      reason = invalidReason(o);
    } catch (err) {
      reason = `bad JSON: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (reason || !o) {
      skipped++;
      log.error("Gazetteer line skipped", { line: i + 1, reason });
      return;
    }
    entries++;
    for (const k of keysOf(o.name)) byName.set(k, [...(byName.get(k) ?? []), o]);
  });
  const stopnames = new Set(
    stopText.split("\n").map((l) => tokens(l.replace(/#.*/, "")).join(" ")).filter(Boolean),
  );
  const bigTowns = new Set(bigText.split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean));
  const aliasState = new Map(parseAliasFile(aliasText).entries.map((a) => [tokens(a.canonical).join(" "), a.state]));
  const generation = computeGeneration(RESOLVER_POLICY_VERSION, ...texts);
  log.info("Gazetteer loaded", { entries, skipped, generation });
  return { byName, stopnames, bigTowns, aliasState, entries, skipped, generation };
}

let defaults: Gazetteer | null = null;
const defaultGazetteer = (): Gazetteer => (defaults ??= loadGazetteer());
/** The loaded file's generation, for the P2 hash field. */
export const gazetteerGeneration = (): string => defaultGazetteer().generation;

const centre = (b: Bbox): [number, number] => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
const contains = (b: Bbox, [lat, lon]: [number, number]) => lat >= b[0] && lat <= b[2] && lon >= b[1] && lon <= b[3];

/**
 * Distinct places among same-named entries (D3 identity): every UCL, plus each SAL that is not the same place as a
 * UCL. Same place = either bbox contains the other's centre — a country town usually sits inside a larger locality
 * of its name (903 of 1,652 same-name, same-state pairs pass only that way, P1 measurement).
 */
function distinctPlaces(c: GazetteerEntry[]): GazetteerEntry[] {
  const ucls = c.filter((e) => e.kind === "ucl");
  const same = (u: GazetteerEntry, s: GazetteerEntry) => contains(u.bbox, centre(s.bbox)) || contains(s.bbox, centre(u.bbox));
  return [...ucls, ...c.filter((e) => e.kind === "sal" && !ucls.some((u) => same(u, e)))];
}

interface Match { key: string; candidates: GazetteerEntry[]; cue: string | null; alias?: true; aliasState?: string | null; phrase?: boolean }

export interface ResolveOptions {
  nameVariants: NameVariant[];
  explicitState?: string[];
  gazetteer?: Gazetteer;
}

/** Resolve the one place a query names, or say why not (D3). Pure; never throws. */
export function resolvePlace(query: string, { nameVariants, explicitState, gazetteer }: ResolveOptions): GeoPlaceResult {
  const g = gazetteer ?? defaultGazetteer();
  if (g.byName.size === 0) return NONE;
  const text = BLOCKING_PHRASES.reduce((q, re) => q.replace(re, " "), query);
  const toks = tokens(text);
  // The same tokens with their case kept, for the P1e capitalisation tests; null (tests off) if the split differs.
  const raw = text.replace(/[’']/g, "").match(/[a-z0-9]+/gi) ?? [];
  const cased = raw.length === toks.length ? raw : null;
  const isCap = (i: number) => !!cased && /^[A-Z][a-z]+$/.test(cased[i] ?? "");
  const isLower = (i: number, len: number) => !!cased && cased.slice(i, i + len).every((t) => !/[A-Z]/.test(t));
  const used = toks.map(() => false);
  const stateStart = new Map<number, string>();
  const stateEnd = new Map<number, string>();
  for (let i = 0; i < toks.length; i++) {
    for (let len = 3; len >= 1; len--) {
      const s = i + len <= toks.length ? stateOf(toks.slice(i, i + len)) : null;
      if (!s) continue;
      stateStart.set(i, s);
      stateEnd.set(i + len - 1, s);
      used.fill(true, i, i + len);
      i += len - 1;
      break;
    }
  }
  const free = (i: number, len: number) => !used.slice(i, i + len).some(Boolean);
  const cueAt = (i: number, len: number) => stateStart.get(i + len) ?? stateEnd.get(i - 1) ?? null;
  // P1d: "Lord Melbourne", "Duke of Newcastle", "Thomas Brisbane" name a person; the span is claimed so nothing shorter matches.
  const afterTitle = (i: number) =>
    HONORIFICS.has(toks[i - 1]) || GIVEN_NAMES.has(toks[i - 1]) || (toks[i - 1] === "of" && HONORIFICS.has(toks[i - 2]));
  // P1e: a namesake abroad or a team ("Albany New York", "Newcastle United"); "New England" is the NSW region.
  const foreignAt = (a: number, b: number) => a >= 0 && b <= toks.length && FOREIGN_OR_CLUB.has(toks.slice(a, b).join(" "));
  const besideForeign = (i: number, len: number) =>
    foreignAt(i + len, i + len + 1) || foreignAt(i + len, i + len + 2) || foreignAt(i - 2, i) ||
    (foreignAt(i - 1, i) && toks[i - 2] !== "new");
  // P1e: another place starts at i (a big town, or any multi-word name), so the word before it is not a given name.
  const placeAt = (i: number) =>
    (g.byName.get(toks[i]) ?? []).some((e) => g.bigTowns.has(e.id)) ||
    [2, 3, 4].some((n) => i + n <= toks.length && g.byName.has(toks.slice(i, i + n).join(" ")));
  // P1e: "Sydney Whitcombe watercolour painter" — a big town as a given name, a capitalised surname, a person word.
  const personTown = (i: number, len: number) =>
    i === 0 && len === 1 && GIVEN_NAME_TOWNS.has(toks[0]) && isCap(0) && isCap(1) && !PLACE_CONTINUATIONS.has(toks[1]) &&
    !stateStart.has(1) && !placeAt(1) && toks.slice(2).some((t) => PERSON_CUES.has(t));
  const masked = (i: number, len: number) => afterTitle(i) || besideForeign(i, len) || personTown(i, len);
  const matches: Match[] = [];
  // A ship's name is never its place ("HMAS Sydney").
  toks.forEach((t, i) => { if (SHIP_PREFIXES.has(t) && i + 1 < toks.length) used[i + 1] = true; });
  // Stopnames claim their span first, so a phrase ("bass strait") also shields the place name inside it.
  for (let len = MAX_NGRAM; len >= 1; len--) {
    for (let i = 0; i + len <= toks.length; i++) {
      if (free(i, len) && g.stopnames.has(toks.slice(i, i + len).join(" "))) used.fill(true, i, i + len);
    }
  }

  // D5 alias bridge: an alias claims its span only when its canonical is in the gazetteer.
  for (const v of nameVariants) {
    const canon = tokens(v.place).join(" ");
    const candidates = g.byName.get(canon);
    if (!candidates) continue;
    const want = tokens(v.original);
    const i = toks.findIndex((_, j) => free(j, want.length) && want.every((w, k) => toks[j + k] === w));
    if (i < 0) continue;
    used.fill(true, i, i + want.length);
    if (masked(i, want.length)) continue;
    matches.push({ key: canon, candidates, cue: cueAt(i, want.length), alias: true, aliasState: g.aliasState.get(canon) ?? null });
  }
  for (let len = MAX_NGRAM; len >= 1; len--) {
    for (let i = 0; i + len <= toks.length; i++) {
      if (!free(i, len)) continue;
      const key = toks.slice(i, i + len).join(" ");
      const candidates = g.byName.get(key);
      if (!candidates) continue;
      used.fill(true, i, i + len);
      if (masked(i, len)) continue;
      const phrase = len > 1 && key.split(" ").every((w) => EVERYDAY_WORDS.has(w)) && isLower(i, len);
      matches.push({ key, candidates, cue: cueAt(i, len), phrase });
    }
  }

  const explicit = explicitState?.length ? new Set(explicitState.map((s) => s.toUpperCase())) : null;
  const outcomes: GeoPlaceResult[] = [];
  for (const m of matches) {
    const only = explicit ?? (m.cue ? new Set([m.cue]) : m.aliasState ? new Set([m.aliasState]) : null);
    const places = distinctPlaces(only ? m.candidates.filter((e) => only.has(e.state)) : m.candidates);
    if (places.length === 0) continue;
    // P1e: "tin whistle" in lowercase with no state cue is the phrase, not the place (a big town still resolves).
    if (m.phrase && !only && !places.some((p) => g.bigTowns.has(p.id))) continue;
    const bareOneWord = !m.alias && !m.key.includes(" ") && !(places.length === 1 && g.bigTowns.has(places[0].id));
    const needsCue = AMBIGUOUS_NAMES.has(m.key) || bareOneWord || places.every((p) => p.state === "ACT" && p.kind === "sal");
    if (places.length > 1 || (!only && needsCue)) {
      outcomes.push({ status: "ambiguous", candidates: places.length });
      continue;
    }
    const [lat, lon] = centre(places[0].bbox);
    const { id, name, state, kind, bbox } = places[0];
    outcomes.push({ status: "resolved", place: { id, name, state, kind, bbox, lat, lon, radiusKm: radiusKm(bbox) } });
  }
  // Only resolved places count as "multiple" (D3.4); an ambiguous co-match ("Eureka" beside "Ballarat") doesn't block.
  const resolved = [...new Map(outcomes.flatMap((o) => (o.status === "resolved" ? [[o.place.id, o] as const] : []))).values()];
  if (resolved.length > 1) return { status: "multiple", candidates: resolved.length };
  return resolved[0] ?? outcomes[0] ?? NONE;
}
