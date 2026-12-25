import { describe, expect, it } from "vitest";
import { orderedRecords, type CompositeIndexSpec, type QueryKey, type QueryOrder, type QueryWhere, type RecordEnvelope } from "@flamingo/protocol";
import {
  continueAfter,
  matchesWhere,
  orderedEntriesFor,
  orderedIndexDiagnostics,
  planOrderedRead,
  suggestedIndexFor,
  usableIndexes,
  type OrderedRead,
  type QueryScope,
} from "./index.ts";

const tasks: QueryScope = { kind: "collection", collectionPath: "tasks" };

const index = (fields: string[], more: Partial<CompositeIndexSpec> = {}): CompositeIndexSpec => ({
  name: fields.join("_"),
  collection: "tasks",
  collectionGroup: false,
  fields: fields.map((field) => (field.startsWith("-") ? { field: field.slice(1), dir: "desc" } : { field, dir: "asc" })),
  ...more,
});

const order = (...fields: string[]): QueryOrder => index(fields).fields;

function record(id: string, data: Record<string, unknown>, collection = "tasks"): RecordEnvelope {
  const at = `2026-01-01T00:00:${id.slice(-2).padStart(2, "0")}.000Z`;
  return { id, path: `${collection}/${id}`, collection, version: 1, createdAt: at, updatedAt: at, ownerId: null, sessionId: null, createdBy: null, updatedBy: null, data };
}

const compareBytes = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b);

/** What storage does with a read: the entries it selects, in its order, `size` at a time. */
function readAll(records: readonly RecordEnvelope[], spec: CompositeIndexSpec, read: OrderedRead, size: number): RecordEnvelope[] {
  const entries = records.flatMap((rec) => orderedEntriesFor(rec, rec.collection.split("/").at(-1)!, [spec]).map((entry) => ({ ...entry, path: rec.path, rec })));
  const out: RecordEnvelope[] = [];
  for (let next = read; ; ) {
    const rows = entries
      .filter((e) => e.scope === next.scope && compareBytes(e.key, next.from) >= 0 && (!next.to || compareBytes(e.key, next.to) < 0))
      .filter((e) => !next.after || compareBytes(e.key, next.after.key) !== 0 || e.path > next.after.path)
      .sort((a, b) => (next.reverse ? -1 : 1) * compareBytes(a.key, b.key) || (a.path < b.path ? -1 : 1))
      .slice(0, size);
    out.push(...rows.map((row) => row.rec));
    if (rows.length < size) return out;
    next = continueAfter(next, rows.at(-1)!);
  }
}

const VALUES: unknown[] = [
  undefined, null, false, true, -1.5, -1, -0, 0, 1e-300, 1, 2, 10, 1e300,
  "", "\0", "\0a", "a", "a\0", "a\0b", "aa", "ab", "b", "é", "\uffff", "\ud83d\ude00", "\ud83d", "~", "10", "2",
  { $ts: "2026-01-01T00:00:00.000Z" }, { $ts: "2026-01-01T00:00:00.001Z" }, { $ts: "never" }, { $ref: "users/u1" }, ["a", "b"], { a: 1 },
];

describe("ordered index reads", () => {
  it("yield what filtering and sorting every document would, from any cursor, for every value", () => {
    // A small deterministic generator, so that a failure repeats.
    let seed = 7;
    const pick = <T>(items: readonly T[]): T => items[(seed = (seed * 48271) % 2147483647) % items.length]!;
    const records = Array.from({ length: 300 }, (_, i) => record(`t${String(i).padStart(3, "0")}`, { a: pick(VALUES), b: pick(VALUES), c: pick(["x", "y"]) }));
    const bounds = VALUES.filter((value) => typeof value === "string" || typeof value === "number") as (string | number)[];
    const cases: Array<{ spec: CompositeIndexSpec; order: QueryOrder }> = [
      { spec: index(["a"]), order: order("a") },
      { spec: index(["a"]), order: order("-a") },
      { spec: index(["c", "a"]), order: order("-a") },
      { spec: index(["-c", "-a", "b"]), order: order("a", "-b") },
      { spec: index(["c", "-a", "b"]), order: order("-a", "b") },
      { spec: index(["c", "-createdAt"]), order: order("createdAt") },
      { spec: index(["c", "a"]), order: order("c", "a") },
    ];
    for (const { spec, order } of cases) {
      for (let round = 0; round < 60; round++) {
        const range: Record<string, unknown> = {};
        if (round % 3 > 0) range[pick(["$gt", "$gte"])] = pick(bounds);
        if (round % 3 > 1) range[pick(["$lt", "$lte"])] = pick(bounds);
        const where: QueryWhere = { c: pick(["x", "y"]), ...(Object.keys(range).length > 0 ? { $and: [{ a: range }] } : {}) } as QueryWhere;
        const after: QueryKey | null = round % 2 ? pick(orderedRecords(records.filter((rec) => matchesWhere(rec, { c: where.c } as QueryWhere)), order)).key : null;
        const expected = orderedRecords(records.filter((rec) => matchesWhere(rec, where)), order, after).map((r) => r.record.path);
        const read = planOrderedRead(tasks, { where, order, after }, [spec]);
        // A cursor from outside the filtered range is the one case left to a full read.
        if (!read) {
          expect(after).not.toBeNull();
          continue;
        }
        const actual = readAll(records, spec, read, pick([1, 7, 1000])).filter((rec) => matchesWhere(rec, where)).map((rec) => rec.path);
        expect({ spec: spec.name, where, after, paths: actual }).toEqual({ spec: spec.name, where, after, paths: expected });
      }
    }
  });

  it("narrow to the filters: only the range asked for is read", () => {
    const records = Array.from({ length: 50 }, (_, i) => record(`t${i}`, { team: i % 2 ? "a" : "b", due: i }));
    const spec = index(["team", "due"]);
    const read = planOrderedRead(tasks, { where: { team: "a", due: { $gte: 10, $lt: 15 } }, order: order("-due") }, [spec])!;
    expect(readAll(records, spec, read, 10).map((rec) => rec.data.due)).toEqual([13, 11]);
  });
});

