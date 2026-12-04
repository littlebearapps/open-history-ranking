/**
 * The ABS ASGS Ed. 4 place backbone (entity hubs P1b, #991): one edition-qualified id per place
 * (`<kind>-<year>-<code>`, D20), its containing areas with MB-area shares, the postcode alias (D17) and period-bound
 * historical names (D22), from the committed files in `reference-data/places/` (CC BY 4.0 / CC0; README there).
 * Pure apart from one fail-open load, mirroring `loadGazetteer()`: it never throws, and an unreadable file or a bad line
 * turns `generation` to `'off'`. No db, qdrant or sources import, so it can join the public export.
 * Nothing imports this yet — P1's builder and P2b's engine code are the consumers.
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger, errorData } from "../logger.js";
import { tokens } from "./gazetteer.js";

const log = createLogger("search:place-backbone");

/** GCCSA codes are alphanumeric (`2GMEL`) and POA keeps its leading zero (`0800`), so the code part is `[0-9A-Z]+`. */
export const ID_RE = /^(ucl|sal|lga|poa|sa[1234]|gccsa|ste)-\d{4}-[0-9A-Z]+$/;
export const BACKBONE_FILES = [
  "backbone-2026.jsonl", "containment-2026.jsonl", "poa-2026.jsonl", "remap-sal-2021-2026.jsonl", "aliases.jsonl",
  "aliases-curated.jsonl",
] as const;
/** Kinds whose current name answers `resolveAlias()` when no alias row matches. */
const NAMED_KINDS = new Set(["sal", "ucl", "lga"]);

type Bbox = [number, number, number, number];
export interface PlaceUnit {
  id: string; kind: string; code: string; name: string; state: string | null; area_km2: number;
  /** `[latMin, lonMin, latMax, lonMax]`; null for the ABS non-spatial codes. */
  bbox: Bbox | null; centroid: [number, number] | null; r_km: number | null;
}
export interface Share { id: string; share: number }
export interface AliasRow { alias: string; id: string; from: number | null; to: number | null; src: string; aboriginal_origin?: true }
export interface PlaceBackbone {
  units: Map<string, PlaceUnit>;
  /** child → its containers; `share` = the child's area inside the parent ÷ the child's area. */
  up: Map<string, Share[]>;
  /** parent → its children, with the same child-side share. */
  down: Map<string, Share[]>;
  poa: Map<string, Share[]>;
  /** Tokenised alias → rows; a key with any curated row holds only its curated rows. */
  aliases: Map<string, AliasRow[]>;
  names: Map<string, string[]>;
  skipped: number;
  generation: string;
}

const DEFAULT_DIR = fileURLToPath(new URL("../../reference-data/places/", import.meta.url));
/** A name's lookup key: tokenised, ABS qualifiers like "(Vic.)" dropped (the `names` and `aliases` map keys). */
export const nameKey = (s: string) => tokens(s.replace(/\s*\([^()]*\)/g, "")).join(" ");
const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const isYear = (v: unknown) => v === null || (Number.isInteger(v) && (v as number) > 0);
const isPair = (v: unknown, n: number) => v === null || (Array.isArray(v) && v.length === n && v.every(isNum));
const isShare = (v: unknown) => isNum(v) && (v as number) > 0 && (v as number) <= 1 + 1e-9;

function invalidUnit(o: Partial<PlaceUnit>): string | null {
  if (typeof o.id !== "string" || !ID_RE.test(o.id) || o.kind !== o.id.split("-")[0]) return "bad id or kind";
  if (typeof o.name !== "string" || !isNum(o.area_km2) || (o.area_km2 as number) < 0) return "bad name or area";
  if (!isPair(o.bbox, 4) || !isPair(o.centroid, 2) || !(o.r_km === null || isNum(o.r_km))) return "bad geometry";
  return null;
}

function push<T>(m: Map<string, T[]>, k: string, v: T): void {
  const list = m.get(k);
  if (list) list.push(v); else m.set(k, [v]);
}
const byShare = (a: Share, b: Share) => b.share - a.share || (a.id < b.id ? -1 : 1);

