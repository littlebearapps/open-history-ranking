/**
 * Normalise raw `unified_subtype` values into a consistent canonical-slug form
 * (v1) and resolve the three contentless head placeholders from the persisted
 * per-source signal (v2, #62 Phase 1).
 *
 * `unified_subtype` is the per-source "Type" facet. Unlike the clean 5-value
 * `unified_format` enum, subtype was never normalised: each transform emits its
 * own vocabulary (GH #62). v1 (PR #69) folded the NMA free-text/plural tail
 * (`mineral samples` → `mineral_sample`, `photographs` → `photograph`) at a
 * single deterministic chokepoint (mirrors src/lib/licence.ts):
 *   1. slugify   — lowercase, trim, collapse whitespace/punctuation to single `_`
 *   2. alias     — fold a curated set of known irregular/synonym forms
 *   3. depluralise the LAST token (guarded by a singular-exception set) so
 *      `photographs`→`photograph`, `mineral_samples`→`mineral_sample`, while
 *      `series`/`species`/`genus` stay intact.
 *
 * v2 (2026-09-06) adds `resolveSubtype()`: `prov/item`, `museums-victoria/item`
 * and `trove/work` — 7.64M rows, 19% of the 39.9M-row corpus (28% together with
 * `prov/image`, which is deliberately NOT remapped) — carried a Type that said
 * nothing, while
 * a controlled upstream signal for each was already in `rich_metadata`. The
 * resolver remaps ONLY those placeholders from ONLY that signal to curated
 * `CANONICAL_SUBTYPES` slugs (see `SUBTYPE_REMAPS` below). It still does NOT
 * invent a closed enum for the NMA tail — that is deliberately left verbatim
 * (#62 D3(A)) and guarded by the per-source expectations (Phase 2).
 *
 * v3 (2026-09-07, #275) fixes the v1 depluraliser's sibilant over-cut: `-zes`
 * and `-ses` dropped two letters from EVERY stem, right for `boxes` / `glasses`
 * (`-ss`, `-x`, `-ch`, `-sh`, `-tz`) but wrong for `-ze` / `-se` stems, where
 * English drops one — `prizes` → `prize`, `adzes` → `adze`, `vases` → `vase`,
 * `cases` → `case`, `blouses` → `blouse`, `purses` → `purse`. Latin `-us`
 * singulars (`buses` → `bus`, `styluses` → `stylus`) and `-sis` plurals
 * (`theses` → `thesis`) keep their own cuts; the bare-`s` / vowel+`z` singulars
 * (`lens`, `gas`, `topaz`, `quiz`) are checked per TOKEN so the rules work
 * inside multi-token slugs (`mineral_topazes` → `mineral_topaz`).
 * Stored rows carrying the v1 artefacts move only via
 * `scripts/backfill-unified-subtype.ts --renormalise=<values>`, which re-derives
 * each row from its provenance `from` (the raw upstream value).
 *
 * Called from `enrichRecord()` (src/ingest.ts) on every UPSERT and by
 * scripts/backfill-unified-subtype.ts for the existing corpus — the SAME
 * `resolveSubtype()` on both paths, so they cannot diverge.
 */

/**
 * Provenance rule string. v1 (PR #69) = slug + depluralise + alias. v2 (#62
 * Phase 1) adds the head-placeholder remap in `resolveSubtype()`; v3 (#275)
 * corrects the `-zes` depluralise cut; v4 (#358) adds the NUC-scoped title remap
 * (`SUBTYPE_TITLE_REMAPS`). Per `provenance.ts`'s convention the rule bumps so
 * historic `subtype-v1` … `subtype-v3` entries stay interpretable (D4).
 * The current rule REPLACES an older entry on a row whose stored value changes.
 */
export const SUBTYPE_RULE = "subtype-v4";


/**
 * High-frequency canonical slugs, grouped by the `unified_format` they belong to.
 * Reference/documentation + a basis for per-source enum checks; NOT an exhaustive
 * closed set (the NMA long tail is normalised by rule, not enumerated here).
 */
