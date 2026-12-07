import { describe, expect, it } from "vitest";
import { FlamingoError, MAX_DOCUMENT_BYTES, MAX_QUERY_SCAN_BYTES, MAX_QUERY_SCAN_DOCUMENTS } from "@flamingo/protocol";
import {
  conjunctiveEqualities,
  exceededScanLimit,
  extractIndexEntries,
  fieldsIndexedThroughout,
  HASHED_INDEX_VALUE_TYPE,
  indexKeyFor,
  matchesWhere,
  planIndexLookup,
  scanLimitExceeded,
  templateMayMatchScope,
  type QueryScope,
} from "./index.ts";

const collection = (collectionPath: string): QueryScope => ({ kind: "collection", collectionPath });
const group = (collectionId: string): QueryScope => ({ kind: "group", collectionId });
/** A readable stand-in for the keyed hash the runtime injects. */
const hash = (canonical: string) => `h(${canonical})`;

describe("index keys", () => {
  it("maps values that are equal under `where` to the same key", () => {
    const key = (value: unknown) => indexKeyFor("v", value, hash);
    expect(key({ $ts: "2026-01-01T00:00:00.000Z" })).toEqual(key(Date.parse("2026-01-01T00:00:00.000Z")));
    expect(key({ $ref: "users/u1" })).toEqual(key("users/u1"));
    expect(key({ $dbRef: "db_1" })).toEqual(key("db_1"));
    // An unparseable timestamp compares as its text, so it must index as that text.
    expect(key({ $ts: "not a date" })).toEqual(key("not a date"));
    expect(key(true)).toEqual({ valType: HASHED_INDEX_VALUE_TYPE, valNum: null, valText: 'h(["v",3,1,null])' });
    expect(key(null)).toBeNull();
    expect(key({ a: 1 })).toBeNull();
    // Long strings are keyed by their first 512 characters.
    expect(key("x".repeat(600))).toEqual(key("x".repeat(512)));
    expect(key("x".repeat(511))).not.toEqual(key("x".repeat(512)));
  });

  it("hashes the field, the value type and the normalised value with an injected hasher", () => {
    const seen: string[] = [];
    const hasher = (canonical: string) => {
      seen.push(canonical);
      return `h(${canonical})`;
    };
    expect(indexKeyFor("status", "open", hasher)).toEqual({ valType: HASHED_INDEX_VALUE_TYPE, valNum: null, valText: 'h(["status",2,null,"open"])' });
    // Equal values hash alike; the same value in another field, or of another type, does not.
    expect(indexKeyFor("at", { $ts: "2026-01-01T00:00:00.000Z" }, hasher)).toEqual(indexKeyFor("at", Date.parse("2026-01-01T00:00:00.000Z"), hasher));
    expect(indexKeyFor("other", "open", hasher)).not.toEqual(indexKeyFor("status", "open", hasher));
    expect(indexKeyFor("n", 1, hasher)).not.toEqual(indexKeyFor("n", true, hasher));
    expect(indexKeyFor("n", "1", hasher)).not.toEqual(indexKeyFor("n", 1, hasher));
    expect(indexKeyFor("x", null, hasher)).toBeNull();
    // Entries and lookups go through the same conversion.
    const entries = extractIndexEntries({ tags: ["a", "a", "b"] }, ["tags"], hasher);
    expect(entries.map((e) => e.valText)).toEqual(['h(["tags",2,null,"a"])', 'h(["tags",2,null,"b"])']);
    const plan = planIndexLookup(collection("c"), { tags: "b" }, { indexedFields: [{ match: "c/{id}", fields: ["tags"] }], vectorFields: [] }, hasher);
    expect(plan.lookup).toEqual({ kind: "field", field: "tags", key: { valType: HASHED_INDEX_VALUE_TYPE, valNum: null, valText: entries[1]!.valText } });
  });

  it("indexes only declared fields, through nested maps, each array element once", () => {
    const entries = extractIndexEntries(
      { status: "open", title: "t", address: { city: "Lisbon" }, tags: ["a", "b", "a"], list: [{ city: "x" }] },
      ["status", "address.city", "tags", "list.city", "missing"],
      hash,
    );
    expect(entries.map(({ field, valText }) => [field, valText])).toEqual([
      ["status", 'h(["status",2,null,"open"])'],
      ["address.city", 'h(["address.city",2,null,"Lisbon"])'],
      ["tags", 'h(["tags",2,null,"a"])'],
      ["tags", 'h(["tags",2,null,"b"])'],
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

describe("templates reaching a scope", () => {
  const reaches = (template: string, scope: QueryScope) => templateMayMatchScope(template, scope);
  const subtree = (prefix: string): QueryScope => ({ kind: "subtree", prefix });

  it("reaches a collection through wildcards, literal ids and trailing wildcards", () => {
    expect(reaches("tasks/{taskId}", collection("tasks"))).toBe(true);
    expect(reaches("tasks/pinned", collection("tasks"))).toBe(true);
    expect(reaches("{document=**}", collection("users/u1/notes"))).toBe(true);
    expect(reaches("users/{rest=**}", collection("users/u1/notes"))).toBe(true);
    expect(reaches("users/{userId}/notes/{noteId}", collection("users/u1/notes"))).toBe(true);
    expect(reaches("users/{userId}", collection("users/u1/notes"))).toBe(false);
    expect(reaches("tasks/{taskId}", collection("notes"))).toBe(false);
    expect(reaches("users/u2/notes/{noteId}", collection("users/u1/notes"))).toBe(false);
  });

  it("reaches a collection group at any depth", () => {
    expect(reaches("comments/{id}", group("comments"))).toBe(true);
    expect(reaches("posts/{postId}/comments/{id}", group("comments"))).toBe(true);
    expect(reaches("{a}/{b}/{c}/{d}", group("comments"))).toBe(true);
    expect(reaches("posts/{rest=**}", group("comments"))).toBe(true);
    expect(reaches("posts/{postId}", group("comments"))).toBe(false);
    expect(reaches("comments/{id}/likes/{likeId}", group("comments"))).toBe(false);
  });

  it("reaches a subtree whose prefix it can extend", () => {
    expect(reaches("tasks/{taskId}", subtree("*"))).toBe(true);
    expect(reaches("users/{userId}/notes/{noteId}", subtree("users/u1"))).toBe(true);
    expect(reaches("users/{userId}", subtree("users/u1"))).toBe(true);
    expect(reaches("{document=**}", subtree("users/u1/notes"))).toBe(true);
    expect(reaches("tasks/{taskId}", subtree("users"))).toBe(false);
    expect(reaches("users/{userId}", subtree("users/u1/notes"))).toBe(false);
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
    const plan = planIndexLookup(collection("tasks"), { owner: "u1", "address.city": "Lisbon" }, settings, hash);
    expect(plan.lookup).toEqual({ kind: "field", field: "address.city", key: indexKeyFor("address.city", "Lisbon", hash) });
    expect(plan.indexableFields).toEqual(["address.city", "status"]);
    expect(plan.suggestedIndexedFields).toEqual({ match: "tasks/{tasksId}", fields: ["owner"] });
  });

  it("does not use or suggest fields outside the scope's declarations", () => {
    const plan = planIndexLookup(collection("projects/p1/tasks"), { status: "open", embedding: 1, createdAt: 1 }, settings, hash);
    expect(plan.lookup).toBeNull();
    expect(plan.suggestedIndexedFields).toEqual({ match: "projects/{projectsId}/tasks/{tasksId}", fields: ["status"] });
  });

  it("reads a single collection's document directly on an id equality", () => {
    expect(planIndexLookup(collection("tasks"), { id: "t1", status: "open" }, settings, hash).lookup).toEqual({
      kind: "documentId",
      id: "t1",
    });
    expect(planIndexLookup(group("tasks"), { id: "t1" }, settings, hash).lookup).toBeNull();
  });

  it("suggests the whole-database template for collection groups and nothing for subtrees", () => {
    expect(planIndexLookup(group("tasks"), { owner: "u1" }, settings, hash).suggestedIndexedFields).toEqual({
      match: "{document=**}",
      fields: ["owner"],
    });
    expect(planIndexLookup({ kind: "subtree", prefix: "tasks" }, { owner: "u1" }, settings, hash).suggestedIndexedFields).toBeNull();
  });

  it("only narrows to candidates that include every match", () => {
    // Index lookup by key is a superset of `where` equality for every indexable value shape.
    const docs = [{ v: "a" }, { v: ["a", "b"] }, { v: { $ref: "a" } }, { v: { $ts: "a" } }, { v: "a".repeat(600) }];
    for (const data of docs) {
      const record = { id: "x", path: "c/x", collection: "c", version: 1, createdAt: "", updatedAt: "", ownerId: null, sessionId: null, createdBy: null, updatedBy: null, data };
      for (const value of ["a", "a".repeat(600)]) {
        if (!matchesWhere(record, { v: value })) continue;
        const keys = extractIndexEntries(data, ["v"], hash).map(({ field: _f, ...key }) => key);
        expect(keys).toContainEqual(indexKeyFor("v", value, hash));
      }
    }
  });
});

describe("scan limit errors", () => {
  it("are self-healing", () => {
    const plan = planIndexLookup(collection("tasks"), { owner: "u1" }, { indexedFields: [], vectorFields: [] }, hash);
    const err = scanLimitExceeded(collection("tasks"), "collection_scan", plan, "documents");
    expect(err).toBeInstanceOf(FlamingoError);
    expect(err.code).toBe("SCAN_LIMIT_EXCEEDED");
    expect(err.status).toBe(400);
    expect(err.retryable).toBe(false);
    expect(err.details).toEqual({
      reason: "documents",
      limit: MAX_QUERY_SCAN_DOCUMENTS,
      limitBytes: MAX_QUERY_SCAN_BYTES,
      scope: { kind: "collection", collectionPath: "tasks" },
      indexUsed: "collection_scan",
      indexableFields: [],
      suggestedIndexedFields: { match: "tasks/{tasksId}", fields: ["owner"] },
    });
    expect(err.hint).toContain("indexedFields");
    expect(err.hint).not.toContain("$asset");
  });

  it("say which limit was hit, with a fix for documents too large to read together", () => {
    const indexed = { indexedFields: [{ match: "tasks/{taskId}", fields: ["status"] }], vectorFields: [] };
    const cases = [
      { scope: collection("tasks"), where: { status: { $gte: "a" } }, fix: "equality filter on an indexed field ('status')" },
      { scope: collection("tasks"), where: { owner: "u1" }, fix: "indexedFields" },
      { scope: { kind: "subtree", prefix: "tasks" } as const, where: undefined, fix: "never index-served" },
    ];
    for (const { scope, where, fix } of cases) {
      const err = scanLimitExceeded(scope, "collection_scan", planIndexLookup(scope, where, indexed, hash), "bytes");
      expect(err.code).toBe("SCAN_LIMIT_EXCEEDED");
      expect(err.message).toContain(`${MAX_QUERY_SCAN_BYTES / 1024 / 1024} MiB`);
      expect(err.details).toMatchObject({ reason: "bytes", limit: MAX_QUERY_SCAN_DOCUMENTS, limitBytes: MAX_QUERY_SCAN_BYTES });
      expect(err.hint).toContain(fix);
      expect(err.hint).toContain("into files (`$asset` fields)");
      if (scope.kind !== "subtree") expect(err.hint).toContain("narrower (sub)collection");
    }
  });

  it("check the document limit first, then the byte limit", () => {
    expect(exceededScanLimit({ documents: MAX_QUERY_SCAN_DOCUMENTS, bytes: MAX_QUERY_SCAN_BYTES })).toBeNull();
    expect(exceededScanLimit({ documents: MAX_QUERY_SCAN_DOCUMENTS, bytes: MAX_QUERY_SCAN_BYTES + 1 })).toBe("bytes");
    expect(exceededScanLimit({ documents: MAX_QUERY_SCAN_DOCUMENTS + 1, bytes: MAX_QUERY_SCAN_BYTES + 1 })).toBe("documents");
    // One document of the largest allowed size is always readable, sealed or not.
    expect(exceededScanLimit({ documents: 1, bytes: 2 * MAX_DOCUMENT_BYTES })).toBeNull();
  });
});
