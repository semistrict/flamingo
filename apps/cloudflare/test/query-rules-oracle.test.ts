import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  type AuthContext,
  type LiveQueryServerFrame,
  type QueryRequest,
  type QueryResponse,
} from "@flamingo/protocol";
import { env } from "./env.ts";
import { holdAlarms, rejection } from "./encryption-helpers.ts";
import { applyTestRulesDo } from "./git-site-helper.ts";

async function bootstrapOracleDb(label: string) {
  const orgId = createId("org");
  const ownerId = createId("user");
  const bobId = createId("user");
  const malloryId = createId("user");

  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: `Oracle ${label}`, opsLimit: 100_000 });

  for (const [principalId, roles] of [
    [ownerId, ["admin", "member"]],
    [bobId, ["member"]],
    [malloryId, ["member"]],
  ] as const) {
    await env.MEMBER_DO.getByName(doNames.member(orgId, principalId)).upsertMember({
      orgId,
      principalId,
      principalType: "user",
      roles: [...roles],
      siteGrants: ["*"],
    });
  }

  const bobKey = (
    await orgStub.issueApiKey({
      principalId: bobId,
      principalType: "user",
      scopes: ["data:read", "data:write"],
    })
  ).apiKey;
  const malloryKey = (
    await orgStub.issueApiKey({
      principalId: malloryId,
      principalType: "user",
      scopes: ["data:read", "data:write"],
    })
  ).apiKey;

  const dbMeta = await orgStub.createDatabase({ name: `oracle-${label}`, ownerId });
  const dbStub = env.DATABASE_DO.getByName(doNames.site(orgId, dbMeta.id));
  await holdAlarms(dbStub);

  const authFor = (uid: string, roles: string[], siteRoles: string[] = []): AuthContext => ({
    orgId,
    principalType: "user",
    uid,
    issuer: null,
    member: { id: `mem_${orgId}:${uid}`, roles, siteGrants: ["*"] },
    siteRoles,
    agent: null,
    session: null,
    claims: {},
    scopes: ["*"],
  });

  return {
    orgId,
    databaseId: dbMeta.id,
    dbStub,
    ownerId,
    bobId,
    malloryId,
    bobKey,
    malloryKey,
    ownerAuth: authFor(ownerId, ["admin", "member"], ["owner"]),
    bobAuth: authFor(bobId, ["member"]),
    malloryAuth: authFor(malloryId, ["member"]),
  };
}

function queryReq(overrides: Partial<QueryRequest> & { collection: string }): QueryRequest {
  return { collectionGroup: false, limit: 25, explain: false, ...overrides };
}

async function openRealtimeSocket(orgId: string, databaseId: string, token: string) {
  const res = await SELF.fetch(
    `https://flamingo.test/v1/orgs/${orgId}/sites/${databaseId}/realtime`,
    { headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` } },
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const queue: LiveQueryServerFrame[] = [];
  const waiters: Array<(frame: LiveQueryServerFrame) => void> = [];
  ws.addEventListener("message", (ev) => {
    const frame = JSON.parse(String(ev.data)) as LiveQueryServerFrame;
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else queue.push(frame);
  });
  const next = (timeoutMs = 3000): Promise<LiveQueryServerFrame> => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onFrame);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS frame after ${timeoutMs}ms`));
      }, timeoutMs);
      const onFrame = (frame: LiveQueryServerFrame) => {
        clearTimeout(timer);
        resolve(frame);
      };
      waiters.push(onFrame);
    });
  };
  return { ws, next };
}