export const CANONICAL_SUBTYPES: Readonly<Record<string, readonly string[]>> = {
  text: ["newspaper_article", "newspaper_title", "book", "article", "map", "manuscript",
    "letter", "media_release", "press_conference", "speech", "interview", "transcript",
    "document", "periodical",
    // #62 v2 remap targets (PROV `record_form` / Trove `record_type`)
    "file", "volume", "card", "government_publication", "thesis", "conference_proceedings",
    "website", "dataset"],
  image: ["photograph", "aerial_photograph", "poster", "postcard", "drawing", "painting",
    "print", "engraving", "cartoon", "negative", "slide",
    // `image` is the generic image-class record (PROV images; MV `Image` items
    // whose finer type is not persisted); `artwork` is Trove's "Art work".
    "image", "artwork"],
  object: ["item", "object", "specimen", "work"],
  av: ["film", "tv_show", "video", "videogame", "sound", "mixed_reality", "music_video",
    // MV `Audiovisual` items — film/video/sound not distinguished upstream
    "audiovisual"],
  place: ["place", "heritage_place", "shipwreck", "species"],
};

/**
 * Last-token forms that END in a plural-looking suffix but are already singular
 * (or are mass/taxonomic terms we must not strip). Checked before depluralising.
 */
const SINGULAR_EXCEPTIONS = new Set<string>([
  "series", "species", "subspecies", "news", "press", "lens", "atlas", "canvas",
  "bias", "gas", "genus", "census", "corpus", "status", "apparatus", "axis",
  "basis", "analysis", "diagnosis", "synopsis", "physics", "ceramics", "graphics",
  "remains", "premises", "scissors", "trousers", "goods",
]);

/**
 * `-ses` plurals of `-sis` singulars (#275): theses → thesis, prostheses →
 * prosthesis. Listed explicitly because `bases` is more often "base" than
 * "basis" in a museum vocabulary — ambiguity resolves towards the common noun.
 */
const SIS_PLURALS = new Set<string>([
  "theses", "prostheses", "hypotheses", "parentheses", "analyses", "diagnoses", "synopses",
  "crises", "oases", "emphases", "ellipses", "neuroses", "psychoses",
]);

/**
 * `-use` stems whose plural is `-uses` (#275): fuses → fuse, muses → muse. Every
 * OTHER `-uses` (not `-ouses` / `-auses`) is a Latin `-us` singular taking `-es`
 * — buses, styluses, campuses, abacuses, platypuses, sarcophaguses — and drops two.
 */
const USE_STEMS = new Set<string>(["fuse", "muse", "ruse", "use", "reuse", "misuse", "excuse", "abuse", "refuse", "accuse"]);

/**
 * Singulars ending in a vowel + `z` whose plural doubles the `z` or takes `-es`
 * (#275). Checked per TOKEN inside the `-zes` branch so `mineral_topazes` →
 * `mineral_topaz` and `pub_quizzes` → `pub_quiz`; everything else ending in
 * `-zes` is a `-ze` stem (prize, adze, croze, bronze, gauze) and drops one letter.
 */
const Z_SINGULARS = new Set<string>(["topaz", "quiz", "fez", "whiz", "showbiz"]);

/**
 * Curated aliases — known irregular plurals, cross-source synonyms, and
 * formatting variants that the generic rules would mishandle. Keys are
 * already-slugified; values are the canonical slug. First-class, before depluralise.
 */
const ALIASES: Readonly<Record<string, string>> = {
  // irregular plurals the -s/-es rules can't reach
  knives: "knife",
  leaves: "leaf",
  // common cross-source synonyms / spelling
  artefact: "artefact",
  artifact: "artefact",
  artifacts: "artefact",
  artefacts: "artefact",
  photo: "photograph",
  photos: "photograph",
  photographic_postcards: "photographic_postcard",
  newspaper: "newspaper_article",
  tv_program: "tv_show",
  tv_programme: "tv_show",
  television_program: "tv_show",
  motion_picture: "film",
  moving_image: "film",
};

