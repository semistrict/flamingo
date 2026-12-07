import { describe, expect, it } from "vitest";
import {
  buildCollectionIndex,
  collectionBreadcrumbs,
  documentLeadingTo,
  rootCollectionOf,
} from "../src/lib/collection-tree.ts";

describe("buildCollectionIndex", () => {
  const index = buildCollectionIndex([
    { path: "flamingo:pages", count: 2 },
    { path: "users", count: 3 },
    { path: "users/usr_1/posts", count: 5 },
    { path: "users/usr_1/posts/p_1/comments", count: 4 },
    { path: "users/usr_1/likes", count: 1 },
    { path: "users/usr_2/posts", count: 2 },
    // No `orgs` records and no `orgs/org_1/teams` records: both exist only as ancestors.
    { path: "orgs/org_1/teams/t_1/members", count: 7 },
  ]);

  it("lists only top-level collections as roots, including ones implied by nested records", () => {
    expect(index.roots).toEqual([
      { path: "flamingo:pages", name: "flamingo:pages", count: 2 },
      { path: "orgs", name: "orgs", count: 0 },
      { path: "users", name: "users", count: 3 },
    ]);
  });

  it("lists a document's direct subcollections by name", () => {
    expect(index.subcollections("users/usr_1")).toEqual([
      { path: "users/usr_1/likes", name: "likes", count: 1 },
      { path: "users/usr_1/posts", name: "posts", count: 5 },
    ]);
    expect(index.subcollections("users/usr_1/posts/p_1")).toEqual([
      { path: "users/usr_1/posts/p_1/comments", name: "comments", count: 4 },
    ]);
    expect(index.subcollections("users/usr_3")).toEqual([]);
  });

  it("includes intermediate collections that hold no records of their own", () => {
    expect(index.subcollections("orgs/org_1")).toEqual([
      { path: "orgs/org_1/teams", name: "teams", count: 0 },
    ]);
    expect(index.documentsWithSubcollections("orgs/org_1/teams")).toEqual(["t_1"]);
  });

  it("finds the documents of a collection that hold subcollections, but not deeper ones", () => {
    expect(index.documentsWithSubcollections("users")).toEqual(["usr_1", "usr_2"]);
    expect(index.documentsWithSubcollections("users/usr_1/posts")).toEqual(["p_1"]);
    expect(index.documentsWithSubcollections("orgs")).toEqual(["org_1"]);
    expect(index.documentsWithSubcollections("flamingo:pages")).toEqual([]);
  });

  it("does not confuse collections that share a name prefix", () => {
    const prefixed = buildCollectionIndex([
      { path: "user/u_1/notes", count: 1 },
      { path: "users/u_2/notes", count: 1 },
    ]);
    expect(prefixed.documentsWithSubcollections("user")).toEqual(["u_1"]);
    expect(prefixed.documentsWithSubcollections("users")).toEqual(["u_2"]);
  });
});

describe("collection path helpers", () => {
  it("finds the root collection of a path", () => {
    expect(rootCollectionOf("users")).toBe("users");
    expect(rootCollectionOf("users/usr_1/posts")).toBe("users");
  });

  it("finds the document of a collection that leads to a descendant path", () => {
    expect(documentLeadingTo("users", "users/usr_1/posts")).toBe("users/usr_1");
    expect(documentLeadingTo("users", "users/usr_1/posts/p_1/comments")).toBe("users/usr_1");
    expect(documentLeadingTo("users/usr_1/posts", "users/usr_1/posts/p_1/comments")).toBe(
      "users/usr_1/posts/p_1",
    );
    expect(documentLeadingTo("users", "users")).toBeNull();
    expect(documentLeadingTo("user", "users/usr_1/posts")).toBeNull();
  });

  it("builds breadcrumbs where document IDs open their parent with the document selected", () => {
    expect(collectionBreadcrumbs("users")).toEqual([{ label: "users", collection: "users" }]);
    expect(collectionBreadcrumbs("users/usr_1/posts")).toEqual([
      { label: "users", collection: "users" },
      { label: "usr_1", collection: "users", document: "users/usr_1" },
      { label: "posts", collection: "users/usr_1/posts" },
    ]);
  });
});
