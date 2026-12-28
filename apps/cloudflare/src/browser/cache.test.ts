import { afterEach, describe, expect, it } from "vitest";
import { createScopedShellCache, isCacheDisabledVersion } from "./cache.ts";
import { DEFAULT_CLIENT_CACHE_VERSION, resolveClientCacheVersion } from "../sites/shell-config.ts";

interface FakeEntry {
  fullKey: string;
  scope: string;
  value: string;
  bytes: number;
  accessedAt: number;
}

function createFakeIndexedDb() {
  const rows = new Map<string, FakeEntry>();

  const makeReq = <T>(getValue: () => T) => {
    const req: { result?: T; error?: Error; onsuccess?: () => void; onerror?: () => void } = {};
    queueMicrotask(() => {
      try {
        req.result = getValue();
        req.onsuccess?.();
      } catch (err) {
        req.error = err as Error;
        req.onerror?.();
      }
    });
    return req as unknown as IDBRequest<T>;
  };

  const db = {
    objectStoreNames: { contains: (name: string) => name === "entries" },
    createObjectStore: () => ({ createIndex: () => {} }),
    transaction: () => {
      const tx: {
        oncomplete?: () => void;
        onerror?: () => void;
        onabort?: () => void;
        objectStore: () => unknown;
      } = {
        objectStore: () => ({
          get: (key: string) => makeReq(() => rows.get(key)),
          put: (entry: FakeEntry) => {
            rows.set(entry.fullKey, entry);
          },
          delete: (key: string) => {
            rows.delete(key);
          },
          clear: () => {
            rows.clear();
          },
          index: () => ({
            getAll: (range: { only: string }) =>
              makeReq(() => [...rows.values()].filter((r) => r.scope === range.only)),
            getAllKeys: (range: { only: string }) =>
              makeReq(() => [...rows.values()].filter((r) => r.scope === range.only).map((r) => r.fullKey)),
          }),
        }),
      };
      // Complete after microtasks queued by store requests settle.
      setTimeout(() => tx.oncomplete?.(), 0);
      return tx as unknown as IDBTransaction;
    },
  };

  const indexedDB = {
    open: () => makeReq(() => db as unknown as IDBDatabase),
  };

  const IDBKeyRange = {
    only: (value: string) => ({ only: value }),
  };

  return { rows, indexedDB, IDBKeyRange };
}

const origIndexedDb = globalThis.indexedDB;
const origKeyRange = globalThis.IDBKeyRange;

afterEach(() => {
  Object.defineProperty(globalThis, "indexedDB", { value: origIndexedDb, configurable: true, writable: true });
  Object.defineProperty(globalThis, "IDBKeyRange", { value: origKeyRange, configurable: true, writable: true });
});

describe("createScopedShellCache server cache kill switch", () => {
  it("resolves CLIENT_CACHE_VERSION from env or falls back to DEFAULT_CLIENT_CACHE_VERSION", () => {
    expect(resolveClientCacheVersion()).toBe(DEFAULT_CLIENT_CACHE_VERSION);
    expect(resolveClientCacheVersion({ CLIENT_CACHE_VERSION: "  " })).toBe(DEFAULT_CLIENT_CACHE_VERSION);
    expect(resolveClientCacheVersion({ CLIENT_CACHE_VERSION: "2026-12-28-v3" })).toBe("2026-12-28-v3");
    expect(isCacheDisabledVersion("off")).toBe(true);
    expect(isCacheDisabledVersion("DISABLED")).toBe(true);
    expect(isCacheDisabledVersion("0")).toBe(true);
    expect(isCacheDisabledVersion("2")).toBe(false);
  });

  it("wipes pre-existing unversioned IndexedDB entries and wipes again whenever cacheVersion bumps", async () => {
    const fake = createFakeIndexedDb();
    Object.defineProperty(globalThis, "indexedDB", { value: fake.indexedDB, configurable: true, writable: true });
    Object.defineProperty(globalThis, "IDBKeyRange", { value: fake.IDBKeyRange, configurable: true, writable: true });

    // Seed an unversioned stale entry like an existing browser had before cacheVersion existed.
    const legacy = createScopedShellCache("org_1", "site_1", "usr_1");
    await legacy.set("lq:v1:videos", JSON.stringify({ v: 1, seq: 15, records: [{ id: "only-one" }] }));
    expect(await legacy.get("lq:v1:videos")).not.toBeNull();

    // Reloading with server cacheVersion="2" wipes the unversioned cache before hydrating.
    const v2 = createScopedShellCache("org_1", "site_1", "usr_1", undefined, "2");
    expect(await v2.get("lq:v1:videos")).toBeNull();

    // Subsequent writes under version "2" persist across reloads on the same version.
    await v2.set("lq:v1:videos", JSON.stringify({ v: 1, seq: 15, records: [{ id: "a" }, { id: "b" }] }));
    const v2Reload = createScopedShellCache("org_1", "site_1", "usr_1", undefined, "2");
    expect(await v2Reload.get("lq:v1:videos")).toContain('"a"');

    // Bumping server cacheVersion to "3" wipes every scope's entries automatically on reload.
    const v3 = createScopedShellCache("org_1", "site_1", "usr_1", undefined, "3");
    expect(await v3.get("lq:v1:videos")).toBeNull();
  });

  it("wipes existing IndexedDB entries and disables reads/writes when cacheVersion is 'off'", async () => {
    const fake = createFakeIndexedDb();
    Object.defineProperty(globalThis, "indexedDB", { value: fake.indexedDB, configurable: true, writable: true });
    Object.defineProperty(globalThis, "IDBKeyRange", { value: fake.IDBKeyRange, configurable: true, writable: true });

    const v2 = createScopedShellCache("org_1", "site_1", "usr_1", undefined, "2");
    await v2.set("lq:v1:videos", JSON.stringify({ v: 1, seq: 15, records: [{ id: "a" }] }));
    expect(await v2.get("lq:v1:videos")).not.toBeNull();

    const off = createScopedShellCache("org_1", "site_1", "usr_1", undefined, "off");
    expect(await off.get("lq:v1:videos")).toBeNull();
    await off.set("lq:v1:videos", "should-not-persist");
    expect(await off.get("lq:v1:videos")).toBeNull();
    // Only the __flamingo_cache_version__ metadata marker remains in IndexedDB.
    expect([...fake.rows.keys()]).toEqual(["__flamingo_cache_version__"]);
  });
});
