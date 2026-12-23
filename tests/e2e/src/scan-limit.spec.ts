import { expect, test } from "./support/fixtures.ts";
import {
  bootstrapOrg,
  changeFieldSettings,
  createDatabase,
  FlamingoCallError,
  query,
  retryWhile,
  writeRecords,
} from "./support/flamingo.ts";

/** `MAX_QUERY_SCAN_DOCUMENTS` (docs/data-model.md). */
const SCAN_LIMIT = 5000;

/**
 * A collection past the scan cap refuses an unindexed filter with `SCAN_LIMIT_EXCEEDED` and a fix
 * ready to apply; once the suggested `indexedFields` is applied, the same query answers (after the
 * retryable `INDEX_REBUILDING`, retried with backoff as a client would).
 */
test("a query past the scan cap is refused with a ready fix, and answers once the suggested index is applied", async ({ baseURL }) => {
  // Writing 5,001 documents over MCP (51 batches of 100) takes most of this test's time.
  test.setTimeout(240_000);
  const org = await bootstrapOrg(baseURL!, "Scan limit");
  const databaseId = await createDatabase(org, "scan-limit");

  const events = Array.from({ length: SCAN_LIMIT + 1 }, (_, i) => ({
    id: `evt_${String(i).padStart(5, "0")}`,
    data: { kind: i % 1000 === 0 ? "rare" : "common", n: i },
  }));
  await writeRecords(org, databaseId, "events", events);
  const rare = events.filter((e) => e.data.kind === "rare").map((e) => e.id);

  const refused = await org.mcp.fails("records_query", { siteId: databaseId, collection: "events", where: { kind: { $eq: "rare" } } });
  expect(refused.code).toBe("SCAN_LIMIT_EXCEEDED");
  expect(refused.hint).toBeTruthy();
  expect(refused.details).toMatchObject({
    reason: "documents",
    limit: SCAN_LIMIT,
    suggestedIndexedFields: { match: "events/{eventsId}", fields: ["kind"] },
  });
  const suggested = refused.details.suggestedIndexedFields as { match: string; fields: string[] };

  await changeFieldSettings(org, databaseId, (bundle) => ({ ...bundle, indexedFields: [...(bundle.indexedFields ?? []), suggested] }));

  const answered = await retryWhile("INDEX_REBUILDING", () =>
    query(org, databaseId, { collection: "events", where: { kind: { $eq: "rare" } }, limit: 100, explain: true }),
  );
  expect(answered.records.map((r) => r.id).sort()).toEqual(rare);
  expect(answered.explain?.indexUsed).toContain("kind");

  // An unindexed filter on the same collection is still refused: the index covers only `kind`.
  const stillRefused = await org.mcp.fails("records_query", { siteId: databaseId, collection: "events", where: { n: { $eq: 7 } } });
  expect(stillRefused).toBeInstanceOf(FlamingoCallError);
  expect(stillRefused.code).toBe("SCAN_LIMIT_EXCEEDED");
});