/** Slugify: lowercase, trim, non-alphanumerics → `_`, collapse + strip edge `_`. */
function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
}

/** Depluralise a single token using conservative English rules + the exception set. */
function depluraliseToken(t: string): string {
  if (t.length < 4) return t;
  if (SINGULAR_EXCEPTIONS.has(t)) return t;
  if (t.endsWith("ies")) return `${t.slice(0, -3)}y`; // stories → story
  // #275 — sibilant plurals. `-zes`: a listed vowel+z singular that doubled its z
  // drops three (quizzes → quiz); a `-tz` stem or a listed vowel+z singular drops
  // two (waltzes → waltz, topazes → topaz); a `-zz` stem drops two (buzzes → buzz);
  // everything else is a `-ze` stem and drops ONE (prizes → prize, adzes → adze).
  if (t.endsWith("zzes")) return Z_SINGULARS.has(t.slice(0, -3)) ? t.slice(0, -3) : t.slice(0, -2);
  if (t.endsWith("tzes") || (t.endsWith("zes") && Z_SINGULARS.has(t.slice(0, -2)))) return t.slice(0, -2);
  if (t.endsWith("zes")) return t.slice(0, -1);
  // `-ses`, in order: an `-ss` stem drops two (glasses → glass); a listed `-sis`
  // plural restores its singular (theses → thesis); a Latin `-us` singular taking
  // `-es` drops two (buses → bus, styluses → stylus — but houses / causes / fuses
  // are `-se` stems); a listed bare-`s` singular drops two (lenses → lens,
  // gases → gas); everything else is a `-se` stem and drops ONE (vases → vase,
  // cases → case, purses → purse, horses → horse).
  if (t.endsWith("sses")) return t.slice(0, -2);
  if (SIS_PLURALS.has(t)) return `${t.slice(0, -2)}is`;
  if (t.endsWith("uses") && !/(ouses|auses)$/.test(t) && !USE_STEMS.has(t.slice(0, -1))) return t.slice(0, -2);
  if (t.endsWith("ses") && SINGULAR_EXCEPTIONS.has(t.slice(0, -2))) return t.slice(0, -2);
  if (t.endsWith("ses")) return t.slice(0, -1);
  if (/(xes|ches|shes)$/.test(t)) return t.slice(0, -2); // boxes → box, churches → church
  if (t.endsWith("oes")) return t.slice(0, -2); // potatoes → potato
  if (/(ss|us|is)$/.test(t)) return t; // process, genus, axis — not plural
  if (t.endsWith("es") && t.length > 4) return t.slice(0, -1); // samples → sample, releases → release
  if (t.endsWith("s")) return t.slice(0, -1); // photographs → photograph
  return t;
}

/** Depluralise only the LAST `_`-separated token of a slug. */
function depluraliseSlug(slug: string): string {
  const i = slug.lastIndexOf("_");
  if (i === -1) return depluraliseToken(slug);
  const head = slug.slice(0, i);
  const last = depluraliseToken(slug.slice(i + 1));
  return last ? `${head}_${last}` : head;
}

/**
 * Map a raw upstream `unified_subtype` to its canonical slug form.
 * Returns `null` for null/empty input (preserves the existing "no subtype" state).
 */
export function normaliseSubtype(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const slug = slugify(raw);
  if (slug.length === 0) return null;
  if (ALIASES[slug]) return ALIASES[slug];
  const depl = depluraliseSlug(slug);
  return ALIASES[depl] ?? depl;
}

/**
 * True when normalisation produced a value that differs from the raw input
 * (i.e. the mapping did real work) — gate for emitting a provenance flag.
 */
export function wasSubtypeDerived(raw: string | null | undefined, canonical: string | null): boolean {
  if (raw == null || canonical == null) return false;
  return raw !== canonical;
}

