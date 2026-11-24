/**
 * cultural-content-notes Phase 3 ruling 1 (QA-3 HIGH): a GHAP record folded into a group as a variant carries its layer
 * (`collection`), so the portal's D14 page veil sees a curated massacre layer that is not the group's primary.
 * The shape is the live `q=Waterloo Creek` group (three TLCMap places, one title, three layers).
 */
import { describe, it, expect } from "vitest";
import { groupByEntity } from "../src/search/dedup.js";
import type { ThinRecord } from "../src/types.js";

function record(id: string, source: string, title: string, rich: string | null): ThinRecord {
  return {
    id, source, external_id: id, url: `https://example.org/${id}`,
    license: "See source", attribution: source, vector_id: null,
    tiny_metadata: JSON.stringify({ title, thumb_url: null }),
    rich_metadata: rich, year: 1838, lat: null, lon: null,
    unified_format: "place", access_status: null, institution: null,
    unified_subtype: null, viewable_online: null, state: null,
    has_image: null, decade: null, licence_category: null,
    normalisation_flags: null, content_hash: null, last_verified_at: null,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  } as ThinRecord;
}

describe("groupByEntity — a variant carries its GHAP layer", () => {
  const title = "Waterloo Creek, Jews Lagoon";
  const layer = (collection: string) => JSON.stringify({ collection, flags: {} });

  it("folds the three Waterloo Creek places and keeps each variant's collection", () => {
    const groups = groupByEntity([
      record("ghap-place-td15b1", "ghap", title, layer("AW_S_200k_5_GreaterSE")),
      record("ghap-place-td0ce0", "ghap", title, layer("Colonial Frontier Massacres")),
      record("ghap-place-te1606", "ghap", title, layer("Gomeroi Resistance")),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.primary.id).toBe("ghap-place-td15b1");
    expect(groups[0]!.variants).toEqual([
      { id: "ghap-place-td0ce0", source: "ghap", url: "https://example.org/ghap-place-td0ce0", collection: "Colonial Frontier Massacres", title, year: 1838 },
      { id: "ghap-place-te1606", source: "ghap", url: "https://example.org/ghap-place-te1606", collection: "Gomeroi Resistance", title, year: 1838 },
    ]);
  });

  it("is null for another source, a missing or non-string layer, and malformed JSON (never throws)", () => {
    const groups = groupByEntity([
      record("ghap-place-a", "ghap", title, layer("Colonial Frontier Massacres")),
      record("trove-work-1", "trove", title, layer("Colonial Frontier Massacres")), // only GHAP layers are read
      record("ghap-place-b", "ghap", title, JSON.stringify({ collection: 7 })),
      record("ghap-place-c", "ghap", title, "{not json"),
      record("ghap-place-d", "ghap", title, null),
    ]);
    expect(groups[0]!.variants.map((v) => v.collection)).toEqual([null, null, null, null]);
  });
});
