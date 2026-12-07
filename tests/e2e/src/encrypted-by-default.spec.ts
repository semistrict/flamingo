import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg, changeFieldSettings, createDatabase, orgEncryption, query, writeRecords } from "./support/flamingo.ts";

/**
 * A new database is encrypted under the platform key with nothing to set up, and its data works as
 * any client expects: written records read back, an equality filter on an `indexedFields` field is
 * served from the (keyed-hash) index, and a filter on any other field still answers by scanning.
 */
test("a new database encrypts under the platform key and still reads, filters and scans", async ({ baseURL }) => {
  const org = await bootstrapOrg(baseURL!, "Encrypted by default");

  const before = await orgEncryption(org);
  expect(before.provider).toBe("platform");
  expect(before.status).toBe("active");
  expect(before.trust.subject).toBe(`org:${org.orgId}`);

  const databaseId = await createDatabase(org, "encrypted-by-default");
  await changeFieldSettings(org, databaseId, (bundle) => ({
    ...bundle,
    indexedFields: [{ match: "orders/{orderId}", fields: ["status"] }],
  }));

  const orders = Array.from({ length: 30 }, (_, i) => ({
    id: `order_${String(i).padStart(3, "0")}`,
    data: { status: i % 3 === 0 ? "open" : "closed", customer: `customer-${i % 5}`, total: i * 10, note: `Ünïcode ✓ ${i}` },
  }));
  await writeRecords(org, databaseId, "orders", orders);

  // Point read through the client SDK: the data comes back exactly as written.
  const db = org.client(databaseId);
  const one = await db.collection("orders").get("order_007");
  expect(one?.data).toEqual(orders[7]!.data);

  // Equality on an indexed field: served from the index.
  const open = await query(org, databaseId, { collection: "orders", where: { status: { $eq: "open" } }, limit: 100, explain: true });
  expect(open.records.map((r) => r.id).sort()).toEqual(orders.filter((o) => o.data.status === "open").map((o) => o.id));
  expect(open.explain?.indexUsed).toContain("status");
  expect(open.explain?.rowsScanned).toBe(open.records.length);

  // Equality on a field no index covers: answered by scanning the collection.
  const scanned = await query(org, databaseId, { collection: "orders", where: { customer: { $eq: "customer-2" } }, limit: 100, explain: true });
  expect(scanned.explain?.indexUsed).toBe("collection_scan");
  expect(scanned.explain?.rowsScanned).toBe(orders.length);
  expect(scanned.records.map((r) => r.id).sort()).toEqual(orders.filter((o) => o.data.customer === "customer-2").map((o) => o.id));
  for (const r of scanned.records) expect(r.data).toEqual(orders.find((o) => o.id === r.id)!.data);

  // The organization reports the database as encrypted (nothing pending) under the platform key.
  const after = await orgEncryption(org);
  expect(after).toMatchObject({ provider: "platform", status: "active" });
  expect(after.dataEncryption.pending).toEqual([]);
  expect(after.rewrap.pending).toEqual([]);
});