describe("ordered index planning", () => {
  const plan = (scope: QueryScope, where: QueryWhere | undefined, by: QueryOrder, ...specs: CompositeIndexSpec[]) =>
    planOrderedRead(scope, { where, order: by }, specs)?.index ?? null;

  it("serves a query only when equality pins the leading fields and the rest are its order", () => {
    const spec = index(["status", "-due", "title"]);
    expect(plan(tasks, { status: "open" }, order("-due", "title"), spec)).toBe(spec.name);
    expect(plan(tasks, { status: "open" }, order("due", "-title"), spec)).toBe(spec.name);
    expect(plan(tasks, { status: { $eq: "open" }, due: 3 }, order("-due", "title"), spec)).toBe(spec.name);
    expect(plan(tasks, { status: "open" }, order("due", "title"), spec)).toBeNull();
    expect(plan(tasks, { status: "open" }, order("-due"), spec)).toBeNull();
    expect(plan(tasks, { status: { $in: ["open"] } }, order("-due", "title"), spec)).toBeNull();
    expect(plan(tasks, { $or: [{ status: "open" }] }, order("-due", "title"), spec)).toBeNull();
    // By relevance.
    expect(plan(tasks, { status: "open" }, [{ field: null, dir: "desc" }], spec)).toBeNull();
  });

  it("prefers the index that narrows by the most filters", () => {
    const specs = [index(["due"]), index(["status", "due"]), index(["status", "team", "due"])];
    expect(plan(tasks, { status: "open", team: "a" }, order("due"), ...specs)).toBe("status_team_due");
    expect(plan(tasks, { status: "open" }, order("due"), ...specs)).toBe("status_due");
    expect(plan(tasks, undefined, order("due"), ...specs)).toBe("due");
  });

  it("covers a collection path with wildcards, or a collection group, never one with the other", () => {
    const nested = index(["at"], { name: "nested", collection: "channels/{channelId}/messages" });
    const group = index(["at"], { name: "group", collection: "messages", collectionGroup: true });
    expect(plan({ kind: "collection", collectionPath: "channels/dev/messages" }, undefined, order("at"), nested, group)).toBe("nested");
    expect(plan({ kind: "group", collectionId: "messages" }, undefined, order("at"), nested, group)).toBe("group");
    expect(plan({ kind: "collection", collectionPath: "messages" }, undefined, order("at"), nested, group)).toBeNull();
    expect(plan({ kind: "subtree", prefix: "channels" }, undefined, order("at"), nested, group)).toBeNull();
    expect(orderedEntriesFor(record("m1", { at: 1 }, "channels/dev/messages"), "messages", [nested, group]).map(({ index: name, scope }) => [name, scope])).toEqual([
      ["nested", "channels/dev/messages"],
      ["group", "messages"],
    ]);
  });

  it("suggests the index a query lacks, and none it has", () => {
    const query = { where: { status: "open" }, order: order("-createdAt") };
    const messages: QueryScope = { kind: "collection", collectionPath: "channels/dev/messages" };
    const suggested = suggestedIndexFor(messages, query, [])!;
    expect(suggested).toEqual({
      name: "messages_status_createdAt",
      collection: "channels/{channelsId}/messages",
      collectionGroup: false,
      fields: [{ field: "status", dir: "asc" }, { field: "createdAt", dir: "desc" }],
    });
    expect(planOrderedRead(messages, query, [suggested])).not.toBeNull();
    expect(suggestedIndexFor(messages, query, [suggested])).toBeNull();
    expect(suggestedIndexFor({ kind: "group", collectionId: "messages" }, query, [])).toMatchObject({ collection: "messages", collectionGroup: true });
    expect(suggestedIndexFor({ kind: "subtree", prefix: "*" }, query, [])).toBeNull();
  });
});

describe("ordered index declarations", () => {
  it("reject what could not be built, and are skipped where they were stored unchecked", () => {
    const vectorFields = [{ match: "tasks/{taskId}", fields: { embedding: { dimensions: 3, metric: "cosine" as const } } }];
    const good = [index(["status", "createdAt"]), index(["at"], { name: "nested", collection: "channels/{channelId}/messages" })];
    const bad = [
      index(["due"], { name: "status_createdAt" }),
      index(["due"], { name: "document", collection: "tasks/{taskId}" }),
      index(["due"], { name: "path", collection: "a/b/c", collectionGroup: true }),
      index(["due", "due"], { name: "twice" }),
      index(["a..b"], { name: "segments" }),
      index(["embedding"], { name: "vector" }),
    ];
    expect(orderedIndexDiagnostics(good, vectorFields)).toEqual([]);
    expect(orderedIndexDiagnostics([...good, ...bad], vectorFields).map(({ message }) => message)).toEqual([
      "indexes.2: the name 'status_createdAt' is already taken.",
      expect.stringContaining("indexes.3: 'tasks/{taskId}' is not a collection path"),
      expect.stringContaining("indexes.4: 'a/b/c' is not a collection name"),
      "indexes.5: 'due' is listed twice.",
      "indexes.6: 'a..b' has an empty path segment.",
      "indexes.7: 'embedding' is declared as a vector field.",
    ]);
    expect(usableIndexes([...good, ...bad], vectorFields)).toEqual(good);
  });
});