// =============================================================================
// v2 — head-placeholder remap (#62 Phase 1, 2026-09-06)
// =============================================================================
//
// Three head values carried a Type that conveyed nothing — `prov/item` (6.6M),
// `museums-victoria/item` (111k) and `trove/work` (933k) — while a controlled,
// low-cardinality upstream signal for each was already persisted in
// `rich_metadata`. `resolveSubtype()` remaps ONLY that placeholder, ONLY from
// that signal, ONLY to a curated `CANONICAL_SUBTYPES` slug, and keeps the
// placeholder otherwise. `prov/image` (3.63M) has no persisted type field and
// the 2026-09-06 evidence gate refuted `photograph` (the dominant series are
// passenger lists and registers), so it is deliberately NOT remapped — #63 D8
// hides it as a Type bucket at render time.
//
// One rule bounds every table: a target must say something `unified_format`
// does not. MV `Object` → `object` on a Format that is already `object` would
// recreate the exact redundancy Phase 1 removes, so it keeps `item`.

/** The pre-parsed `rich_metadata` object, or null when absent / malformed / not an object. */
export type RichMetadataObject = Record<string, unknown>;

export interface ResolveSubtypeInput {
  source: string;
  rawSubtype: string | null | undefined;
  unifiedFormat: string | null;
  /** Already PARSED (see `parseRichMetadata`), or null when absent/malformed. */
  richMetadata: RichMetadataObject | null;
  /** The record's display title — read only by a `SUBTYPE_TITLE_REMAPS` entry (#358). */
  title?: string | null;
}

export interface SubtypeRemap {
  /** The stored placeholder this remap applies to; every other raw value is left to v1. */
  placeholder: string;
  /** JSON path (object keys) of the persisted signal inside `rich_metadata`. */
  signalPath: readonly string[];
  /** Curated signal → canonical slug. Keys are matched case-insensitively after trimming. */
  resolve: (signal: string) => string | undefined;
  /** Every slug `resolve` can return — for enum seeding, revert scoping and the canonical-set test. */
  targets: readonly string[];
  /** Targets kept even when they equal `unified_format` (the one exception to the restate rule). */
  keepWhenFormat?: readonly string[];
}

const lower = (m: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(m).map(([k, v]) => [k.toLowerCase(), v]));

/** PROV `flags.record_form` — 11 controlled values measured 2026-09-06 (`01-prov-head.md` Step 1). */
const PROV_RECORD_FORM = lower({
  "File": "file",
  "Document": "document",
  "Map, Plan, or Drawing": "map",
  "Volume": "volume",
  "Photograph or Image": "photograph",
  "Card": "card",
  "Moving Image": "film",
  "Data": "dataset",
  "Sound Recording": "sound",
  "Object": "object",
  "Website": "website",
});

/** Museums Victoria `flags.item_type` — 4 controlled values. `Object` is absent by design (restates format). */
const MV_ITEM_TYPE = lower({
  "Image": "image",
  "Document": "document",
  "Audiovisual": "audiovisual",
});

/** Trove `record_type` for works `workTypeToSubtype` could not match. Catch-alls and carriers are absent by design. */
const TROVE_WORK_TYPE = lower({
  "Object": "object",
  "Art work": "artwork",
  "Government publication": "government_publication",
  "Article": "article",
  "Thesis": "thesis",
  "Archived website": "website",
  "Data set": "dataset",
  "Conference Proceedings": "conference_proceedings",
});

const byTable = (table: Record<string, string>) => (signal: string) => table[signal.trim().toLowerCase()];

