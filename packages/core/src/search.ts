import { FlamingoError, type VectorFieldSpec, type VectorMetric } from "@flamingo/protocol";

function getDottedField(data: Record<string, unknown>, fieldPath: string): unknown {
  const parts = fieldPath.split(".");
  let cur: unknown = data;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object" || Array.isArray(cur)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Extract plain searchable text for a full-text indexed field path.
 * Supports string values or arrays of strings (e.g. tags/paragraphs).
 */
export function extractFullTextValue(data: Record<string, unknown>, fieldPath: string): string | null {
  const val = getDottedField(data, fieldPath);
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(val)) {
    const joined = val
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .join(" ");
    return joined.length > 0 ? joined : null;
  }
  return null;
}

/**
 * Extract and validate a numeric vector at `fieldPath` against a configured `VectorFieldSpec`.
 * Accepts either a plain `number[]` or `{ $vector: number[] }`.
 */
export function extractVectorValue(
  data: Record<string, unknown>,
  fieldPath: string,
  spec: VectorFieldSpec,
): number[] | null {
  const raw = getDottedField(data, fieldPath);
  if (raw === undefined || raw === null) return null;

  let arr: unknown = raw;
  if (!Array.isArray(raw) && typeof raw === "object" && "$vector" in (raw as Record<string, unknown>)) {
    arr = (raw as { $vector: unknown }).$vector;
  }
  if (!Array.isArray(arr)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Vector field '${fieldPath}' must be an array of ${spec.dimensions} finite numbers.`,
      { details: { field: fieldPath, expectedDimensions: spec.dimensions } },
    );
  }
  if (arr.length !== spec.dimensions) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Vector field '${fieldPath}' expected ${spec.dimensions} dimensions, received ${arr.length}.`,
      { details: { field: fieldPath, expectedDimensions: spec.dimensions, actualDimensions: arr.length } },
    );
  }
  const nums = new Array<number>(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const n = arr[i];
    if (typeof n !== "number" || !Number.isFinite(n)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Vector field '${fieldPath}' contains a non-finite number at index ${i}.`,
        { details: { field: fieldPath, index: i } },
      );
    }
    nums[i] = n;
  }
  return nums;
}

/** Encode a float vector into compact little-endian IEEE-754 Float32 bytes (4 bytes / dim). */
export function encodeFloat32Vector(values: readonly number[]): Uint8Array {
  const buf = new ArrayBuffer(values.length * 4);
  const view = new DataView(buf);
  for (let i = 0; i < values.length; i++) {
    view.setFloat32(i * 4, values[i]!, true);
  }
  return new Uint8Array(buf);
}

/** Decode little-endian IEEE-754 Float32 bytes back into a Float32Array. */
export function decodeFloat32Vector(raw: Uint8Array | ArrayBuffer): Float32Array {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  const count = Math.floor(bytes.byteLength / 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

/**
 * Compute vector similarity score where HIGHER is ALWAYS MORE SIMILAR:
 * - `cosine`: cosine similarity in `[-1, 1]`
 * - `dot`: inner product
 * - `l2`: negative Euclidean distance (`0` is exact match; negative values are farther)
 */
export function computeVectorScore(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  metric: VectorMetric = "cosine",
): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return -Infinity;

  if (metric === "l2") {
    let sumSq = 0;
    for (let i = 0; i < len; i++) {
      const d = (a[i] ?? 0) - (b[i] ?? 0);
      sumSq += d * d;
    }
    return -Math.sqrt(sumSq);
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    if (metric === "cosine") {
      normA += av * av;
      normB += bv * bv;
    }
  }
  if (metric === "dot") return dot;
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Convert arbitrary user/agent full-text search text into a safe SQLite FTS5 MATCH expression.
 * Preserves double-quoted phrases and trailing `*` prefix matching while safely escaping punctuation.
 */
export function buildSafeFts5Query(raw: string): string {
  const tokens: string[] = [];
  const tokenRe = /"([^"]+)"|([^\s]+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(raw)) !== null) {
    if (match[1] !== undefined) {
      const phrase = match[1].replace(/"/g, " ").trim();
      if (phrase) tokens.push(`"${phrase}"`);
    } else if (match[2] !== undefined) {
      const word = match[2];
      const hasPrefix = word.endsWith("*") && word.length > 1;
      const core = (hasPrefix ? word.slice(0, -1) : word).replace(/[^\p{L}\p{N}_]/gu, " ").trim();
      if (!core) continue;
      for (const part of core.split(/\s+/)) {
        if (!part) continue;
        tokens.push(hasPrefix ? `"${part}"*` : `"${part}"`);
      }
    }
  }
  return tokens.join(" ");
}
