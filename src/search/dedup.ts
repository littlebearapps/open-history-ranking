/**
 * Cross-Source Deduplication Module
 *
 * Groups search results that represent the same entity across different
 * data sources using normalised title matching with year tolerance.
 */

import type { ThinRecord } from "../types.js";
import type { GroupedResult, RecordVariant } from "./types.js";
import { parseTinyMetadataTitle } from "./display.js";
import { parseRichMetadata } from "../lib/subtype.js";

const YEAR_TOLERANCE = 5;

/**
 * Normalise a title for dedup comparison.
 *
 * Rules: lowercase, strip punctuation (keep intra-word hyphens),
 * normalise "Saint"/"St." to "st", "&" to "and", strip leading
 * articles, strip trailing parenthetical reference codes, collapse whitespace.
 */
export function normaliseTitle(title: string): string {
  let t = title.toLowerCase();

  // Strip trailing parenthetical reference codes like (VHD H0001), (VPRS 1234)
  t = t.replace(/\s*\([^)]*\)\s*$/, "");

  // Normalise "saint"/"st." to "st"
  t = t.replace(/\bsaint\b/g, "st");
  t = t.replace(/\bst\.\s*/g, "st ");

  // Normalise "&" to "and"
  t = t.replace(/&/g, "and");

  // Strip punctuation except intra-word hyphens
  t = t.replace(/(?<!\w)-|-(?!\w)/g, " "); // Remove hyphens not between word chars
  t = t.replace(/[^\w\s-]/g, ""); // Remove remaining punctuation

  // Strip leading articles
  t = t.replace(/^(the|a)\s+/, "");

  // Collapse whitespace
  t = t.replace(/\s+/g, " ").trim();

  return t;
}

/** A GHAP record's layer name, so a folded variant from a curated massacre layer still veils the portal page (D14). */
function ghapCollection(record: ThinRecord): string | null {
  if (record.source !== "ghap") return null;
  const c = parseRichMetadata(record.rich_metadata)?.collection;
  return typeof c === "string" ? c : null;
}

function yearsCompatible(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return true;
  return Math.abs(a - b) <= YEAR_TOLERANCE;
}

interface GroupBucket {
  records: Array<{ record: ThinRecord; originalIndex: number }>;
  year: number | null;
}

/**
 * Group records by normalised title + year proximity.
 *
 * Records are grouped when they share the same normalised title,
 * have compatible years (within ±5 or null), and come from
 * different sources. Within each group, the highest-ranked record
 * (earliest in input) becomes the primary.
 */
export function groupByEntity(records: ThinRecord[]): GroupedResult[] {
  const groupMap = new Map<string, GroupBucket[]>();

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const title = parseTinyMetadataTitle(record.tiny_metadata) ?? "";
    if (!title) {
      // Ungroupable — create standalone group
      const key = `__ungroupable_${i}`;
      groupMap.set(key, [{ records: [{ record, originalIndex: i }], year: record.year }]);
      continue;
    }

    const normTitle = normaliseTitle(title);
    const existing = groupMap.get(normTitle);

    if (existing) {
      // Find a compatible bucket (year-compatible)
      let matched = false;
      for (const bucket of existing) {
        if (yearsCompatible(bucket.year, record.year)) {
          bucket.records.push({ record, originalIndex: i });
          // Update bucket year if it was null and this record has one
          if (bucket.year === null && record.year !== null) {
            bucket.year = record.year;
          }
          matched = true;
          break;
        }
      }
      if (!matched) {
        existing.push({ records: [{ record, originalIndex: i }], year: record.year });
      }
    } else {
      groupMap.set(normTitle, [{ records: [{ record, originalIndex: i }], year: record.year }]);
    }
  }

  // Convert buckets to GroupedResult[], preserving rank order
  const results: Array<{ group: GroupedResult; minIndex: number }> = [];

  for (const buckets of groupMap.values()) {
    for (const bucket of buckets) {
      const sorted = bucket.records.sort((a, b) => a.originalIndex - b.originalIndex);
      const primary = sorted[0].record;
      const variants: RecordVariant[] = sorted.slice(1).map((entry) => ({
        id: entry.record.id,
        source: entry.record.source,
        url: entry.record.url,
        collection: ghapCollection(entry.record),
        title: parseTinyMetadataTitle(entry.record.tiny_metadata) ?? null,
        year: entry.record.year,
      }));

      results.push({
        group: { primary, variants },
        minIndex: sorted[0].originalIndex,
      });
    }
  }

  // Sort by original ranking position
  results.sort((a, b) => a.minIndex - b.minIndex);

  return results.map((r) => r.group);
}
