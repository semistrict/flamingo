/** The markers that point at something else: a document, another site, or a person. */
const REFERENCE_KINDS = ["$ref", "$siteRef", "$user"] as const;
export type ReferenceKind = (typeof REFERENCE_KINDS)[number];

export interface ReferenceTarget {
  kind: ReferenceKind;
  /** The document path, site ID or user ID it points at. */
  target: string;
}

/**
 * What a reference marker points at, or `null` for any other value. Whatever else the marker carries
 * (such as the name Flamingo adds) does not tell two references apart.
 */
export function referenceTarget(value: unknown): ReferenceTarget | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  for (const kind of REFERENCE_KINDS) {
    const target = (value as Record<string, unknown>)[kind];
    if (typeof target === "string" && target.length > 0) return { kind, target };
  }
  return null;
}

/** What tells the elements of a list apart in `$addUnique` and `$remove`: references with one target are the same. */
export function listElementKey(item: unknown): string {
  const reference = referenceTarget(item);
  if (!reference) return JSON.stringify(item);
  // `$siteRef` may point at a document in the site, which is part of what it points at.
  return JSON.stringify([reference.kind, reference.target, (item as { path?: unknown }).path]);
}

/** Whether an object is a value of the database's own (a reference or a timestamp) rather than plain data or operators. */
export function isValueMarker(value: object): boolean {
  if (referenceTarget(value)) return true;
  return typeof (value as { $ts?: unknown }).$ts === "string" && Object.keys(value).length === 1;
}

/** Whether a filter's condition is operators (`{ $gte: 3 }`), rather than a value to equal, which a marker is too. */
export function isFilterOperators(condition: unknown): condition is Record<string, unknown> {
  if (condition === null || typeof condition !== "object" || Array.isArray(condition)) return false;
  if (isValueMarker(condition)) return false;
  const keys = Object.keys(condition);
  return keys.length > 0 && keys.every((key) => key.startsWith("$"));
}
