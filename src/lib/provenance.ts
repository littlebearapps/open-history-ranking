/**
 * Field-level provenance flags for search_records.normalisation_flags.
 *
 * Shape (locked — bump `rule` version when logic changes so historic
 * provenance stays interpretable):
 *
 *   {
 *     "<field>": {
 *       "src":    "source-supplied" | "normalised" | "derived" | "computed",
 *       "rule":   "<n>-v1",                       // e.g. "state-v1", "licence-v1"
 *       "from":   <unknown>,                      // original value (optional)
 *       "reason": "<machine-readable-tag>"        // e.g. "overseas" (optional)
 *     }
 *   }
 *
 * Absent fields are implicitly `source-supplied`. Only record an entry when
 * the field's provenance is something OTHER than the default.
 */

export type ProvenanceSource = "source-supplied" | "normalised" | "derived" | "computed";

export interface ProvenanceEntry {
  src: ProvenanceSource;
  rule: string;
  from?: unknown;
  reason?: string;
}

export type ProvenanceFlags = Record<string, ProvenanceEntry>;

/**
 * Build a single-field provenance entry. Caller merges into record via
 * `mergeProvenance()` or by assigning to a fresh object.
 */
export function emitProvenance(
  field: string,
  entry: ProvenanceEntry,
): ProvenanceFlags {
  return { [field]: entry };
}

/**
 * Merge two provenance objects. Keys in `addition` override existing keys
 * in `existing`. Returns a new object (does not mutate inputs).
 *
 * Input formats accepted for `existing`: a parsed ProvenanceFlags object,
 * a JSON string, or null/undefined (empty).
 */
export function mergeProvenance(
  existing: ProvenanceFlags | string | null | undefined,
  addition: ProvenanceFlags,
): ProvenanceFlags {
  const base: ProvenanceFlags = parseProvenance(existing) ?? {};
  return { ...base, ...addition };
}

/**
 * Parse a stored provenance value. Returns null on invalid JSON or wrong
 * shape rather than throwing — callers treat failure as "no provenance".
 */
export function parseProvenance(
  raw: ProvenanceFlags | string | null | undefined,
): ProvenanceFlags | null {
  if (raw == null) return null;
  if (typeof raw === "object") return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as ProvenanceFlags;
    }
    return null;
  } catch {
    // logging-exempt: malformed provenance JSON is treated as "none" by design;
    // callers continue with an empty base. Surfaced via assay events at the
    // write path, not here.
    return null;
  }
}

/**
 * Serialise flags for storage. Returns null when the object is empty so
 * `normalisation_flags` stays NULL rather than `"{}"`.
 */
export function serialiseProvenance(flags: ProvenanceFlags): string | null {
  if (!flags || Object.keys(flags).length === 0) return null;
  return JSON.stringify(flags);
}
