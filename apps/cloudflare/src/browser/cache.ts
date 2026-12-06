/**
 * Scoped IndexedDB cache hosted in the trusted Flamingo shell (`/sites/:orgId/:databaseId/...`).
 *
 * Sandboxed pages have opaque origins (`Origin: null`) and cannot access IndexedDB directly.
 * Exposing this cache over the shell's Cap'n Web `MessagePort` lets pages hydrate live queries
 * in <5ms and resume with `afterSeq` deltas while strictly isolating each
 * `(tenantId, databaseId, viewer)` partition under a per-scope LRU byte budget.
 */

const DB_NAME = "flamingo-site-cache";
const DB_VERSION = 1;
const STORE_NAME = "entries";
const SCOPE_INDEX = "byScope";

const MAX_KEY_CHARS = 512;
const MAX_ENTRY_BYTES = 1024 * 1024; // 1 MiB
const MAX_SCOPE_BYTES = 5 * 1024 * 1024; // 5 MiB per (tenant, db, viewer)

interface CacheEntry {
  fullKey: string;
  scope: string;
  value: string;
  bytes: number;
  accessedAt: number;
}

export interface ScopedShellCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

function byteSize(text: string): number {
  return text.length * 2;
}

function openCacheDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "fullKey" });
        store.createIndex(SCOPE_INDEX, "scope", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
  });
}

function reqPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export function createScopedShellCache(
  tenantId: string,
  databaseId: string,
  viewerUid: string | null,
  namespace?: string,
): ScopedShellCache {
  const scope = namespace
    ? `${tenantId}\0${databaseId}\0${viewerUid ?? "anonymous"}\0${namespace}`
    : `${tenantId}\0${databaseId}\0${viewerUid ?? "anonymous"}`;
  const fullKeyOf = (key: string) => `${scope}\0${key}`;

  // Fallback in-memory store if IndexedDB is blocked (e.g. private browsing).
  const fallback = new Map<string, { value: string; bytes: number; accessedAt: number }>();
  let dbPromise: Promise<IDBDatabase> | null = null;
  let idbBroken = false;

  const getDb = async (): Promise<IDBDatabase | null> => {
    if (idbBroken) return null;
    if (!dbPromise) {
      dbPromise = openCacheDb().catch(() => {
        idbBroken = true;
        return null as unknown as IDBDatabase;
      });
    }
    const db = await dbPromise;
    return idbBroken || !db ? null : db;
  };

  const validKey = (key: unknown): key is string =>
    typeof key === "string" && key.length > 0 && key.length <= MAX_KEY_CHARS;

  return {
    async get(key: string): Promise<string | null> {
      if (!validKey(key)) return null;
      const db = await getDb();
      if (!db) {
        const hit = fallback.get(key);
        if (!hit) return null;
        hit.accessedAt = Date.now();
        return hit.value;
      }
      try {
        // Single readwrite transaction so a concurrent delete/clear in another tab cannot be resurrected.
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const entry = (await reqPromise(store.get(fullKeyOf(key)))) as CacheEntry | undefined;
        if (!entry) return null;
        store.put({ ...entry, accessedAt: Date.now() });
        await txDone(tx);
        return entry.value;
      } catch {
        return fallback.get(key)?.value ?? null;
      }
    },

    async set(key: string, value: string): Promise<void> {
      if (!validKey(key) || typeof value !== "string") return;
      const bytes = byteSize(value);
      if (bytes > MAX_ENTRY_BYTES) return;

      const db = await getDb();
      if (!db) {
        fallback.set(key, { value, bytes, accessedAt: Date.now() });
        let total = 0;
        for (const item of fallback.values()) total += item.bytes;
        if (total > MAX_SCOPE_BYTES) {
          const sorted = [...fallback.entries()].sort((a, b) => a[1].accessedAt - b[1].accessedAt);
          for (const [k, item] of sorted) {
            if (total <= MAX_SCOPE_BYTES) break;
            if (k === key) continue;
            fallback.delete(k);
            total -= item.bytes;
          }
        }
        return;
      }

      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const index = store.index(SCOPE_INDEX);
        const existing = (await reqPromise(index.getAll(IDBKeyRange.only(scope)))) as CacheEntry[];
        const targetKey = fullKeyOf(key);

        let totalBytes = bytes;
        const others: CacheEntry[] = [];
        for (const item of existing) {
          if (item.fullKey === targetKey) continue;
          totalBytes += item.bytes;
          others.push(item);
        }

        if (totalBytes > MAX_SCOPE_BYTES) {
          others.sort((a, b) => a.accessedAt - b.accessedAt);
          for (const victim of others) {
            if (totalBytes <= MAX_SCOPE_BYTES) break;
            store.delete(victim.fullKey);
            totalBytes -= victim.bytes;
          }
        }

        const nextEntry: CacheEntry = {
          fullKey: targetKey,
          scope,
          value,
          bytes,
          accessedAt: Date.now(),
        };
        store.put(nextEntry);
        await txDone(tx);
      } catch {
        // Ignore quota / transient IDB write errors; cache is strictly best-effort.
      }
    },

    async delete(key: string): Promise<void> {
      if (!validKey(key)) return;
      fallback.delete(key);
      const db = await getDb();
      if (!db) return;
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(fullKeyOf(key));
        await txDone(tx);
      } catch {
        // Best-effort.
      }
    },

    async clear(): Promise<void> {
      fallback.clear();
      const db = await getDb();
      if (!db) return;
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const keys = (await reqPromise(store.index(SCOPE_INDEX).getAllKeys(IDBKeyRange.only(scope)))) as IDBValidKey[];
        for (const k of keys) store.delete(k);
        await txDone(tx);
      } catch {
        // Best-effort.
      }
    },
  };
}
