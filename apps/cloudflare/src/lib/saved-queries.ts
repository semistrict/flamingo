export const SAVED_QUERIES_LIMIT = 50;
export const SAVED_QUERY_NAME_MAX_LENGTH = 60;
export const SAVED_QUERY_MAX_LENGTH = 500;

export interface SavedInspectorQuery {
  id: string;
  name: string;
  collection: string;
  query: string;
  createdAt: string;
  updatedAt: string;
}

export interface SaveInspectorQueryInput {
  name: string;
  collection: string;
  query: string;
}

export type SaveInspectorQueryResult =
  | {
      ok: true;
      query: SavedInspectorQuery;
      queries: SavedInspectorQuery[];
      updated: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export function getSavedQueriesStorageKey(databaseId: string): string {
  return `flamingo:saved-queries:${databaseId}`;
}

function getSafeStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function createSavedQueryId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `sq_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function isSavedInspectorQuery(value: unknown): value is SavedInspectorQuery {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === "string" &&
    obj.id.length > 0 &&
    typeof obj.name === "string" &&
    obj.name.trim().length > 0 &&
    typeof obj.collection === "string" &&
    obj.collection.trim().length > 0 &&
    typeof obj.query === "string" &&
    obj.query.length > 0 &&
    typeof obj.createdAt === "string" &&
    typeof obj.updatedAt === "string"
  );
}

function persistSavedQueries(
  storage: Storage,
  databaseId: string,
  queries: readonly SavedInspectorQuery[],
): { ok: true } | { ok: false; error: string } {
  try {
    storage.setItem(getSavedQueriesStorageKey(databaseId), JSON.stringify(queries));
    return { ok: true };
  } catch {
    return { ok: false, error: "Browser storage is full or unavailable." };
  }
}

function sortByUpdatedDesc(queries: SavedInspectorQuery[]): SavedInspectorQuery[] {
  return queries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Load saved inspector queries for a database from localStorage.
 * Resilient to SSR, malformed JSON, and storage access errors.
 */
export function loadSavedQueries(databaseId: string): SavedInspectorQuery[] {
  if (!databaseId) return [];
  const storage = getSafeStorage();
  if (!storage) return [];

  try {
    const raw = storage.getItem(getSavedQueriesStorageKey(databaseId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid = parsed.filter(isSavedInspectorQuery);
    return sortByUpdatedDesc(valid).slice(0, SAVED_QUERIES_LIMIT);
  } catch {
    return [];
  }
}

/**
 * Validate and save an inspector query for a database. Updates an existing entry
 * when the trimmed name (case-insensitive) and collection match.
 */
export function saveQuery(
  databaseId: string,
  input: SaveInspectorQueryInput,
  now: Date = new Date(),
): SaveInspectorQueryResult {
  if (!databaseId) {
    return { ok: false, error: "Database ID is required." };
  }

  const name = input.name.trim();
  const collection = input.collection.trim();
  const query = input.query.trim();

  if (name.length === 0) {
    return { ok: false, error: "Query name is required." };
  }
  if (name.length > SAVED_QUERY_NAME_MAX_LENGTH) {
    return {
      ok: false,
      error: `Query name must be ${SAVED_QUERY_NAME_MAX_LENGTH} characters or fewer.`,
    };
  }
  if (collection.length === 0) {
    return { ok: false, error: "Collection is required." };
  }
  if (query.length === 0) {
    return { ok: false, error: "Query cannot be empty." };
  }
  if (query.length > SAVED_QUERY_MAX_LENGTH) {
    return {
      ok: false,
      error: `Query must be ${SAVED_QUERY_MAX_LENGTH} characters or fewer.`,
    };
  }

  const storage = getSafeStorage();
  if (!storage) {
    return { ok: false, error: "Browser storage is unavailable." };
  }

  const timestamp = Number.isNaN(now.getTime()) ? new Date().toISOString() : now.toISOString();
  const existing = loadSavedQueries(databaseId);
  const nameLower = name.toLowerCase();
  const matchIndex = existing.findIndex(
    (item) => item.collection === collection && item.name.toLowerCase() === nameLower,
  );

  let saved: SavedInspectorQuery;
  let updated = false;
  let next: SavedInspectorQuery[];

  if (matchIndex >= 0) {
    const prev = existing[matchIndex]!;
    saved = {
      ...prev,
      name,
      query,
      updatedAt: timestamp,
    };
    updated = true;
    next = sortByUpdatedDesc([saved, ...existing.filter((_, idx) => idx !== matchIndex)]);
  } else {
    if (existing.length >= SAVED_QUERIES_LIMIT) {
      return {
        ok: false,
        error: `You can save up to ${SAVED_QUERIES_LIMIT} queries per database. Delete one to add another.`,
      };
    }
    saved = {
      id: createSavedQueryId(),
      name,
      collection,
      query,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    next = sortByUpdatedDesc([saved, ...existing]);
  }

  const writeResult = persistSavedQueries(storage, databaseId, next);
  if (!writeResult.ok) {
    return writeResult;
  }

  return { ok: true, query: saved, queries: next, updated };
}

/**
 * Delete a saved inspector query by ID and return the remaining list.
 */
export function deleteSavedQuery(databaseId: string, id: string): SavedInspectorQuery[] {
  if (!databaseId) return [];
  const existing = loadSavedQueries(databaseId);
  const next = existing.filter((item) => item.id !== id);
  const storage = getSafeStorage();
  if (storage && next.length !== existing.length) {
    persistSavedQueries(storage, databaseId, next);
  }
  return next;
}

/**
 * Build a shareable Records Inspector URL preserving the pathname (and origin
 * when provided) with `collection` and `q` query params.
 */
export function buildShareableInspectorQueryUrl(
  originPath: string,
  collection: string,
  query: string,
): string {
  const trimmedCollection = collection.trim();
  const trimmedQuery = query.trim();
  const params = new URLSearchParams();
  if (trimmedCollection) params.set("collection", trimmedCollection);
  if (trimmedQuery) params.set("q", trimmedQuery);
  const qs = params.toString();

  let base: string;
  if (/^https?:\/\//i.test(originPath)) {
    const parsed = new URL(originPath);
    base = `${parsed.origin}${parsed.pathname}`;
  } else {
    const withoutHash = originPath.split("#", 1)[0] ?? "";
    base = withoutHash.split("?", 1)[0] || "/";
  }

  return qs ? `${base}?${qs}` : base;
}
