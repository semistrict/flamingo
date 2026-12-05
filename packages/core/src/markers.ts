import {
  FlamingoError,
  type DbRefMarker,
  type ExpandedAsset,
  type RefOnDelete,
} from "@flamingo/protocol";

export interface ExtractedRef {
  fieldPath: string;
  targetPath: string;
  onDelete: RefOnDelete;
}

export interface ExtractedDbRef {
  fieldPath: string;
  targetDatabaseId: string;
  targetTenantId?: string;
  targetPath: string | null;
}

export interface IndexEntryValue {
  field: string;
  valType: 1 | 2 | 3; // 1 = number/ts, 2 = string/ref, 3 = boolean (0/1 in valNum)
  valNum: number | null;
  valText: string | null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function isAssetMarker(v: unknown): v is { $asset: string } {
  return isPlainObject(v) && typeof v.$asset === "string" && v.$asset.length > 0;
}

export function isRefMarker(
  v: unknown,
): v is { $ref: string; $onDelete?: RefOnDelete } {
  return isPlainObject(v) && typeof v.$ref === "string" && v.$ref.length > 0;
}

export function isDbRefMarker(v: unknown): v is DbRefMarker {
  return isPlainObject(v) && typeof v.$dbRef === "string" && v.$dbRef.length > 0;
}

export function isTimestampMarker(v: unknown): v is { $ts: string } {
  return isPlainObject(v) && typeof v.$ts === "string" && v.$ts.length > 0;
}

/** Recursively extract unique `$asset` IDs referenced anywhere in a document payload. */
export function extractAssetIds(data: unknown): string[] {
  const found = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!isPlainObject(node)) return;
    if (isAssetMarker(node)) {
      found.add(node.$asset);
      return;
    }
    for (const val of Object.values(node)) {
      walk(val);
    }
  };
  walk(data);
  return [...found];
}

/** Recursively extract all `$ref` markers anywhere in a document payload. */
export function extractRefs(data: unknown): ExtractedRef[] {
  const refs: ExtractedRef[] = [];
  const walk = (node: unknown, prefix: string): void => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], prefix ? `${prefix}[${i}]` : `[${i}]`);
      }
      return;
    }
    if (!isPlainObject(node)) return;
    if (isRefMarker(node)) {
      const onDelete = node.$onDelete ?? "none";
      if (!["none", "cascade", "restrict", "nullify"].includes(onDelete)) {
        throw new FlamingoError("INVALID_QUERY", `Invalid $onDelete policy '${String(onDelete)}'.`);
      }
      refs.push({ fieldPath: prefix, targetPath: node.$ref, onDelete });
      return;
    }
    for (const [key, val] of Object.entries(node)) {
      walk(val, prefix ? `${prefix}.${key}` : key);
    }
  };
  walk(data, "");
  return refs;
}

/** Recursively extract all `$dbRef` cross-database markers anywhere in a document payload. */
export function extractDbRefs(data: unknown): ExtractedDbRef[] {
  const refs: ExtractedDbRef[] = [];
  const walk = (node: unknown, prefix: string): void => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], prefix ? `${prefix}[${i}]` : `[${i}]`);
      }
      return;
    }
    if (!isPlainObject(node)) return;
    if (isDbRefMarker(node)) {
      refs.push({
        fieldPath: prefix,
        targetDatabaseId: node.$dbRef,
        targetTenantId: typeof node.tenantId === "string" ? node.tenantId : undefined,
        targetPath: typeof node.path === "string" && node.path.length > 0 ? node.path : null,
      });
      return;
    }
    for (const [key, val] of Object.entries(node)) {
      walk(val, prefix ? `${prefix}.${key}` : key);
    }
  };
  walk(data, "");
  return refs;
}

/** Rebuild a document, replacing every `$dbRef` marker (anywhere in it) with `map(marker)`. */
export function mapDbRefs(data: Record<string, unknown>, map: (ref: DbRefMarker) => DbRefMarker): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isPlainObject(node)) return node;
    if (isDbRefMarker(node)) return map(node);
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
  };
  return walk(data) as Record<string, unknown>;
}

