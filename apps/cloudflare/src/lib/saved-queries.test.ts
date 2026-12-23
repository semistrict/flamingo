import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SAVED_QUERIES_LIMIT,
  buildShareableInspectorQueryUrl,
  deleteSavedQuery,
  getSavedQueriesStorageKey,
  loadSavedQueries,
  saveQuery,
} from "./saved-queries.ts";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  public throwOnSet = false;

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    if (this.throwOnSet) {
      throw new Error("QuotaExceededError");
    }
    this.map.set(key, value);
  }
}

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");

function installMockWindow(storage: Storage | null) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: storage ? { localStorage: storage } : {},
  });
}

function restoreWindow() {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, "window", originalWindowDescriptor);
  } else {
    delete (globalThis as { window?: unknown }).window;
  }
}

describe("saved-queries storage helpers", () => {
  let storage: MemoryStorage;

  beforeEach(() => {
    storage = new MemoryStorage();
    installMockWindow(storage);
  });

  afterEach(() => {
    restoreWindow();
  });

  it("handles SSR when window is undefined", () => {
    delete (globalThis as { window?: unknown }).window;
    expect(loadSavedQueries("db_1")).toEqual([]);
    expect(deleteSavedQuery("db_1", "missing")).toEqual([]);
    const res = saveQuery("db_1", {
      name: "Open",
      collection: "tasks",
      query: "status==open",
    });
    expect(res.ok).toBe(false);
  });

  it("saves, loads, updates matching name+collection, and deletes queries", () => {
    const t1 = new Date("2026-06-01T10:00:00.000Z");
    const t2 = new Date("2026-06-01T11:00:00.000Z");
    const t3 = new Date("2026-06-01T12:00:00.000Z");

    const first = saveQuery(
      "db_1",
      { name: "  Open tasks  ", collection: "tasks", query: " status==open " },
      t1,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.updated).toBe(false);
    expect(first.query.name).toBe("Open tasks");
    expect(first.query.query).toBe("status==open");

    const second = saveQuery(
      "db_1",
      { name: "Admins", collection: "users", query: "role==admin" },
      t2,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    // Updating same name (case-insensitive) + collection preserves id and createdAt.
    const updated = saveQuery(
      "db_1",
      { name: "open tasks", collection: "tasks", query: "status==active" },
      t3,
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.updated).toBe(true);
    expect(updated.query.id).toBe(first.query.id);
    expect(updated.query.createdAt).toBe(t1.toISOString());
    expect(updated.query.updatedAt).toBe(t3.toISOString());
    expect(updated.query.query).toBe("status==active");
    expect(updated.queries).toHaveLength(2);
    expect(updated.queries[0]?.id).toBe(first.query.id);

    // Same name in a different collection creates a separate entry.
    const otherCol = saveQuery(
      "db_1",
      { name: "open tasks", collection: "archived", query: "status==closed" },
      t3,
    );
    expect(otherCol.ok).toBe(true);
    if (!otherCol.ok) return;
    expect(otherCol.updated).toBe(false);
    expect(loadSavedQueries("db_1")).toHaveLength(3);

    const remaining = deleteSavedQuery("db_1", second.query.id);
    expect(remaining).toHaveLength(2);
    expect(loadSavedQueries("db_1").some((q) => q.id === second.query.id)).toBe(false);
  });

  it("validates name, collection, and query bounds", () => {
    expect(saveQuery("db_1", { name: "   ", collection: "tasks", query: "a==1" }).ok).toBe(false);
    expect(
      saveQuery("db_1", { name: "a".repeat(61), collection: "tasks", query: "a==1" }).ok,
    ).toBe(false);
    expect(saveQuery("db_1", { name: "Valid", collection: " ", query: "a==1" }).ok).toBe(false);
    expect(saveQuery("db_1", { name: "Valid", collection: "tasks", query: "  " }).ok).toBe(false);
    expect(
      saveQuery("db_1", {
        name: "Valid",
        collection: "tasks",
        query: "x".repeat(501),
      }).ok,
    ).toBe(false);
  });

  it("enforces the per-database limit of 50 saved queries", () => {
    for (let i = 0; i < SAVED_QUERIES_LIMIT; i += 1) {
      const res = saveQuery("db_limit", {
        name: `Query ${i}`,
        collection: "items",
        query: `idx==${i}`,
      });
      expect(res.ok).toBe(true);
    }
    const overflow = saveQuery("db_limit", {
      name: "Query 51",
      collection: "items",
      query: "idx==51",
    });
    expect(overflow.ok).toBe(false);
  });

  it("tolerates malformed JSON and storage write failures", () => {
    storage.setItem(getSavedQueriesStorageKey("db_bad"), "{not-json");
    expect(loadSavedQueries("db_bad")).toEqual([]);

    storage.setItem(getSavedQueriesStorageKey("db_bad"), JSON.stringify({ nope: true }));
    expect(loadSavedQueries("db_bad")).toEqual([]);

    storage.setItem(
      getSavedQueriesStorageKey("db_partial"),
      JSON.stringify([
        { id: "bad-only-id" },
        {
          id: "q_ok",
          name: "Valid",
          collection: "tasks",
          query: "done==true",
          createdAt: "2026-06-01T00:00:00.000Z",
          updatedAt: "2026-06-01T00:00:00.000Z",
        },
      ]),
    );
    expect(loadSavedQueries("db_partial")).toHaveLength(1);

    storage.throwOnSet = true;
    const failed = saveQuery("db_quota", {
      name: "Blocked",
      collection: "tasks",
      query: "a==1",
    });
    expect(failed.ok).toBe(false);
  });
});

describe("buildShareableInspectorQueryUrl", () => {
  it("preserves pathname and encodes collection and q cleanly", () => {
    expect(
      buildShareableInspectorQueryUrl("/console/databases/db_1", "tasks", "status==open"),
    ).toBe("/console/databases/db_1?collection=tasks&q=status%3D%3Dopen");

    expect(
      buildShareableInspectorQueryUrl(
        "https://console.example.com/console/databases/db_1/records?old=1#section",
        "users/u1/notes",
        "priority==high",
      ),
    ).toBe("https://console.example.com/console/databases/db_1/records?collection=users%2Fu1%2Fnotes&q=priority%3D%3Dhigh");

    expect(buildShareableInspectorQueryUrl("/console/databases/db_1?foo=bar", "tasks", "   ")).toBe(
      "/console/databases/db_1?collection=tasks",
    );
  });
});
