/**
 * Search Facets Module
 *
 * Computes facet counts from the full fused result set for filtering UI.
 * Facets: source, decade, format, institution, the Phase C flags, and publication (Trove titles, #398 P3).
 *
 * Computed from ALL post-filtered results (not just the current page),
 * so facet counts accurately reflect the full result set.
 */

import type { ThinRecord } from "../types.js";
import type { SearchFacets, FacetBucket } from "./types.js";

const MAX_BUCKETS = 20;
/** #398 P3 (D5): the Newspaper facet shows the pool's top 15 titles. */
const MAX_PUBLICATION_BUCKETS = 15;

/** A Trove article row's title name, from its own `rich_metadata.publication` (the catalogue row's title, verbatim). */
function publicationName(record: ThinRecord): string | undefined {
  try {
    const name = (JSON.parse(record.rich_metadata ?? "null") as { publication?: unknown } | null)?.publication;
    return typeof name === "string" && name ? name : undefined;
  } catch {
    // logging-exempt: a malformed rich_metadata blob leaves the bucket labelled by id; the assay layer reports the row.
    return undefined;
  }
}

/**
 * Australian state codes accepted in the `state` facet. Records with non-AU
 * state values (e.g. GA HAP photographed Tonga, PNG, Australian Territory)
 * still count toward source/format/etc totals but don't pollute the AU state
 * facet UI. Decision: state facet is for filtering by Australian jurisdiction,
 * not for surfacing geographical variety in the corpus.
 */
const AU_STATE_CODES = new Set(["NSW", "VIC", "QLD", "SA", "WA", "TAS", "NT", "ACT"]);

function sortBuckets(map: Map<string, number>): FacetBucket[] {
  return [...map.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
    .slice(0, MAX_BUCKETS);
}

function yearToDecade(year: number): string {
  const decade = Math.floor(year / 10) * 10;
  return `${decade}s`;
}

/**
 * Compute facets from a set of records.
 *
 * Single pass over the array, accumulating counts for each facet dimension.
 */
export function computeFacets(records: ThinRecord[]): SearchFacets {
  const sourceMap = new Map<string, number>();
  const decadeMap = new Map<string, number>();
  const formatMap = new Map<string, number>();
  const institutionMap = new Map<string, number>();
  const stateMap = new Map<string, number>();
  const subtypeMap = new Map<string, number>();
  const viewableMap = new Map<string, number>();
  const imageMap = new Map<string, number>();
  const licenceMap = new Map<string, number>();
  const publicationMap = new Map<string, number>();
  const publicationLabels = new Map<string, string>();

  for (const record of records) {
    // Source
    sourceMap.set(record.source, (sourceMap.get(record.source) ?? 0) + 1);

    // Decade
    if (record.year !== null) {
      const decade = yearToDecade(record.year);
      decadeMap.set(decade, (decadeMap.get(decade) ?? 0) + 1);
    }

    // Format
    if (record.unified_format) {
      formatMap.set(record.unified_format, (formatMap.get(record.unified_format) ?? 0) + 1);
    }

    // Institution
    if (record.institution) {
      institutionMap.set(record.institution, (institutionMap.get(record.institution) ?? 0) + 1);
    }

    // Phase C facets
    // State facet: only AU jurisdictions. Non-AU values (Tonga, PNG, etc.) from
    // GA HAP's Pacific coverage are still in the data but excluded from the
    // facet UI per the AU_STATE_CODES allow-list.
    if (record.state && AU_STATE_CODES.has(record.state)) {
      stateMap.set(record.state, (stateMap.get(record.state) ?? 0) + 1);
    }

    if (record.unified_subtype) {
      subtypeMap.set(record.unified_subtype, (subtypeMap.get(record.unified_subtype) ?? 0) + 1);
    }

    // #1192 — NULL (unknown) is in neither bucket, matching the `=true` / `=false` hard filters (filter-split.ts).
    const viewableKey = record.viewable_online === 1 ? "Yes" : record.viewable_online === 0 ? "No" : null;
    if (viewableKey) viewableMap.set(viewableKey, (viewableMap.get(viewableKey) ?? 0) + 1);

    const imageKey = record.has_image === 1 ? "Yes" : record.has_image === 0 ? "No" : null;
    if (imageKey) imageMap.set(imageKey, (imageMap.get(imageKey) ?? 0) + 1);

    if (record.licence_category) {
      licenceMap.set(record.licence_category, (licenceMap.get(record.licence_category) ?? 0) + 1);
    }

    const pub = record.trove_publication_id;
    if (pub) {
      publicationMap.set(pub, (publicationMap.get(pub) ?? 0) + 1);
      if (!publicationLabels.has(pub)) {
        const name = publicationName(record);
        if (name) publicationLabels.set(pub, name);
      }
    }
  }

  return {
    source: sortBuckets(sourceMap),
    decade: sortBuckets(decadeMap),
    format: sortBuckets(formatMap),
    institution: sortBuckets(institutionMap),
    state: sortBuckets(stateMap),
    subtype: sortBuckets(subtypeMap),
    viewableOnline: sortBuckets(viewableMap),
    hasImage: sortBuckets(imageMap),
    licenceCategory: sortBuckets(licenceMap),
    publication: sortBuckets(publicationMap)
      .slice(0, MAX_PUBLICATION_BUCKETS)
      .map((b) => ({ ...b, label: publicationLabels.get(b.value) ?? b.value })),
  };
}