/**
 * Validate and auto-enrich `$dbRef` markers on write with server-verified metadata
 * (`tenantId`, `name`, `linkedAt`).
 */
export async function processDbRefsForWrite(
  data: Record<string, unknown>,
  resolveTargetDb: (
    ref: ExtractedDbRef,
  ) => Promise<{ tenantId: string; databaseId: string; name: string }>,
  nowIso: string,
): Promise<Record<string, unknown>> {
  const walk = async (node: unknown, prefix: string): Promise<unknown> => {
    if (Array.isArray(node)) {
      return Promise.all(
        node.map((item, i) => walk(item, prefix ? `${prefix}[${i}]` : `[${i}]`)),
      );
    }
    if (!isPlainObject(node)) return node;
    if (isDbRefMarker(node)) {
      const targetPath = typeof node.path === "string" && node.path.length > 0 ? node.path : null;
      const extracted: ExtractedDbRef = {
        fieldPath: prefix,
        targetDatabaseId: node.$dbRef,
        targetTenantId: typeof node.tenantId === "string" ? node.tenantId : undefined,
        targetPath,
      };
      const meta = await resolveTargetDb(extracted);
      const linkedAt =
        typeof node.linkedAt === "string" && node.linkedAt.length > 0 ? node.linkedAt : nowIso;
      const enriched: DbRefMarker = {
        $dbRef: meta.databaseId,
        tenantId: meta.tenantId,
        name: meta.name,
        ...(targetPath ? { path: targetPath } : {}),
        linkedAt,
      };
      return enriched;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = await walk(v, prefix ? `${prefix}.${k}` : k);
    }
    return out;
  };

  return (await walk(data, "")) as Record<string, unknown>;
}

/** Recursively replace `$asset` markers with expanded signed GET asset objects. */
export async function expandAssetsInData(
  data: Record<string, unknown>,
  resolveAsset: (assetId: string) => Promise<ExpandedAsset | null>,
): Promise<Record<string, unknown>> {
  const walk = async (node: unknown): Promise<unknown> => {
    if (Array.isArray(node)) {
      return Promise.all(node.map((item) => walk(item)));
    }
    if (!isPlainObject(node)) return node;
    if (isAssetMarker(node)) {
      const expanded = await resolveAsset(node.$asset);
      return expanded ?? node;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = await walk(v);
    }
    return out;
  };
  return (await walk(data)) as Record<string, unknown>;
}

/** Nullify any `$ref` pointing to `targetPath` inside a document (used for `$onDelete: 'nullify'`). */
export function nullifyRefsToTarget(
  data: Record<string, unknown>,
  targetPath: string,
): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map((item) => (isRefMarker(item) && item.$ref === targetPath ? null : walk(item)));
    }
    if (!isPlainObject(node)) return node;
    if (isRefMarker(node) && node.$ref === targetPath) {
      return null;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = walk(v);
    }
    return out;
  };
  return walk(data) as Record<string, unknown>;
}

/**
 * Extract top-level scalar/array/timestamp/ref values for automatic single-field indexing,
 * skipping any field listed in `unindexedFields`.
 */
/** Index keys keep this many leading characters of a string (and of `$ref` / `$dbRef` targets). */
export const MAX_INDEXED_STRING_LENGTH = 512;
/** Bump when index entries change shape: databases with older entries rebuild them before using them. */
export const INDEX_FORMAT_VERSION = 2;

