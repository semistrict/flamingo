import {
  FlamingoError,
  listElementKey,
  type SiteRefMarker,
  type ExpandedAsset,
  type RefOnDelete,
  type UserMarker,
} from "@flamingo/protocol";

export interface ExtractedRef {
  fieldPath: string;
  targetPath: string;
  onDelete: RefOnDelete;
}

export interface ExtractedSiteRef {
  fieldPath: string;
  targetSiteId: string;
  targetOrgId?: string;
  targetPath: string | null;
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

export function isSiteRefMarker(v: unknown): v is SiteRefMarker {
  return isPlainObject(v) && typeof v.$siteRef === "string" && v.$siteRef.length > 0;
}

export function isUserMarker(v: unknown): v is UserMarker {
  return isPlainObject(v) && typeof v.$user === "string" && v.$user.length > 0;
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

/** Recursively extract all `$siteRef` cross-site markers anywhere in a document payload. */
export function extractSiteRefs(data: unknown): ExtractedSiteRef[] {
  const refs: ExtractedSiteRef[] = [];
  const walk = (node: unknown, prefix: string): void => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], prefix ? `${prefix}[${i}]` : `[${i}]`);
      }
      return;
    }
    if (!isPlainObject(node)) return;
    if (isSiteRefMarker(node)) {
      refs.push({
        fieldPath: prefix,
        targetSiteId: node.$siteRef,
        targetOrgId: typeof node.orgId === "string" ? node.orgId : undefined,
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

/** Every person (`$user`) a document names, anywhere in it. */
export function extractUserMarkers(data: unknown): UserMarker[] {
  if (Array.isArray(data)) return data.flatMap(extractUserMarkers);
  if (!isPlainObject(data)) return [];
  if (isUserMarker(data)) return [data];
  return Object.values(data).flatMap(extractUserMarkers);
}

/** Rebuild a document, replacing every `$siteRef` marker (anywhere in it) with `map(marker)`. */
export function mapSiteRefs(data: Record<string, unknown>, map: (ref: SiteRefMarker) => SiteRefMarker): Record<string, unknown> {
  return mapMarkers(data, isSiteRefMarker, map);
}

/** Rebuild a document, replacing every `$user` marker (anywhere in it) with `map(marker)`. */
export function mapUserMarkers(data: Record<string, unknown>, map: (user: UserMarker) => UserMarker): Record<string, unknown> {
  return mapMarkers(data, isUserMarker, map);
}

function mapMarkers<Marker>(
  data: Record<string, unknown>,
  isMarker: (value: unknown) => value is Marker,
  map: (marker: Marker) => Marker,
): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isPlainObject(node)) return node;
    if (isMarker(node)) return map(node);
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
  };
  return walk(data) as Record<string, unknown>;
}

/**
 * Validate and auto-enrich `$siteRef` markers on write with server-verified metadata
 * (`orgId`, `name`, `linkedAt`).
 */
export async function processSiteRefsForWrite(
  data: Record<string, unknown>,
  resolveTargetSite: (
    ref: ExtractedSiteRef,
  ) => Promise<{ orgId: string; siteId: string; name: string }>,
  nowIso: string,
): Promise<Record<string, unknown>> {
  const walk = async (node: unknown, prefix: string): Promise<unknown> => {
    if (Array.isArray(node)) {
      return Promise.all(
        node.map((item, i) => walk(item, prefix ? `${prefix}[${i}]` : `[${i}]`)),
      );
    }
    if (!isPlainObject(node)) return node;
    if (isSiteRefMarker(node)) {
      const targetPath = typeof node.path === "string" && node.path.length > 0 ? node.path : null;
      const extracted: ExtractedSiteRef = {
        fieldPath: prefix,
        targetSiteId: node.$siteRef,
        targetOrgId: typeof node.orgId === "string" ? node.orgId : undefined,
        targetPath,
      };
      const meta = await resolveTargetSite(extracted);
      const linkedAt =
        typeof node.linkedAt === "string" && node.linkedAt.length > 0 ? node.linkedAt : nowIso;
      const enriched: SiteRefMarker = {
        $siteRef: meta.siteId,
        orgId: meta.orgId,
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

/** Clear only references that explicitly opt into nullification for this target. */
export function nullifyRefsToTarget(
  data: Record<string, unknown>,
  targetPath: string,
): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (!isPlainObject(node)) return node;
    if (isRefMarker(node) && node.$ref === targetPath && node.$onDelete === "nullify") {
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
        const sum = (typeof cur === "number" ? cur : 0) + rawVal.$inc;
        if (!Number.isFinite(sum)) {
          throw new FlamingoError("INVALID_QUERY", `$inc on '${key}' overflowed to a non-finite number.`);
        }
        next[key] = sum;
        continue;
      }
      if ("$addUnique" in rawVal) {
        if (!Array.isArray(rawVal.$addUnique)) {
          throw new FlamingoError("INVALID_QUERY", `$addUnique on '${key}' must be an array.`);
        }
        const cur = Array.isArray(next[key]) ? [...(next[key] as unknown[])] : [];
        const held = new Set(cur.map(listElementKey));
        for (const item of rawVal.$addUnique) {
          const itemKey = listElementKey(item);
          if (held.has(itemKey)) continue;
          held.add(itemKey);
          cur.push(item);
        }
        next[key] = cur;
        continue;
      }
      if ("$remove" in rawVal) {
        if (!Array.isArray(rawVal.$remove)) {
          throw new FlamingoError("INVALID_QUERY", `$remove on '${key}' must be an array.`);
        }
        const removeSet = new Set(rawVal.$remove.map(listElementKey));
        const cur = Array.isArray(next[key]) ? (next[key] as unknown[]) : [];
        next[key] = cur.filter((existingItem) => !removeSet.has(listElementKey(existingItem)));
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
