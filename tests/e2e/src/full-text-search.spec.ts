import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg, bundleOf, createDatabase, planAndApply, query, retryWhile, rulesGet, writeRecords } from "./support/flamingo.ts";

/** Full-text search indexes declared `fullTextFields` without needing any encryption opt-out marker. */
test("full-text search indexes declared fullTextFields", async ({ baseURL }) => {
  const org = await bootstrapOrg(baseURL!, "Full-text search");
  const databaseId = await createDatabase(org, "full-text");
  const base = bundleOf(await rulesGet(org, databaseId));

  await planAndApply(org, databaseId, {
    ...base,
    fullTextFields: [{ match: "articles/{articleId}", fields: ["title"] }],
  });

  await writeRecords(org, databaseId, "articles", [
    { id: "a1", data: { title: "Pelicans at dawn", body: "flamingo body" } },
    { id: "a2", data: { title: "Herons", body: "pelicans everywhere in the body" } },
    { id: "a3", data: { title: "Pelicans and herons together", body: "nothing" } },
  ]);

  const found = await retryWhile("INDEX_REBUILDING", () => query(org, databaseId, { collection: "articles", search: { query: "pelicans" } }));
  expect(found.records.map((r) => r.id).sort()).toEqual(["a1", "a3"]);
});
