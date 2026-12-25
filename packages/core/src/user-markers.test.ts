import { describe, expect, it } from "vitest";
import { applyAtomicPatch, extractIndexEntries, extractUserMarkers, mapUserMarkers, matchesWhere } from "./index.ts";
import { validateQueryWhere, type RecordEnvelope } from "@flamingo/protocol";

const ana = { $user: "usr_ana", name: "Ana" };
const ben = { $user: "usr_ben", name: "Ben" };

const task: RecordEnvelope = {
  id: "t1",
  path: "tasks/t1",
  collection: "tasks",
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ownerId: null,
  sessionId: null,
  createdBy: null,
  updatedBy: null,
  data: { assignee: ana, watchers: [ana, ben], log: [{ by: ben }] },
};

describe("$user, a person as a value", () => {
  it("equals the same person, whatever name either carries, with or without $eq", () => {
    for (const assignee of [{ $user: "usr_ana" }, { $user: "usr_ana", name: "Old name" }]) {
      expect(matchesWhere(task, { assignee })).toBe(true);
      expect(matchesWhere(task, { assignee: { $eq: assignee } })).toBe(true);
      expect(matchesWhere(task, { assignee: { $in: [assignee] } })).toBe(true);
      expect(matchesWhere(task, { assignee: { $ne: assignee } })).toBe(false);
    }
    expect(matchesWhere(task, { assignee: { $user: "usr_ben" } })).toBe(false);
    expect(matchesWhere(task, { assignee: "usr_ana" })).toBe(false);
    expect(matchesWhere(task, { assignee: { $eq: { $ref: "usr_ana" } } })).toBe(false);
    expect(matchesWhere(task, { watchers: { $contains: { $user: "usr_ben" } } })).toBe(true);
  });

  it("is a value in a filter, and what only looks like one is still an operator nobody knows", () => {
    expect(() => validateQueryWhere({ assignee: { $user: "usr_ana", name: "Ana" } })).not.toThrow();
    expect(() => validateQueryWhere({ due: { $ts: "2026-01-01T00:00:00Z" } })).not.toThrow();
    expect(() => validateQueryWhere({ assignee: { $user: 7 } })).toThrow("Unsupported query operator '$user'");
    expect(() => validateQueryWhere({ assignee: { $person: "usr_ana" } })).toThrow("Unsupported query operator '$person'");
  });

  it("is indexed by who it is", () => {
    const texts = extractIndexEntries(task.data, ["assignee", "watchers"]).map(({ field, valText }) => [field, valText]);
    expect(texts).toEqual([["assignee", "usr_ana"], ["watchers", "usr_ana"], ["watchers", "usr_ben"]]);
  });

  it("is in a list once, and leaves it, by who it is", () => {
    const now = "2026-01-02T00:00:00.000Z";
    const added = applyAtomicPatch(task.data, { watchers: { $addUnique: [{ $user: "usr_ana" }, { $user: "usr_cy" }, { $user: "usr_cy", name: "Cy" }] } }, now);
    expect(added.watchers).toEqual([ana, ben, { $user: "usr_cy" }]);
    expect(applyAtomicPatch(task.data, { watchers: { $remove: [{ $user: "usr_ana" }] } }, now).watchers).toEqual([ben]);
    const sites = { links: [{ $siteRef: "site_1", path: "a/1" }] };
    expect(applyAtomicPatch(sites, { links: { $addUnique: [{ $siteRef: "site_1", path: "a/2" }] } }, now).links).toHaveLength(2);
  });

  it("is found and replaced at any depth", () => {
    expect(extractUserMarkers(task.data).map(({ $user }) => $user)).toEqual(["usr_ana", "usr_ana", "usr_ben", "usr_ben"]);
    const renamed = mapUserMarkers(task.data, ({ $user }) => ({ $user, name: "New" }));
    expect(renamed.log).toEqual([{ by: { $user: "usr_ben", name: "New" } }]);
  });
});
