import { describe, expect, it } from "vitest";
import type { ActiveRulesBundle } from "@flamingo/protocol";
import { failure, setup } from "./code-setup.ts";

const UPDATED_RULES_SOURCE = `
match /tasks/{taskId} {
  allow read, write: if request.auth != null;
}
`.trim();

const CONCURRENT_INDEXES = {
  indexes: [
    {
      name: "tasks_status_priority",
      collection: "tasks",
      collectionGroup: false,
      fields: [
        { field: "status", dir: "asc" as const },
        { field: "priority", dir: "desc" as const },
      ],
    },
  ],
  indexedFields: [{ match: "tasks/{taskId}", fields: ["status", "assignee"] }],
  fullTextFields: [{ match: "tasks/{taskId}", fields: ["title", "notes"] }],
  vectorFields: [
    {
      match: "tasks/{taskId}",
      fields: {
        embedding: { dimensions: 4, metric: "cosine" as const },
      },
    },
  ],
};

describe("M4: atomic Security Rules source save (rulesApplySource)", () => {
  it("demonstrates that the legacy rulesGet -> rulesApply pattern silently wipes concurrent index changes", async () => {
    const t = await setup("rules-legacy-race");

    // 1. Console user reads current rules (before agent adds indexes)
    const staleBeforeEdit = (await t.dbStub.rulesGet(t.owner)) as unknown as ActiveRulesBundle;
    expect(staleBeforeEdit.indexes).toEqual([]);
    expect(staleBeforeEdit.indexedFields).toEqual([]);

    // 2. Concurrently, an agent/CLI adds declared indexes via rulesApply
    await t.dbStub.rulesApply(t.owner, {
      rules: staleBeforeEdit.rules,
      ...CONCURRENT_INDEXES,
    });
    const afterAgent = (await t.dbStub.rulesGet(t.owner)) as unknown as ActiveRulesBundle;
    expect(afterAgent.indexes).toHaveLength(1);
    expect(afterAgent.indexedFields).toHaveLength(1);
    expect(afterAgent.fullTextFields).toHaveLength(1);
    expect(afterAgent.vectorFields).toHaveLength(1);

    // 3. Old Console pattern writes stale index snapshot back -> silently wipes agent's indexes!
    await t.dbStub.rulesApply(t.owner, {
      rules: UPDATED_RULES_SOURCE,
      indexes: staleBeforeEdit.indexes,
      indexedFields: staleBeforeEdit.indexedFields,
      fullTextFields: staleBeforeEdit.fullTextFields,
      vectorFields: staleBeforeEdit.vectorFields,
    });
    const afterLegacySave = (await t.dbStub.rulesGet(t.owner)) as unknown as ActiveRulesBundle;
    expect(afterLegacySave.indexes).toEqual([]);
    expect(afterLegacySave.indexedFields).toEqual([]);
    expect(afterLegacySave.fullTextFields).toEqual([]);
    expect(afterLegacySave.vectorFields).toEqual([]);
  });

  it("atomically applies rules source in 1 RPC while preserving concurrent indexes, indexedFields, fullTextFields, and vectorFields", async () => {
    const t = await setup("rules-atomic-source");
    const initial = (await t.dbStub.rulesGet(t.owner)) as unknown as ActiveRulesBundle;

    // Agent/CLI installs all 4 kinds of declared indexes concurrently before Console saves
    await t.dbStub.rulesApply(t.owner, {
      rules: initial.rules,
      ...CONCURRENT_INDEXES,
    });

    // Console saves new rules source via single atomic RPC
    const applied = (await t.dbStub.rulesApplySource(
      t.owner,
      UPDATED_RULES_SOURCE,
    )) as unknown as ActiveRulesBundle;

    expect(applied.version).toBe(initial.version + 2);
    expect(applied.rules).toContain("match /tasks/{taskId}");
    expect(applied.ast).toBeDefined();
    expect(applied.indexes).toEqual(CONCURRENT_INDEXES.indexes);
    expect(applied.indexedFields).toEqual(CONCURRENT_INDEXES.indexedFields);
    expect(applied.fullTextFields).toEqual(CONCURRENT_INDEXES.fullTextFields);
    expect(applied.vectorFields).toEqual(CONCURRENT_INDEXES.vectorFields);

    // Persisted state matches returned bundle identically
    const stored = (await t.dbStub.rulesGet(t.owner)) as unknown as ActiveRulesBundle;
    expect(stored).toEqual(applied);
  });

  it("rejects non-owners with FORBIDDEN_SCOPE and invalid rules with INVALID_RULES without clobbering stored indexes", async () => {
    const t = await setup("rules-atomic-guards");
    const initial = (await t.dbStub.rulesGet(t.owner)) as unknown as ActiveRulesBundle;
    await t.dbStub.rulesApply(t.owner, {
      rules: initial.rules,
      ...CONCURRENT_INDEXES,
    });

    const nonOwnerErr = await failure(t.dbStub.rulesApplySource(t.member, UPDATED_RULES_SOURCE));
    expect(nonOwnerErr.code).toBe("FORBIDDEN_SCOPE");

    const syntaxErr = await failure(
      t.dbStub.rulesApplySource(t.owner, "match /tasks/{id} { allow read: if ???; }"),
    );
    expect(syntaxErr.code).toBe("INVALID_RULES");
    expect(Array.isArray(syntaxErr.details?.diagnostics)).toBe(true);

    // Indexes and rules remain intact after rejected attempts
    const afterReject = (await t.dbStub.rulesGet(t.owner)) as unknown as ActiveRulesBundle;
    expect(afterReject.indexes).toEqual(CONCURRENT_INDEXES.indexes);
    expect(afterReject.indexedFields).toEqual(CONCURRENT_INDEXES.indexedFields);
    expect(afterReject.fullTextFields).toEqual(CONCURRENT_INDEXES.fullTextFields);
    expect(afterReject.vectorFields).toEqual(CONCURRENT_INDEXES.vectorFields);
  });
});