export const SUBTYPE_REMAPS: Readonly<Record<string, SubtypeRemap>> = {
  prov: {
    placeholder: "item",
    signalPath: ["flags", "record_form"],
    resolve: byTable(PROV_RECORD_FORM),
    targets: [...new Set(Object.values(PROV_RECORD_FORM))],
  },
  "museums-victoria": {
    placeholder: "item",
    signalPath: ["flags", "item_type"],
    resolve: byTable(MV_ITEM_TYPE),
    targets: [...new Set(Object.values(MV_ITEM_TYPE))],
  },
  trove: {
    placeholder: "work",
    signalPath: ["record_type"],
    resolve: (signal) => {
      const t = signal.trim();
      // Trove sub-types `Article/Review`, `Article/Working paper`, … all collapse to `article`.
      if (/^article(\/|$)/i.test(t)) return "article";
      return TROVE_WORK_TYPE[t.toLowerCase()];
    },
    targets: [...new Set(Object.values(TROVE_WORK_TYPE))],
    // #536 ruling (2026-10-20): Trove Objects got format `object`; they keep the `object` Type bucket.
    keepWhenFormat: ["object"],
  },
};

/**
 * #525 — Museums Victoria's `unified_format`, from the same signal as its subtype remap: an `article`
 * is text; an `item`'s `flags.item_type` resolves through `MV_ITEM_TYPE` to the format whose
 * `CANONICAL_SUBTYPES` group holds the slug; everything else (Object items, specimens, species) is an
 * object. Shared by the transform and `expectations-museums-victoria.ts` so the two cannot drift.
 */
export function mvUnifiedFormat(recordType: string | null | undefined, itemType: string | null | undefined): string {
  if (recordType === "article") return "text";
  const slug = recordType === "item" && typeof itemType === "string" ? SUBTYPE_REMAPS["museums-victoria"]!.resolve(itemType) : undefined;
  return (slug && Object.keys(CANONICAL_SUBTYPES).find((f) => CANONICAL_SUBTYPES[f]!.includes(slug))) || "object";
}

/**
 * #358 — the one remap that reads the TITLE rather than a persisted `rich_metadata` signal.
 * Powerhouse Museum posters reach Trove typed `["Photograph","Object"]`, so no type field says
 * "poster" (1,363 `photograph` + 335 `object` + 57 `work` titled "poster", 2026-10-06). A title is
 * free text, so the rule is scoped to the NUCs whose cataloguing was measured — `NMUS` and its
 * `NMUS:*` sub-NUCs — and to the three stored values those records arrive as. Add a scope only
 * with measured evidence (ruling A, 2026-10-07; the precedent is recorded in
 * `.claude/rules/architecture-patterns.md` § Field-Level Normalisation).
 */
export interface SubtypeTitleRemap {
  /** Stored (normalised) values the rule may replace. */
  from: readonly string[];
  /** `rich_metadata.flags.nuc` values the rule applies to. */
  inScope: (nuc: string) => boolean;
  pattern: RegExp;
  target: string;
  /** `[lo, hi)` range of the partial `idx_search_records_trove_nuc` index holding the scope (the backfill's read). */
  nucRange: readonly [string, string];
}

const TROVE_PHOTO_FROM = ["photograph", "object", "work"] as const;

/**
 * #1360 — Libraries Tasmania (`TSL`) archival records reach Trove typed "Photograph". Measured over
 * the 190,897-row `TSL` cohort (2026-11-27): each pattern is anchored to one catalogue shape whose
 * sampled precision was ≥ 97 %. Free-form `Plan - …` titles (~78 % drawings, the rest survey maps)
 * and `letter` titles are deliberately not remapped.
 */
const tsl = (pattern: RegExp, target: string): SubtypeTitleRemap =>
  ({ from: TROVE_PHOTO_FROM, inScope: (nuc) => nuc === "TSL", pattern, target, nucRange: ["TSL", "TSL:"] });

/** Per source, in order; the first in-scope rule whose pattern matches wins. */
export const SUBTYPE_TITLE_REMAPS: Readonly<Record<string, readonly SubtypeTitleRemap[]>> = {
  trove: [
    {
      from: TROVE_PHOTO_FROM,
      inScope: (nuc) => nuc === "NMUS" || nuc.startsWith("NMUS:"),
      pattern: /\bposters?\b/i,
      target: "poster",
      nucRange: ["NMUS", "NMUT"],
    },
    tsl(/\[records\]\s*$/i, "document"), // `<agency | person> TA… / NG… [Records]` record-set entries
    tsl(/^\s*maps?\b/i, "map"), // `Map - <county> N - …` survey maps
    tsl(/^\s*deeds?\b/i, "document"), // `Deed Memorials Book …`, `Deeds of land grants`
    tsl(/^\s*plan (\d|no barcode)/i, "drawing"), // numbered TGR / engineering plans (`PLAN 2020823 …`)
  ],
};

