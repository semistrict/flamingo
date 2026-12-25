import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DEFAULT_QUERY_LIMIT, type LiveQueryServerFrame, type QueryRequest, type QueryResponse } from "@flamingo/protocol";
import { DEFAULT_RULES_SOURCE } from "@flamingo/core";
import { type DbStub, drainAlarms, ORIGIN, rejection, setupOrg } from "./encryption-helpers.ts";
import { applyTestRulesDo } from "./git-site-helper.ts";

/**
 * Ordered indexes (`indexes` in flamingo.jsonc): a query they serve reads only the page it
 * returns, from a collection far larger than a scan may read.
 */

const LARGE = 6000;
const CHAT = "channels/dev/messages";
const NEWEST_FIRST = [{ field: "createdAt", dir: "desc" as const }];

function q(req: Partial<QueryRequest> = {}): QueryRequest {
  return { collection: CHAT, collectionGroup: false, limit: DEFAULT_QUERY_LIMIT, explain: true, ...req };
}

const messageId = (i: number) => `m${String(i).padStart(5, "0")}`;

/** `LARGE` messages a second apart, written straight into storage: every tenth is by `bot`. */
function seedMessages(dbStub: DbStub, ownerId: string) {
  return runInDurableObject(dbStub, (_instance, state) => {
    state.storage.sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       INSERT INTO _records (collection_path, collection_name, id, path, data_json, owner_id, created_at, updated_at)
       SELECT ?1, 'messages', printf('m%05d', i), ?1 || printf('/m%05d', i),
              json_object('n', i, 'by', iif(i % 10 = 0, 'bot', 'ada')), ?3,
              strftime('%Y-%m-%dT%H:%M:%S.000Z', 1767225600 + i, 'unixepoch'), strftime('%Y-%m-%dT%H:%M:%S.000Z', 1767225600 + i, 'unixepoch')
       FROM n`,
      CHAT,
      LARGE - 1,
      ownerId,
    );
  });
}

const INDEXES = [
  { name: "timeline", collection: "channels/{channelId}/messages", fields: [{ field: "createdAt", dir: "desc" as const }] },
  { name: "by_author", collection: "channels/{channelId}/messages", fields: [{ field: "by" }, { field: "createdAt", dir: "desc" as const }] },
  { name: "everywhere", collection: "messages", collectionGroup: true, fields: [{ field: "n" }] },
];

const ids = (res: QueryResponse) => res.records.map((rec) => rec.id);

describe("ordered indexes", () => {
  it("serve pages, watches and live queries of a collection too large to scan", async () => {
    const org = await setupOrg("ordered");
    const { databaseId, dbStub } = await org.createDatabase("chat");
    const query = async (req: Partial<QueryRequest>) => (await dbStub.queryRecords(org.owner, q(req))) as QueryResponse;
    await seedMessages(dbStub, org.ownerId);

    // Without an index the error names the one to add.
    const refused = await rejection(dbStub.queryRecords(org.owner, q({ where: { by: "bot" }, orderBy: NEWEST_FIRST })));
    expect(refused).toMatchObject({
      code: "SCAN_LIMIT_EXCEEDED",
      details: { suggestedIndex: { collection: "channels/{channelsId}/messages", fields: [{ field: "by", dir: "asc" }, { field: "createdAt", dir: "desc" }] } },
    });

    // While it is being built the query is to be retried, not to be given the index it has.
    await applyTestRulesDo(dbStub, org.owner, { rules: DEFAULT_RULES_SOURCE, indexes: INDEXES });
    expect(await rejection(dbStub.queryRecords(org.owner, q({ orderBy: NEWEST_FIRST })))).toMatchObject({ code: "INDEX_REBUILDING", retryable: true });
    await drainAlarms(dbStub);

    const newest = await query({ orderBy: NEWEST_FIRST, limit: 2 });
    expect(ids(newest)).toEqual([messageId(5999), messageId(5998)]);
    expect(newest.explain).toMatchObject({ indexUsed: "ordered_index(timeline)", rowsScanned: 3, rulesChecked: 3 });
    const older = await query({ orderBy: NEWEST_FIRST, limit: 2, cursor: newest.nextCursor });
    expect(ids(older)).toEqual([messageId(5997), messageId(5996)]);
    // The default order is the same index, backwards.
    expect(ids(await query({ limit: 2 }))).toEqual([messageId(0), messageId(1)]);

    // Equality and a range narrow what is read; the last page says there is no more.
    const range = { $gt: "2026-01-01T00:00:05.000Z", $lte: "2026-01-01T00:00:30.000Z" };
    const bots = await query({ where: { by: "bot", createdAt: range }, orderBy: NEWEST_FIRST });
    expect({ ids: ids(bots), next: bots.nextCursor, explain: bots.explain }).toMatchObject({
      ids: [messageId(30), messageId(20), messageId(10)],
      next: null,
      explain: { indexUsed: "ordered_index(by_author)", rowsScanned: 3 },
    });
    const group = await query({ collection: "messages", collectionGroup: true, where: { n: { $gte: 4000 } }, orderBy: [{ field: "n", dir: "asc" }], limit: 1 });
    expect([ids(group), group.explain?.indexUsed, group.explain?.rowsScanned]).toEqual([[messageId(4000)], "ordered_index(everywhere)", 2]);

    // A filter that no index narrows still may read no more than a scan.
    expect(await rejection(dbStub.queryRecords(org.owner, q({ where: { n: { $lt: 0 } }, orderBy: NEWEST_FIRST })))).toMatchObject({
      code: "SCAN_LIMIT_EXCEEDED",
      details: { indexUsed: "ordered_index(timeline)" },
    });

    // Entries follow their documents.
    await dbStub.updateRecord(org.owner, `${CHAT}/${messageId(5999)}`, { by: "bot" });
    await dbStub.deleteRecord(org.owner, `${CHAT}/${messageId(5990)}`);
    await dbStub.createRecord(org.owner, CHAT, { n: 6000, by: "bot" }, { id: "fresh" });
    expect(ids(await query({ where: { by: "bot" }, orderBy: NEWEST_FIRST, limit: 3 }))).toEqual(["fresh", messageId(5999), messageId(5980)]);

    const watched = await dbStub.watchRecords(org.owner, { collection: CHAT, orderBy: NEWEST_FIRST, limit: 1, timeoutMs: 0 });
    expect(watched).toMatchObject({ snapshot: { truncated: true, records: [{ id: "fresh" }] } });

    const { apiKey } = await org.orgStub.issueApiKey({ principalId: org.ownerId, principalType: "user", scopes: ["*"] });
    const res = await SELF.fetch(`${ORIGIN}/v1/orgs/${org.orgId}/sites/${databaseId}/realtime`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${apiKey}` },
    });
    const ws = res.webSocket!;
    const frames: LiveQueryServerFrame[] = [];
    let arrived = () => {};
    ws.addEventListener("message", (event) => {
      frames.push(JSON.parse(String(event.data)) as LiveQueryServerFrame);
      arrived();
    });
    ws.accept();
    const next = async () => {
      while (frames.length === 0) await new Promise<void>((resolve) => (arrived = resolve));
      return frames.shift()!;
    };
    const subscribe = (subId: string, more: object) => ws.send(JSON.stringify({ op: "subscribe", subId, collection: CHAT, orderBy: NEWEST_FIRST, limit: 2, ...more }));
    try {
      subscribe("first", { includeInitial: true });
      const subscribed = await next();
      expect(subscribed).toMatchObject({ op: "subscribed", subId: "first" });
      expect(await next()).toMatchObject({ op: "snapshot", truncated: true, records: [{ id: "fresh" }, { id: messageId(5999) }] });
      // A listener that lost its connection catches up on a collection of any size, too.
      subscribe("resumed", { afterSeq: (subscribed as { seq: number }).seq });
      expect(await next()).toMatchObject({ op: "subscribed", subId: "resumed" });
      expect(await next()).toMatchObject({ op: "synced", subId: "resumed" });
      await dbStub.createRecord(org.owner, CHAT, { n: 6001, by: "ada" }, { id: "live" });
      expect(await Promise.all([next(), next()])).toEqual(
        expect.arrayContaining(["first", "resumed"].map((subId) => expect.objectContaining({ subId, op: "event", event: "create", record: expect.objectContaining({ id: "live" }) }))),
      );
    } finally {
      ws.close();
    }
  });

  it("refuse a query its filters do not prove allowed, whatever the page it would have returned", async () => {
    const org = await setupOrg("ordered-rules");
    const { dbStub } = await org.createDatabase("notes");
    await applyTestRulesDo(dbStub, org.owner, {
      rules: "match /notes/{id} { allow list: if resource.data.visibility == 'public'; }",
      indexes: [{ name: "recent", collection: "notes", fields: [{ field: "at" }] }, { name: "public", collection: "notes", fields: [{ field: "visibility" }, { field: "at" }] }],
    });
    for (const [id, visibility] of [["a", "public"], ["b", "public"], ["c", "secret"]] as const) {
      await dbStub.createRecord(org.owner, "notes", { at: id, visibility }, { id });
    }
    const member = { ...org.owner, uid: "usr_someone", member: { ...org.owner.member!, id: "mem_someone", roles: ["member"] } };
    const page = (where?: QueryRequest["where"]) => q({ collection: "notes", limit: 1, orderBy: [{ field: "at", dir: "asc" }], ...(where ? { where } : {}) });
    // The first page holds only public notes, which must not be what allows it.
    expect(await rejection(dbStub.queryRecords(member, page()))).toMatchObject({ code: "RULE_DENIED" });
    const allowed = (await dbStub.queryRecords(member, page({ visibility: "public" }))) as QueryResponse;
    expect([ids(allowed), allowed.explain?.indexUsed]).toEqual([["a"], "ordered_index(public)"]);
  });
});