describe("Security Rules query allow/deny oracle elimination", () => {
  it("denies Mallory identically whether Bob's salary matches or not across where range, $startsWith, FTS search, subtree '*', and LiveQuery subscribe", async () => {
    const ctx = await bootstrapOracleDb("salaries");

    await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
      rules: `
        match /public/{id} {
          allow read: if request.auth != null;
        }
        match /salaries/{id} {
          allow get, list: if resource.data.owner == request.auth.uid;
        }
      `,
      fullTextFields: [{ match: "salaries/{id}", fields: ["notes"] }],
    });

    await ctx.dbStub.createRecord(
      ctx.ownerAuth,
      "salaries",
      {
        owner: ctx.bobId,
        amount: 182000,
        code: "EXEC-ALPHA",
        notes: "confidential executive bonus",
      },
      { id: "sal_bob" },
    );

    // 1. Numeric range binary search: matching (150k) and non-matching (200k) MUST both fail RULE_DENIED
    const rangeMatch = await rejection(
      ctx.dbStub.queryRecords(
        ctx.malloryAuth,
        queryReq({ collection: "salaries", where: { owner: ctx.bobId, amount: { $gt: 150000 } } }),
      ),
    );
    const rangeMiss = await rejection(
      ctx.dbStub.queryRecords(
        ctx.malloryAuth,
        queryReq({ collection: "salaries", where: { owner: ctx.bobId, amount: { $gt: 200000 } } }),
      ),
    );
    expect(rangeMatch).toMatchObject({ code: "RULE_DENIED" });
    expect(rangeMiss).toMatchObject({ code: "RULE_DENIED" });

    // Omitting owner altogether: matching (150k) and non-matching (200k) MUST both fail RULE_DENIED
    const omitMatch = await rejection(
      ctx.dbStub.queryRecords(
        ctx.malloryAuth,
        queryReq({ collection: "salaries", where: { amount: { $gt: 150000 } } }),
      ),
    );
    const omitMiss = await rejection(
      ctx.dbStub.queryRecords(
        ctx.malloryAuth,
        queryReq({ collection: "salaries", where: { amount: { $gt: 200000 } } }),
      ),
    );
    expect(omitMatch).toMatchObject({ code: "RULE_DENIED" });
    expect(omitMiss).toMatchObject({ code: "RULE_DENIED" });

    // 2. $startsWith prefix oracle: matching prefix vs non-matching prefix MUST both fail RULE_DENIED
    const prefixMatch = await rejection(
      ctx.dbStub.queryRecords(
        ctx.malloryAuth,
        queryReq({ collection: "salaries", where: { code: { $startsWith: "EXEC-" } } }),
      ),
    );
    const prefixMiss = await rejection(
      ctx.dbStub.queryRecords(
        ctx.malloryAuth,
        queryReq({ collection: "salaries", where: { code: { $startsWith: "ZZZZ-" } } }),
      ),
    );
    expect(prefixMatch).toMatchObject({ code: "RULE_DENIED" });
    expect(prefixMiss).toMatchObject({ code: "RULE_DENIED" });

    // 3. Full-text search oracle: matching word vs non-matching word MUST both fail RULE_DENIED
    const ftsMatch = await rejection(
      ctx.dbStub.queryRecords(
        ctx.malloryAuth,
        queryReq({ collection: "salaries", search: { query: "executive" } }),
      ),
    );
    const ftsMiss = await rejection(
      ctx.dbStub.queryRecords(
        ctx.malloryAuth,
        queryReq({ collection: "salaries", search: { query: "nonexistentword" } }),
      ),
    );
    expect(ftsMatch).toMatchObject({ code: "RULE_DENIED" });
    expect(ftsMiss).toMatchObject({ code: "RULE_DENIED" });

    // 4. Subtree '*' bypass attempt: must NOT use /public/{id} to leak /salaries/{id}
    const treeMatch = await rejection(
      ctx.dbStub.queryRecords(
        ctx.malloryAuth,
        queryReq({ collection: "*", recursive: true, where: { amount: { $gt: 150000 } } }),
      ),
    );
    const treeMiss = await rejection(
      ctx.dbStub.queryRecords(
        ctx.malloryAuth,
        queryReq({ collection: "*", recursive: true, where: { amount: { $gt: 200000 } } }),
      ),
    );
    expect(treeMatch).toMatchObject({ code: "RULE_DENIED" });
    expect(treeMiss).toMatchObject({ code: "RULE_DENIED" });

    // 5. LiveQuery subscribe oracle: matching and non-matching subscriptions MUST both receive RULE_DENIED
    const malloryWs = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.malloryKey);
    try {
      malloryWs.ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "sub_match",
          collection: "salaries",
          where: { amount: { $gt: 150000 } },
          includeInitial: true,
        }),
      );
      expect(await malloryWs.next()).toMatchObject({ op: "error", subId: "sub_match", code: "RULE_DENIED" });

      malloryWs.ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "sub_miss",
          collection: "salaries",
          where: { amount: { $gt: 200000 } },
          includeInitial: true,
        }),
      );
      expect(await malloryWs.next()).toMatchObject({ op: "error", subId: "sub_miss", code: "RULE_DENIED" });
    } finally {
      malloryWs.ws.close();
    }

    // 6. Legitimate queries by Bob with where: { owner: bobId, ... } MUST succeed for both hits and misses!
    const bobHit = (await ctx.dbStub.queryRecords(
      ctx.bobAuth,
      queryReq({ collection: "salaries", where: { owner: ctx.bobId, amount: { $gt: 150000 } } }),
    )) as QueryResponse;
    expect(bobHit.records.map((r) => r.id)).toEqual(["sal_bob"]);

    const bobMiss = (await ctx.dbStub.queryRecords(
      ctx.bobAuth,
      queryReq({ collection: "salaries", where: { owner: ctx.bobId, amount: { $gt: 200000 } } }),
    )) as QueryResponse;
    expect(bobMiss.records).toEqual([]);

    const bobFts = (await ctx.dbStub.queryRecords(
      ctx.bobAuth,
      queryReq({ collection: "salaries", where: { owner: ctx.bobId }, search: { query: "executive" } }),
    )) as QueryResponse;
    expect(bobFts.records.map((r) => r.id)).toEqual(["sal_bob"]);

    const bobWs = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.bobKey);
    try {
      bobWs.ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "bob_sub",
          collection: "salaries",
          where: { owner: ctx.bobId, amount: { $gt: 200000 } },
          includeInitial: true,
        }),
      );
      expect(await bobWs.next()).toMatchObject({ op: "subscribed", subId: "bob_sub" });
      expect(await bobWs.next()).toMatchObject({ op: "snapshot", subId: "bob_sub", records: [] });
    } finally {
      bobWs.ws.close();
    }
  });

  it("H1: denies subtree '*', subtree 'public', and group 'secrets' statically when only /public/{id} is allowed", async () => {
    const ctx = await bootstrapOracleDb("h1-span");

    await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
      rules: `
        match /public/{id} {
          allow list: if true;
        }
      `,
    });

    await ctx.dbStub.createRecord(
      ctx.ownerAuth,
      "public/p1/secrets",
      { secret: "ALPHA-42" },
      { id: "s1" },
    );
    await ctx.dbStub.createRecord(
      ctx.ownerAuth,
      "private",
      { secret: "ALPHA-42" },
      { id: "pr1" },
    );

    // Every span query must return identical static RULE_DENIED whether hidden docs match $startsWith or not
    const probes: Array<Partial<QueryRequest> & { collection: string }> = [
      { collection: "*", recursive: true, where: { secret: { $startsWith: "ALPHA-" } } },
      { collection: "*", recursive: true, where: { secret: { $startsWith: "ZZZZ-" } } },
      { collection: "public", recursive: true, where: { secret: { $startsWith: "ALPHA-" } } },
      { collection: "public", recursive: true, where: { secret: { $startsWith: "ZZZZ-" } } },
      { collection: "secrets", collectionGroup: true, where: { secret: { $startsWith: "ALPHA-" } } },
      { collection: "secrets", collectionGroup: true, where: { secret: { $startsWith: "ZZZZ-" } } },
    ];
    for (const probe of probes) {
      const err = await rejection(ctx.dbStub.queryRecords(ctx.malloryAuth, queryReq(probe)));
      expect(err).toMatchObject({ code: "RULE_DENIED" });
    }
  });
});