function titleRemap(input: ResolveSubtypeInput, normalised: string): string | undefined {
  const rules = SUBTYPE_TITLE_REMAPS[input.source];
  const title = input.title;
  if (rules === undefined || !title) return undefined;
  const nuc = readSignal(input.richMetadata, ["flags", "nuc"]);
  if (typeof nuc !== "string") return undefined;
  return rules.find((r) => r.from.includes(normalised) && r.inScope(nuc.trim()) && r.pattern.test(title))?.target;
}

/**
 * Parse a stored `rich_metadata` string into a validated non-array object.
 * `null`, `""`, `"null"`, arrays, scalars and malformed JSON all become `null`
 * — the `rich_metadata_malformed` expectation reports the malformed case; the
 * resolver simply sees "no signal". Parse ONCE per record at the chokepoint and
 * pass the result around (`enrichRecord` parses it for institution + NUC too).
 */
export function parseRichMetadata(raw: string | null | undefined): RichMetadataObject | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as RichMetadataObject)
      : null;
  } catch {
    // logging-exempt: malformed rich_metadata → no signal; the assay layer
    // (rich_metadata_malformed) is the reporting surface, not this parser.
    return null;
  }
}

function readSignal(rm: RichMetadataObject | null, path: readonly string[]): unknown {
  let cur: unknown = rm;
  for (const key of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/**
 * Resolve the stored `unified_subtype` for a record — the ONE function both
 * ingest (`enrichRecord`) and the backfill call, so the two paths cannot
 * diverge.
 *
 * Order: (0) the source's NUC-scoped title remap (#358); (1) the source's remap
 * from its persisted signal when the raw value IS that source's placeholder;
 * (2) otherwise `normaliseSubtype()` (v1);
 * (3) an absent / unrecognised / non-string signal, or a target that would
 * merely restate `unified_format` (except `image`, #525), keeps the normalised placeholder;
 * (4) never `other`, never `null` from a non-empty raw value.
 */
export function resolveSubtype(input: ResolveSubtypeInput): string | null {
  const normalised = normaliseSubtype(input.rawSubtype);
  if (normalised === null) return null;
  const byTitle = titleRemap(input, normalised);
  if (byTitle !== undefined && byTitle !== input.unifiedFormat) return byTitle;
  const remap = SUBTYPE_REMAPS[input.source];
  if (remap === undefined || normalised !== remap.placeholder) return normalised;
  const signal = readSignal(input.richMetadata, remap.signalPath);
  if (typeof signal !== "string") return normalised;
  const target = remap.resolve(signal);
  // `image` is exempt (#525): it is the corpus's generic image-class Type (PROV image/image, D8-suppressed),
  // and an MV `Image` item's format is now `image` too — keeping the placeholder would revert #62 for 58k rows.
  // A remap's `keepWhenFormat` targets are exempt the same way (#536: Trove `object`).
  if (target === undefined) return normalised;
  if (target === input.unifiedFormat && target !== "image" && !remap.keepWhenFormat?.includes(target)) return normalised;
  return target;
}

/**
 * The `unified_subtype` provenance entry to merge for a raw → resolved pair, or
 * `null` when nothing changed. `derived` when the v2 remap fired (the value came
 * from another field), `normalised` when only v1 slugging did.
 */
export function subtypeProvenance(
  raw: string | null | undefined,
  resolved: string | null,
): { src: "derived" | "normalised"; rule: string; from: string } | null {
  if (raw == null || resolved === null || raw === resolved) return null;
  const src = resolved === normaliseSubtype(raw) ? "normalised" : "derived";
  return { src, rule: SUBTYPE_RULE, from: raw };
}