export function extractIndexEntries(
  data: Record<string, unknown>,
  unindexedFields: readonly string[] = [],
): IndexEntryValue[] {
  const excluded = new Set(unindexedFields);
  const entries: IndexEntryValue[] = [];

  const pushScalar = (field: string, val: unknown): void => {
    if (typeof val === "number" && Number.isFinite(val)) {
      entries.push({ field, valType: 1, valNum: val, valText: null });
    } else if (typeof val === "string") {
      // Truncate overly long strings in index key to avoid B-tree bloat
      entries.push({ field, valType: 2, valNum: null, valText: val.slice(0, MAX_INDEXED_STRING_LENGTH) });
    } else if (typeof val === "boolean") {
      entries.push({ field, valType: 3, valNum: val ? 1 : 0, valText: null });
    } else if (isTimestampMarker(val)) {
      const ms = Date.parse(val.$ts);
      if (Number.isFinite(ms)) {
        entries.push({ field, valType: 1, valNum: ms, valText: null });
      }
    } else if (isRefMarker(val)) {
      entries.push({ field, valType: 2, valNum: null, valText: val.$ref.slice(0, MAX_INDEXED_STRING_LENGTH) });
    } else if (isDbRefMarker(val)) {
      entries.push({ field, valType: 2, valNum: null, valText: val.$dbRef.slice(0, MAX_INDEXED_STRING_LENGTH) });
    }
  };

  for (const [field, val] of Object.entries(data)) {
    if (excluded.has(field)) continue;
    if (Array.isArray(val)) {
      for (const item of val) {
        pushScalar(field, item);
      }
    } else {
      pushScalar(field, val);
    }
  }
  return entries;
}

/**
 * Apply atomic write operators (`$inc`, `$addUnique`, `$remove`, `$unset`, `$serverTimestamp`)
 * onto a cloned copy of `existing`.
 */
export function applyAtomicPatch(
  existing: Record<string, unknown>,
  patch: Record<string, unknown>,
  nowIso: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = structuredClone(existing);

  for (const [key, rawVal] of Object.entries(patch)) {
    if (isPlainObject(rawVal)) {
      if ("$unset" in rawVal && rawVal.$unset === true) {
        delete next[key];
        continue;
      }
      if ("$serverTimestamp" in rawVal && rawVal.$serverTimestamp === true) {
        next[key] = { $ts: nowIso };
        continue;
      }
      if ("$identity" in rawVal && rawVal.$identity === true && Object.keys(rawVal).length === 1) {
        next[key] = { $identity: true };
        continue;
      }
      if ("$inc" in rawVal) {
        if (typeof rawVal.$inc !== "number" || !Number.isFinite(rawVal.$inc)) {
          throw new FlamingoError("INVALID_QUERY", `$inc on '${key}' must be a finite number.`);
        }
        const cur = next[key];
        if (cur !== undefined && typeof cur !== "number") {
          throw new FlamingoError("INVALID_QUERY", `Cannot apply $inc to non-numeric field '${key}'.`);
        }
        next[key] = (typeof cur === "number" ? cur : 0) + rawVal.$inc;
        continue;
      }
      if ("$addUnique" in rawVal) {
        if (!Array.isArray(rawVal.$addUnique)) {
          throw new FlamingoError("INVALID_QUERY", `$addUnique on '${key}' must be an array.`);
        }
        const cur = Array.isArray(next[key]) ? [...(next[key] as unknown[])] : [];
        for (const item of rawVal.$addUnique) {
          const serialized = JSON.stringify(item);
          if (!cur.some((existingItem) => JSON.stringify(existingItem) === serialized)) {
            cur.push(item);
          }
        }
        next[key] = cur;
        continue;
      }
      if ("$remove" in rawVal) {
        if (!Array.isArray(rawVal.$remove)) {
          throw new FlamingoError("INVALID_QUERY", `$remove on '${key}' must be an array.`);
        }
        const removeSet = new Set(rawVal.$remove.map((item) => JSON.stringify(item)));
        const cur = Array.isArray(next[key]) ? (next[key] as unknown[]) : [];
        next[key] = cur.filter((existingItem) => !removeSet.has(JSON.stringify(existingItem)));
        continue;
      }
    }
    next[key] = resolveInlineServerTimestamps(rawVal, nowIso);
  }
  return next;
}

/** Resolve any `{ $serverTimestamp: true }` inside newly created document payloads. */
export function resolveInlineServerTimestamps<T>(value: T, nowIso: string): T {
  if (Array.isArray(value)) {
    return value.map((item) => resolveInlineServerTimestamps(item, nowIso)) as T;
  }
  if (!isPlainObject(value)) return value;
  if ("$serverTimestamp" in value && value.$serverTimestamp === true && Object.keys(value).length === 1) {
    return { $ts: nowIso } as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = resolveInlineServerTimestamps(v, nowIso);
  }
  return out as T;
}
