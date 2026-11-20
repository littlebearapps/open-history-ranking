/**
 * Metadata Boost Signals Module
 *
 * Applies deterministic boost factors to RRF-fused results based on
 * structured metadata signals. Boosts are multiplicative and applied
 * AFTER fusion to preserve RRF's scale-independence.
 *
 * Signals:
 * - Title exact/substring match (strong)
 * - Year proximity (Gaussian decay outside the year range, sigma=10)
 * - Geographic proximity (inverse distance decay)
 * - Format match (when user specified format filter)
 * - Access status (open preferred)
 */

import type { ThinRecord } from "../types.js";
import type { FusedResult, BoostedResult, BoostDetail, SearchFilters } from "./types.js";
import { parseTinyMetadataTitle } from "./display.js";

import {
  TITLE_EXACT_BOOST, TITLE_EXACT_LONG_BOOST, TITLE_EXACT_LONG_MIN_WORDS, TITLE_SUBSTRING_BOOST, YEAR_MAX_BOOST, GEO_MAX_BOOST, FORMAT_MATCH_BOOST, ACCESS_OPEN_BOOST,
  YEAR_SIGMA, GEO_DEFAULT_RADIUS_KM,
} from "./ranking-constants.js";

/**
 * Apply metadata boosts to fused results.
 *
 * @param fused - RRF-fused results with scores
 * @param records - Full DB records keyed by ID (for metadata access)
 * @param query - Original user query (for title matching)
 * @param filters - Search filters (for year/geo/format boost targets)
 */
export function applyBoosts(
  fused: FusedResult[],
  records: Map<string, ThinRecord>,
  query: string,
  filters: SearchFilters,
): BoostedResult[] {
  const queryLower = query.toLowerCase();
  const queryWords = queryLower.split(/\s+/).filter((w) => w.length > 2);

  return fused.map((result) => {
    const record = records.get(result.id);
    const boosts: BoostDetail[] = [];
    let totalBoost = 1.0;

    if (!record) {
      return { ...result, boostedScore: result.score, boosts: [] };
    }

    // --- Title match boost ---
    const title = parseTinyMetadataTitle(record.tiny_metadata);
    if (title) {
      const titleLower = title.toLowerCase();
      if (titleLower === queryLower) {
        // #784: a file/catalogue number ("76/2114", "Pt.0001") names one record however few words the title has
        const factor = queryWords.length >= TITLE_EXACT_LONG_MIN_WORDS || /\d[./]\d/.test(queryLower) ? TITLE_EXACT_LONG_BOOST : TITLE_EXACT_BOOST;
        totalBoost *= factor;
        boosts.push({ signal: "title_exact", factor });
      } else {
        // Substring/word overlap match
        const matchCount = queryWords.filter((w) => titleLower.includes(w)).length;
        if (matchCount > 0 && queryWords.length > 0) {
          const overlap = matchCount / queryWords.length;
          if (overlap >= 0.5) {
            const factor = 1.0 + (TITLE_SUBSTRING_BOOST - 1.0) * overlap;
            totalBoost *= factor;
            boosts.push({ signal: "title_match", factor });
          }
        }
      }
    }

    // --- Year proximity boost ---
    if ((filters.yearFrom !== undefined || filters.yearTo !== undefined) && record.year !== null) {
      // #610: distance to the range — 0 anywhere inside it ("before 1900", "colonial", "1880s"), so a
      // range boosts all of itself rather than pulling towards its midpoint or bound.
      const yearDiff = Math.max(0, (filters.yearFrom ?? -Infinity) - record.year, record.year - (filters.yearTo ?? Infinity));
      // Gaussian decay: sigma = YEAR_SIGMA years
      const factor = 1.0 + (YEAR_MAX_BOOST - 1.0) * Math.exp(-(yearDiff * yearDiff) / (2 * YEAR_SIGMA * YEAR_SIGMA));
      if (factor > 1.01) {
        totalBoost *= factor;
        boosts.push({ signal: "year_proximity", factor });
      }
    }

    // --- Geographic proximity boost ---
    if (
      filters.lat !== undefined &&
      filters.lon !== undefined &&
      record.lat !== null &&
      record.lon !== null
    ) {
      const distKm = haversineDistance(
        filters.lat,
        filters.lon,
        record.lat,
        record.lon,
      );
      const radiusKm = filters.radiusKm ?? GEO_DEFAULT_RADIUS_KM;
      // Inverse distance decay within search radius
      const normDist = distKm / radiusKm;
      if (normDist <= 1.0) {
        const factor = 1.0 + (GEO_MAX_BOOST - 1.0) * (1.0 - normDist);
        totalBoost *= factor;
        boosts.push({ signal: "geo_proximity", factor });
      }
    }

    // --- Format match boost ---
    if (filters.format && record.unified_format === filters.format) {
      totalBoost *= FORMAT_MATCH_BOOST;
      boosts.push({ signal: "format_match", factor: FORMAT_MATCH_BOOST });
    }

    // --- Access status boost ---
    if (record.access_status === "open") {
      totalBoost *= ACCESS_OPEN_BOOST;
      boosts.push({ signal: "access_open", factor: ACCESS_OPEN_BOOST });
    }

    return {
      ...result,
      boostedScore: result.score * totalBoost,
      boosts,
    };
  });
}

/** Parse title from tiny_metadata JSON string */
/** Haversine distance in km between two WGS84 points */
function haversineDistance(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371; // Earth radius in km
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}