/** Load the six backbone files. Never throws: an unreadable file or any bad line sets `generation: 'off'`. */
export function loadPlaceBackbone(dir: string = DEFAULT_DIR): PlaceBackbone {
  const bb: PlaceBackbone = { units: new Map(), up: new Map(), down: new Map(), poa: new Map(), aliases: new Map(), names: new Map(), skipped: 0, generation: "off" };
  const texts: string[] = [];
  for (const f of BACKBONE_FILES) {
    try {
      texts.push(readFileSync(join(dir, f), "utf8"));
    } catch (err) {
      bb.skipped++;
      texts.push("");
      log.error("Place backbone file unreadable — generation off", { file: f, ...errorData(err) });
    }
  }
  const [unitText, edgeText, poaText, , aliasText, curatedText] = texts;
  const each = (file: string, text: string, take: (o: Record<string, unknown>) => string | null) =>
    text.split("\n").forEach((line, i) => {
      if (!line.trim()) return;
      let reason: string | null;
      try {
        const o = JSON.parse(line);
        reason = o && typeof o === "object" ? take(o) : "not an object";
      } catch (err) {
        reason = `bad JSON: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (reason) {
        bb.skipped++;
        log.error("Place backbone line skipped", { file, line: i + 1, reason });
      }
    });

  each(BACKBONE_FILES[0], unitText, (o) => {
    if (!("id" in o) && "edition" in o) return null; // the header line
    const u = o as unknown as PlaceUnit;
    const reason = invalidUnit(u);
    if (reason) return reason;
    bb.units.set(u.id, u);
    if (NAMED_KINDS.has(u.kind)) push(bb.names, nameKey(u.name), u.id);
    return null;
  });
  each(BACKBONE_FILES[1], edgeText, (o) => {
    if (typeof o.child !== "string" || typeof o.parent !== "string" || !isShare(o.share)) return "bad edge";
    push(bb.up, o.child, { id: o.parent, share: o.share as number });
    push(bb.down, o.parent, { id: o.child, share: o.share as number });
    return null;
  });
  each(BACKBONE_FILES[2], poaText, (o) => {
    if (typeof o.poa !== "string" || typeof o.sal !== "string" || !isShare(o.share)) return "bad postcode row";
    push(bb.poa, o.poa, { id: o.sal, share: o.share as number });
    return null;
  });
  const curated = new Map<string, AliasRow[]>();
  for (const [file, text, into] of [[BACKBONE_FILES[4], aliasText, bb.aliases], [BACKBONE_FILES[5], curatedText, curated]] as const) {
    each(file, text, (o) => {
      const a = o as unknown as AliasRow;
      if (typeof a.alias !== "string" || !nameKey(a.alias) || typeof a.id !== "string" || typeof a.src !== "string") return "bad alias";
      if (!isYear(a.from) || !isYear(a.to)) return "bad period";
      push(into, nameKey(a.alias), a);
      return null;
    });
  }
  for (const [k, rows] of curated) bb.aliases.set(k, rows); // D22: a curated alias overrides every generated row of its name
  for (const m of [bb.up, bb.down, bb.poa]) for (const list of m.values()) list.sort(byShare);
  if (bb.skipped === 0) bb.generation = createHash("sha256").update(texts.join("\0")).digest("hex").slice(0, 16);
  log.info("Place backbone loaded", { units: bb.units.size, skipped: bb.skipped, generation: bb.generation });
  return bb;
}

let defaults: PlaceBackbone | null = null;
/** The process's one cached backbone (≈ 99 MB heap) — share it rather than loading a second copy. */
export const defaultBackbone = (): PlaceBackbone => (defaults ??= loadPlaceBackbone());
/** sha256 (16 hex) over the six files, or `'off'`: P1's `entity_link_builds.generation` and P2b's cursor hash. */
export const backboneGeneration = (): string => defaultBackbone().generation;

export const containers = (id: string, bb = defaultBackbone()): Share[] => bb.up.get(id) ?? [];
export const children = (id: string, bb = defaultBackbone()): Share[] => bb.down.get(id) ?? [];
export const centroid = (id: string, bb = defaultBackbone()): [number, number] | null => bb.units.get(id)?.centroid ?? null;
/** The bbox half-diagonal in km (P2b's r_P). */
export const radiusKm = (id: string, bb = defaultBackbone()): number | null => bb.units.get(id)?.r_km ?? null;

/** Dice overlap 2·O/(Q+D) on MB areas; 0 when neither contains the other (MB partitions never overlap otherwise). */
export function overlap(a: string, b: string, bb = defaultBackbone()): number {
  const q = bb.units.get(a)?.area_km2 ?? 0;
  const d = bb.units.get(b)?.area_km2 ?? 0;
  if (q + d === 0) return 0;
  if (a === b) return 1;
  const o = (containers(a, bb).find((s) => s.id === b)?.share ?? 0) * q || (containers(b, bb).find((s) => s.id === a)?.share ?? 0) * d;
  return (2 * o) / (q + d);
}

export interface AliasMatch { id: string; alias: string; src: string }

/**
 * A place name, historical or current, to backbone ids. A period-bound alias matches only with a year inside its
 * period (the Sandhurst trap, D22); with no year only unbounded aliases match. When no alias matches, today's SAL /
 * UCL / LGA names answer. Never a free-text linker: the caller hands it a name it already isolated.
 */
export function resolveAlias(text: string, opts: { year?: number } = {}, bb = defaultBackbone()): AliasMatch[] {
  const k = nameKey(text);
  const { year } = opts;
  const inPeriod = (a: AliasRow) => (year === undefined ? a.from === null && a.to === null : (a.from ?? -Infinity) <= year && year <= (a.to ?? Infinity));
  const hits = (bb.aliases.get(k) ?? []).filter(inPeriod).map((a) => ({ id: a.id, alias: a.alias, src: a.src }));
  const out = hits.length ? hits : (bb.names.get(k) ?? []).map((id) => ({ id, alias: text, src: "name" }));
  return out.filter((m, i) => out.findIndex((n) => n.id === m.id) === i);
}

/** D17: a postcode (`3350` or `poa-2026-3350`) → its SALs by MB-area share; a PO-Box-only code has no POA → []. */
export function postcodeToSals(poa: string, bb = defaultBackbone()): Share[] {
  return bb.poa.get(poa.startsWith("poa-") ? poa : `poa-2026-${poa}`) ?? [];
}
