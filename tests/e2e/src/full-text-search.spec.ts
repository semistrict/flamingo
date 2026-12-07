import type { DatabaseRulesBundle, RulesPlanResult } from "@flamingo/protocol";
import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg, bundleOf, createDatabase, planAndApply, query, retryWhile, rulesGet, writeRecords } from "./support/flamingo.ts";

/**
 * Full-text search is the one feature that stores plaintext, so it covers only fields the rules
 * explicitly allowlist (`unencrypted: true`): such an entry is searchable, an entry without the
 * marker is refused before it is applied, and a search no entry covers fails instead of returning
 * partial results.
 */
test("full-text search covers only fields allowlisted with unencrypted: true", async ({ baseURL }) => {
  const org = await bootstrapOrg(baseURL!, "Full-text search");
  const databaseId = await createDatabase(org, "full-text");
  const base = bundleOf(await rulesGet(org, databaseId));

  // An entry without the marker: rules_inspect(plan) reports it, rules_manage(apply) refuses the bundle.
  const unmarked: DatabaseRulesBundle = { ...base, fullTextFields: [{ match: "articles/{articleId}", fields: ["title"] }] };
  const plan = await org.mcp.call<RulesPlanResult>("rules_inspect", { action: "plan", databaseId, bundle: unmarked });
  expect(plan.valid).toBe(false);
  expect(plan.diagnostics.map((d) => d.message).join("\n")).toContain('"unencrypted": true');
  const refused = await org.mcp.fails("rules_manage", { action: "apply", databaseId, bundle: unmarked });
  expect(refused.code).toBe("INVALID_RULES");
  // A diagnostic per entry, saying exactly what to add (quotes are escaped in the serialized details).
  expect(JSON.stringify(refused.details)).toContain('Add \\"unencrypted\\": true to this entry');

  // The marked entry is accepted, and reported as stored unencrypted.
  const applied = await planAndApply(org, databaseId, {
    ...base,
    fullTextFields: [{ match: "articles/{articleId}", fields: ["title"], unencrypted: true }],
  });
  expect(applied.fullTextEncryption?.unencrypted).toEqual([{ index: 0, match: "articles/{articleId}", fields: ["title"] }]);
  expect(applied.fullTextEncryption?.notice).toBeTruthy();

  await writeRecords(org, databaseId, "articles", [
    { id: "a1", data: { title: "Encrypted pelicans at dawn", body: "secret flamingo body" } },
    { id: "a2", data: { title: "Plain herons", body: "pelicans everywhere in the body" } },
    { id: "a3", data: { title: "Pelicans and herons together", body: "nothing" } },
  ]);
  await writeRecords(org, databaseId, "notes", [{ id: "n1", data: { title: "pelicans in a note" } }]);

  // Searchable once the index has caught up (INDEX_REBUILDING is retryable).
  const found = await retryWhile("INDEX_REBUILDING", () => query(org, databaseId, { collection: "articles", search: { query: "pelicans" } }));
  expect(found.records.map((r) => r.id).sort()).toEqual(["a1", "a3"]);

  // A field the entry does not allowlist (`body`): refused rather than searched or ignored.
  const notAllowlisted = await org.mcp.fails("records_query", {
    databaseId,
    collection: "articles",
    search: { query: "pelicans", fields: ["body"] },
  });
  expect(notAllowlisted.code).toBe("INVALID_QUERY");
  expect(notAllowlisted.hint).toBeTruthy();

  // A collection no entry covers.
  const uncovered = await org.mcp.fails("records_query", { databaseId, collection: "notes", search: { query: "pelicans" } });
  expect(uncovered.code).toBe("INVALID_QUERY");
  expect(uncovered.hint).toBeTruthy();
});
