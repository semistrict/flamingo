/**
 * Pluggable key-value cache seam for `FlamingoClient`:
 * - Hosted pages (`createSiteClient`) use `BridgeCacheStorage` over the shell's Cap'n Web `MessagePort`
 *   backed by scoped, LRU-capped IndexedDB on Flamingo's origin.
 * - Direct browser apps (`createClient`) use `IndexedDBCacheStorage`.
 * - Node, Workers, and unit tests use `InMemoryCacheStorage` (or disable caching with `cache: false`).
 */

export interface FlamingoCacheStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

export class InMemoryCacheStorage implements FlamingoCacheStorage {
  private readonly store = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async clear(): Promise<void> {
    this.store.clear();
  }
}

const IDB_NAME = "flamingo-client-cache";
const IDB_VERSION = 1;
const IDB_STORE = "entries";
const IDB_SCOPE_INDEX = "byScope";
const MAX_ENTRY_BYTES = 1024 * 1024;
const MAX_SCOPE_BYTES = 5 * 1024 * 1024;

interface IdbEntry {
  fullKey: string;
  scope: string;
  value: string;
  bytes: number;
  accessedAt: number;
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

function idbTx(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/** Direct browser IndexedDB cache partitioned by `(apiOrigin, tenantId, databaseId, viewerScope)`. */
export class IndexedDBCacheStorage implements FlamingoCacheStorage {
  private readonly scope: string;
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private broken = false;

  constructor(apiOrigin: string, tenantId: string, databaseId: string, viewerScope: string) {
    this.scope = `${apiOrigin}\0${tenantId}\0${databaseId}\0${viewerScope}`;
  }

  private fullKey(key: string): string {
    return `${this.scope}\0${key}`;
  }

  private async open(): Promise<IDBDatabase | null> {
    if (this.broken || typeof indexedDB === "undefined") return null;
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
        try {
          const req = indexedDB.open(IDB_NAME, IDB_VERSION);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(IDB_STORE)) {
              const store = db.createObjectStore(IDB_STORE, { keyPath: "fullKey" });
              store.createIndex(IDB_SCOPE_INDEX, "scope", { unique: false });
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => {
            this.broken = true;
            resolve(null);
          };
        } catch {
          this.broken = true;
          resolve(null);
        }
      });
    }
    return this.dbPromise;
  }

  async get(key: string): Promise<string | null> {
    const db = await this.open();
    if (!db) return null;
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const entry = (await idbReq(tx.objectStore(IDB_STORE).get(this.fullKey(key)))) as IdbEntry | undefined;
      return entry?.value ?? null;
    } catch {
      return null;
    }
  }

  async set(key: string, value: string): Promise<void> {
    const bytes = value.length * 2;
    if (bytes > MAX_ENTRY_BYTES) return;
    const db = await this.open();
    if (!db) return;
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      const existing = (await idbReq(store.index(IDB_SCOPE_INDEX).getAll(IDBKeyRange.only(this.scope)))) as IdbEntry[];
      const targetKey = this.fullKey(key);
      let total = bytes;
      const others: IdbEntry[] = [];
      for (const item of existing) {
        if (item.fullKey === targetKey) continue;
        total += item.bytes;
        others.push(item);
      }
      if (total > MAX_SCOPE_BYTES) {
        others.sort((a, b) => a.accessedAt - b.accessedAt);
        for (const victim of others) {
          if (total <= MAX_SCOPE_BYTES) break;
          store.delete(victim.fullKey);
          total -= victim.bytes;
        }
      }
      store.put({ fullKey: targetKey, scope: this.scope, value, bytes, accessedAt: Date.now() } satisfies IdbEntry);
      await idbTx(tx);
    } catch {
      // Best-effort cache.
    }
  }

  async delete(key: string): Promise<void> {
    const db = await this.open();
    if (!db) return;
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(this.fullKey(key));
      await idbTx(tx);
    } catch {
      // Best-effort cache.
    }
  }

  async clear(): Promise<void> {
    const db = await this.open();
    if (!db) return;
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      const keys = (await idbReq(store.index(IDB_SCOPE_INDEX).getAllKeys(IDBKeyRange.only(this.scope)))) as IDBValidKey[];
      for (const k of keys) store.delete(k);
      await idbTx(tx);
    } catch {
      // Best-effort cache.
    }
  }
}
