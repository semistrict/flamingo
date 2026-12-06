import { describe, expect, it } from "vitest";
import { FlamingoError, MAX_QUERY_SCAN_DOCUMENTS } from "@flamingo/protocol";
import {
  conjunctiveEqualities,
  extractIndexEntries,
  fieldsIndexedThroughout,
  indexKeyFor,
  matchesWhere,
  planIndexLookup,
  scanLimitExceeded,
  type QueryScope,
} from "./index.ts";

const collection = (collectionPath: string): QueryScope => ({ kind: "collection", collectionPath });
const group = (collectionId: string): QueryScope => ({ kind: "group", collectionId });

describe("index keys", () => {
  it("maps values that are equal under `where` to the same key", () => {
    expect(indexKeyFor({ $ts: "2026-01-01T00:00:00.000Z" })).toEqual(indexKeyFor(Date.parse("2026-01-01T00:00:00.000Z")));
    expect(indexKeyFor({ $ref: "users/u1" })).toEqual(indexKeyFor("users/u1"));
    expect(indexKeyFor({ $dbRef: "db_1" })).toEqual(indexKeyFor("db_1"));
    // An unparseable timestamp compares as its text, so it must index as that text.
    expect(indexKeyFor({ $ts: "not a date" })).toEqual(indexKeyFor("not a date"));
    expect(indexKeyFor(true)).toEqual({ valType: 3, valNum: 1, valText: null });
    expect(indexKeyFor(null)).toBeNull();
    expect(indexKeyFor({ a: 1 })).toBeNull();
    expect(indexKeyFor("x".repeat(600))?.valText).toHaveLength(512);
  });

  it("indexes only declared fields, through nested maps, each array element once", () => {
    const entries = extractIndexEntries(
      { status: "open", title: "t", address: { city: "Lisbon" }, tags: ["a", "b", "a"], list: [{ city: "x" }] },
      ["status", "address.city", "tags", "list.city", "missing"],
    );
    expect(entries.map(({ field, valText }) => [field, valText])).toEqual([
      ["status", "open"],
      ["address.city", "Lisbon"],
      ["tags", "a"],
      ["tags", "b"],
    ]);
  });
});

describe("index coverage", () => {
  const specs = [
    { match: "tasks/{taskId}", fields: ["status"] },
    { match: "tasks/pinned", fields: ["pinnedOnly"] },
    { match: "users/{userId}/notes/{noteId}", fields: ["kind"] },
    { match: "{document=**}", fields: ["everywhere"] },
    { match: "{a}/{b}/comments/{rest=**}", fields: ["deepOnly"] },
  ];

  it("serves a collection only from templates matching every document in it", () => {
    expect(fieldsIndexedThroughout(specs, collection("tasks"))).toEqual(["everywhere", "status"]);
    expect(fieldsIndexedThroughout(specs, collection("users/u1/notes"))).toEqual(["everywhere", "kind"]);
    expect(fieldsIndexedThroughout(specs, collection("users"))).toEqual(["everywhere"]);
  });

  it("serves a collection group only from templates reaching it at every depth", () => {
    expect(fieldsIndexedThroughout(specs, group("comments"))).toEqual(["everywhere"]);
    expect(fieldsIndexedThroughout(specs, group("notes"))).toEqual(["everywhere"]);
  });

  it("never serves subtrees", () => {
    expect(fieldsIndexedThroughout(specs, { kind: "subtree", prefix: "*" })).toEqual([]);
  });
});

describe("index planning", () => {
  const settings = {
    indexedFields: [{ match: "tasks/{taskId}", fields: ["status", "address.city"] }],
    vectorFields: [{ match: "tasks/{taskId}", fields: { embedding: { dimensions: 3, metric: "cosine" as const } } }],
  };

  it("finds equalities that every match satisfies, never inside $or", () => {
    expect(
      conjunctiveEqualities({
        a: 1,
        b: { $eq: "x", $ne: "y" },
        c: { $gt: 1 },
        d: { nested: true },
        $and: [{ e: true }, { $and: [{ f: "deep" }] }],
        $or: [{ g: 1 }],
      }),
    ).toEqual([
      { field: "a", value: 1 },
      { field: "b", value: "x" },
      { field: "e", value: true },
      { field: "f", value: "deep" },
    ]);
  });

  it("uses a declared field and suggests undeclared ones", () => {
    const plan = planIndexLookup(collection("tasks"), { owner: "u1", "address.city": "Lisbon" }, settings);
    expect(plan.lookup).toEqual({ kind: "field", field: "address.city", key: indexKeyFor("Lisbon") });
    expect(plan.indexableFields).toEqual(["address.city", "status"]);
    expect(plan.suggestedIndexedFields).toEqual({ match: "tasks/{tasksId}", fields: ["owner"] });
  });

  it("does not use or suggest fields outside the scope's declarations", () => {
    const plan = planIndexLookup(collection("projects/p1/tasks"), { status: "open", embedding: 1, createdAt: 1 }, settings);
    expect(plan.lookup).toBeNull();
    expect(plan.suggestedIndexedFields).toEqual({ match: "projects/{projectsId}/tasks/{tasksId}", fields: ["status"] });
  });

  it("reads a single collection's document directly on an id equality", () => {
    expect(planIndexLookup(collection("tasks"), { id: "t1", status: "open" }, settings).lookup).toEqual({
      kind: "documentId",
      id: "t1",
    });
    expect(planIndexLookup(group("tasks"), { id: "t1" }, settings).lookup).toBeNull();
  });

  it("suggests the whole-database template for collection groups and nothing for subtrees", () => {
    expect(planIndexLookup(group("tasks"), { owner: "u1" }, settings).suggestedIndexedFields).toEqual({
      match: "{document=**}",
      fields: ["owner"],
    });
    expect(planIndexLookup({ kind: "subtree", prefix: "tasks" }, { owner: "u1" }, settings).suggestedIndexedFields).toBeNull();
  });

  it("only narrows to candidates that include every match", () => {
    // Index lookup by key is a superset of `where` equality for every indexable value shape.
    const docs = [{ v: "a" }, { v: ["a", "b"] }, { v: { $ref: "a" } }, { v: { $ts: "a" } }, { v: "a".repeat(600) }];
    for (const data of docs) {
      const record = { id: "x", path: "c/x", collection: "c", version: 1, createdAt: "", updatedAt: "", ownerId: null, sessionId: null, createdBy: null, updatedBy: null, data };
      for (const value of ["a", "a".repeat(600)]) {
        if (!matchesWhere(record, { v: value })) continue;
        const keys = extractIndexEntries(data, ["v"]).map(({ field: _f, ...key }) => key);
        expect(keys).toContainEqual(indexKeyFor(value));
      }
    }
  });
});

describe("scan limit errors", () => {
  it("are self-healing", () => {
    const plan = planIndexLookup(collection("tasks"), { owner: "u1" }, { indexedFields: [], vectorFields: [] });
    const err = scanLimitExceeded(collection("tasks"), "collection_scan", plan);
    expect(err).toBeInstanceOf(FlamingoError);
    expect(err.code).toBe("SCAN_LIMIT_EXCEEDED");
    expect(err.status).toBe(400);
    expect(err.retryable).toBe(false);
    expect(err.details).toEqual({
      limit: MAX_QUERY_SCAN_DOCUMENTS,
      scope: { kind: "collection", collectionPath: "tasks" },
      indexUsed: "collection_scan",
      indexableFields: [],
      suggestedIndexedFields: { match: "tasks/{tasksId}", fields: ["owner"] },
    });
    expect(err.hint).toContain("indexedFields");
  });
});
