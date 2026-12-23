import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "./env.ts";
import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  FlamingoError,
  MAX_QUERY_SCAN_DOCUMENTS,
  type AuthContext,
  type LiveQueryServerFrame,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { PRE_AUTH_HEADER } from "../src/realtime-headers.ts";
import { rollbackDatabase } from "../src/rollback.ts";
import { buildFlamingoBackend } from "../src/backend.ts";
import { resolveViewerName } from "../src/sites/viewer.ts";
import { applyTestRulesDo, deployTestSiteDo } from "./git-site-helper.ts";

async function bootstrapOrg(label: string, opts?: { opsLimit?: number }) {
  const orgId = createId("org");
  const ownerId = createId("user");
  const memberId = createId("user");
  const otherId = createId("user");

  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: `Org ${label}`, opsLimit: opts?.opsLimit ?? 100_000 });

  for (const [principalId, roles] of [
    [ownerId, ["admin", "member"]],
    [memberId, ["member"]],
    [otherId, ["member"]],
  ] as const) {
    await env.MEMBER_DO.getByName(doNames.member(orgId, principalId)).upsertMember({
      orgId,
      principalId,
      principalType: "user",
      roles: [...roles],
      siteGrants: ["*"],
    });
  }

  const ownerKey = (
    await orgStub.issueApiKey({ principalId: ownerId, principalType: "user", scopes: ["*"] })
  ).apiKey;
  const memberKey = (
    await orgStub.issueApiKey({
      principalId: memberId,
      principalType: "user",
      scopes: ["data:read", "data:write"],
    })
  ).apiKey;
  const otherKey = (
    await orgStub.issueApiKey({
      principalId: otherId,
      principalType: "user",
      scopes: ["data:read", "data:write"],
    })
  ).apiKey;

  const dbMeta = await orgStub.createDatabase({ name: `db-${label}`, ownerId });
  const dbStub = env.DATABASE_DO.getByName(doNames.site(orgId, dbMeta.id));

  const authFor = (uid: string, roles: string[]): AuthContext => ({
    orgId,
    principalType: "user",
    uid,
    issuer: null,
    member: { id: `mem_${orgId}:${uid}`, roles, siteGrants: ["*"] },
    siteRoles: uid === ownerId ? ["owner"] : [],
    agent: null,
    session: null,
    claims: {},
    scopes: ["*"],
  });

  return {
    orgId,
    databaseId: dbMeta.id,
    orgStub,
    dbStub,
    ownerId,
    memberId,
    otherId,
    ownerKey,
    memberKey,
    otherKey,
    ownerAuth: authFor(ownerId, ["admin", "member"]),
    memberAuth: authFor(memberId, ["member"]),
    otherAuth: authFor(otherId, ["member"]),
  };
}

function createWsReader(ws: WebSocket) {
  const queue: LiveQueryServerFrame[] = [];
  const waiters: Array<(frame: LiveQueryServerFrame) => void> = [];
  ws.addEventListener("message", (ev) => {
    const frame = JSON.parse(String(ev.data)) as LiveQueryServerFrame;
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else queue.push(frame);
  });
  return {
    next(timeoutMs = 3000): Promise<LiveQueryServerFrame> {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(onFrame);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for WebSocket frame after ${timeoutMs}ms`));
        }, timeoutMs);
        const onFrame = (frame: LiveQueryServerFrame) => {
          clearTimeout(timer);
          resolve(frame);
        };
        waiters.push(onFrame);
      });
    },
    async expectNoFrame(waitMs = 150): Promise<void> {
      await new Promise((r) => setTimeout(r, waitMs));
      expect(queue).toEqual([]);
    },
  };
}

async function expectThrows(fn: () => Promise<unknown>, pattern?: RegExp): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeDefined();
  if (pattern) {
    const msg = caught instanceof Error ? caught.message : String(caught);
    expect(msg).toMatch(pattern);
  }
}

describe("Hotbed Batch 1 fixes: rollback, idempotency isolation, live auth revocation/expiry, quota return", () => {
  it("#16577: rollbackDatabase restarts the object and records the rollback in the restored session", async () => {
    const calls: string[] = [];
    let restarted = false;
    const fakeStub = {
      async rollbackToCheckpoint(_auth: AuthContext, checkpointId: string) {
        calls.push(`rollbackToCheckpoint:${checkpointId}`);
        return { restored: true as const, checkpointId, bookmark: "bm_native_123", label: "before-migration", restart: true };
      },
      async recordRestoredRollback(_auth: AuthContext, rollback: { checkpointId: string; bookmark: string; label: string | null }) {
        calls.push(`recordRestoredRollback:${rollback.checkpointId}:${rollback.bookmark}:${rollback.label}`);
        // The first entry after arming the restore restarts the object, which fails that call.
        if (!restarted) {
          restarted = true;
          throw new Error("Restarting to restore a checkpoint.");
        }
      },
    };
    const fakeEnv = { DATABASE_DO: { getByName: () => fakeStub } } as unknown as typeof env;
    const auth: AuthContext = {
      orgId: "org_test",
      principalType: "user",
      uid: "usr_owner",
      issuer: null,
      member: { id: "mem_org_test:usr_owner", roles: ["admin"], siteGrants: ["*"] },
      siteRoles: ["owner"],
      agent: null,
      session: null,
      claims: {},
      scopes: ["*"],
    };

    const res = await rollbackDatabase(fakeEnv, auth, "db_1", "chk_1");
    expect(res).toEqual({ restored: true, checkpointId: "chk_1", bookmark: "bm_native_123" });
    expect(calls).toEqual([
      "rollbackToCheckpoint:chk_1",
      "recordRestoredRollback:chk_1:bm_native_123:before-migration",
      "recordRestoredRollback:chk_1:bm_native_123:before-migration",
    ]);

    // A Flamingo error from the restored session is its answer: it propagates, without retrying.
    calls.length = 0;
    const deniedStub = {
      ...fakeStub,
      async recordRestoredRollback() {
        calls.push("recordRestoredRollback");
        throw new FlamingoError("FORBIDDEN_SCOPE", "denied");
      },
    };
    await expect(
      rollbackDatabase({ DATABASE_DO: { getByName: () => deniedStub } } as unknown as typeof env, auth, "db_1", "chk_1"),
    ).rejects.toThrow("denied");
    expect(calls).toEqual(["rollbackToCheckpoint:chk_1", "recordRestoredRollback"]);
  });

  it("#16266: scopes idempotency keys per principal and prevents replay disclosure after access revocation", async () => {
    const ctx = await bootstrapOrg("idempotency");
    await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
      rules: `
        match /secrets/{docId} {
          allow get, update: if request.auth != null && resource.data.allowedUid == request.auth.uid;
        }
      `,
    });

    await ctx.dbStub.createRecord(
      ctx.ownerAuth,
      "secrets",
      { allowedUid: ctx.memberId, secretNote: "top-secret-for-member", status: "open" },
      { id: "doc1" },
    );

    // 1. Authorized member updates with deterministic idempotency key.
    const first = (await ctx.dbStub.updateRecord(
      ctx.memberAuth,
      "secrets/doc1",
      { status: "done" },
      { idempotencyKey: "shared-key-1" },
    )) as unknown as RecordEnvelope;
    expect(first.data.secretNote).toBe("top-secret-for-member");
    expect(first.data.status).toBe("done");

    // 2. Unauthorized second principal uses the exact same idempotencyKey + payload:
    //    must NOT hit the first principal's cached response and must be rejected by rules.
    await expectThrows(
      () =>
        ctx.dbStub.updateRecord(
          ctx.otherAuth,
          "secrets/doc1",
          { status: "done" },
          { idempotencyKey: "shared-key-1" },
        ),
      /RULE_DENIED/,
    );

    // 3. Same member retries while still authorized -> idempotent replay succeeds cleanly.
    const replay = (await ctx.dbStub.updateRecord(
      ctx.memberAuth,
      "secrets/doc1",
      { status: "done" },
      { idempotencyKey: "shared-key-1" },
    )) as unknown as RecordEnvelope;
    expect(replay.version).toBe(first.version);
    expect(replay.data.secretNote).toBe("top-secret-for-member");

    // 4. Owner revokes member's access to the record -> member replaying the old key must be denied.
    await ctx.dbStub.updateRecord(ctx.ownerAuth, "secrets/doc1", { allowedUid: ctx.otherId });
    await expectThrows(
      () =>
        ctx.dbStub.updateRecord(
          ctx.memberAuth,
          "secrets/doc1",
          { status: "done" },
          { idempotencyKey: "shared-key-1" },
        ),
      /RULE_DENIED/,
    );
  });

  it("preserves a verified guest restriction when refreshing an ordinary member on a socket", async () => {
    const { dbStub, ownerAuth, memberAuth, memberId } = await bootstrapOrg("live-guest");
    await dbStub.setPrincipalRoles(ownerAuth, memberId, ["reader"]);
    await applyTestRulesDo(dbStub, ownerAuth, { rules: `
      match /shared/{id} { allow read: if true; }
      match /internal/{id} { allow read: if !request.auth.token.flamingo.is_guest; }
    ` });
    const upgraded = await dbStub.fetch("https://flamingo.test/realtime", {
      headers: { Upgrade: "websocket", [PRE_AUTH_HEADER]: JSON.stringify({ ...memberAuth, isGuest: true }) },
    });
    expect(upgraded.status).toBe(101);
    const ws = upgraded.webSocket!;
    ws.accept();
    const reader = createWsReader(ws);
    try {
      const subscribe = (collection: string) => ws.send(JSON.stringify({
        op: "subscribe", subId: collection, collection, includeInitial: false,
      }));
      subscribe("internal");
      expect(await reader.next()).toMatchObject({ op: "error", code: "RULE_DENIED" });
      subscribe("shared");
      expect(await reader.next()).toMatchObject({ op: "subscribed" });
      await dbStub.setPrincipalRoles(ownerAuth, memberId, []);
      await dbStub.createRecord(ownerAuth, "shared", { text: "restricted" });
      expect(await reader.next()).toMatchObject({ op: "error", code: "FORBIDDEN_SCOPE" });
    } finally {
      ws.close();
    }
  });

  it("#16270: revoking org admin role or database grant takes effect immediately on open LiveQuery sockets", async () => {
    const ctx = await bootstrapOrg("live-revoke");
    await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
      rules: `
        match /private/{id} {
          allow read, write: if false;
        }
      `,
    });

    // Give memberId org admin role initially (bypasses rules), then connect a WebSocket.
    const memberDo = env.MEMBER_DO.getByName(doNames.member(ctx.orgId, ctx.memberId));
    await memberDo.upsertMember({
      orgId: ctx.orgId,
      principalId: ctx.memberId,
      principalType: "user",
      roles: ["admin", "member"],
      siteGrants: ["*"],
    });

    const upgrade = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime`,
      { headers: { Upgrade: "websocket", Authorization: `Bearer ${ctx.memberKey}` } },
    );
    expect(upgrade.status).toBe(101);
    const ws = upgrade.webSocket!;
    ws.accept();
    const reader = createWsReader(ws);

    ws.send(JSON.stringify({ op: "subscribe", subId: "s1", collection: "private", includeInitial: true }));
    expect((await reader.next()).op).toBe("subscribed");
    expect((await reader.next()).op).toBe("snapshot");

    // While still org admin, member receives newly created protected record.
    await ctx.dbStub.createRecord(ctx.ownerAuth, "private", { secret: "v1" }, { id: "p1" });
    const ev1 = await reader.next();
    expect(ev1.op).toBe("event");
    if (ev1.op === "event") {
      expect(ev1.record.data.secret).toBe("v1");
    }

    // Revoke org admin role in MemberDO -> existing socket must NOT receive subsequent protected writes
    // and must fail new subscriptions to `private`.
    await memberDo.upsertMember({
      orgId: ctx.orgId,
      principalId: ctx.memberId,
      principalType: "user",
      roles: ["member"],
      siteGrants: ["*"],
    });

    await ctx.dbStub.createRecord(ctx.ownerAuth, "private", { secret: "v2" }, { id: "p2" });
    await reader.expectNoFrame(200);

    ws.send(JSON.stringify({ op: "subscribe", subId: "s2", collection: "private", includeInitial: false }));
    const subErr = await reader.next();
    expect(subErr.op).toBe("error");
    if (subErr.op === "error") {
      expect(subErr.code).toBe("RULE_DENIED");
    }

    // Now allow public reads on /open, subscribe, then revoke member's siteGrants for this DB.
    await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
      rules: `
        match /open/{id} {
          allow read: if request.auth != null;
        }
      `,
    });
    ws.send(JSON.stringify({ op: "subscribe", subId: "s3", collection: "open", includeInitial: false }));
    expect((await reader.next()).op).toBe("subscribed");

    await memberDo.upsertMember({
      orgId: ctx.orgId,
      principalId: ctx.memberId,
      principalType: "user",
      roles: ["member"],
      siteGrants: ["db_some_other_db"],
    });

    await ctx.dbStub.createRecord(ctx.ownerAuth, "open", { msg: "after-grant-revoke" }, { id: "o1" });
    const grantErr = await reader.next();
    expect(grantErr.op).toBe("error");
    if (grantErr.op === "error") {
      expect(grantErr.code).toBe("FORBIDDEN_SCOPE");
    }
    await reader.expectNoFrame(150);

    ws.close();
  });

  it("#16271: pauses LiveQuery delivery with TOKEN_EXPIRED on token expiry and resumes after op:auth refresh", async () => {
    const ctx = await bootstrapOrg("live-expiry");
    await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
      rules: `
        match /items/{id} {
          allow read: if request.auth != null;
        }
      `,
    });

    // Issue a Flamingo OAuth 2.1 token for the agent and shorten its expiry to 300ms for the test.
    const agent = await ctx.orgStub.registerAgent({
      name: "short-lived-agent",
      kind: "runtime",
      scopes: ["data:read", "data:write"],
    });
    const shortGrant = await ctx.orgStub.exchangeAgentClientCredentials({
      clientId: agent.clientId,
      clientSecret: agent.clientSecret,
      scope: "data:read",
    });
    await runInDurableObject(ctx.orgStub, async (_instance, state) => {
      state.storage.sql.exec("UPDATE _oauth_tokens SET expires_at = ?", Date.now() + 300);
    });

    const upgrade = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime`,
      { headers: { Upgrade: "websocket", Authorization: `Bearer ${shortGrant.access_token}` } },
    );
    expect(upgrade.status).toBe(101);
    const ws = upgrade.webSocket!;
    ws.accept();
    const reader = createWsReader(ws);

    ws.send(JSON.stringify({ op: "subscribe", subId: "s1", collection: "items", includeInitial: false }));
    const registered = await reader.next();
    expect(registered).toMatchObject({ op: "subscribed", subId: "s1", seq: expect.any(Number) });
    if (registered.op !== "subscribed") throw new Error("Expected registration");

    // Wait for the short-lived token to expire.
    await new Promise((r) => setTimeout(r, 400));

    // Write a record while token is expired -> socket receives TOKEN_EXPIRED error and NOT the event.
    await ctx.dbStub.createRecord(ctx.ownerAuth, "items", { title: "while-expired" }, { id: "i1" });
    const expiredFrame = await reader.next();
    expect(expiredFrame.op).toBe("error");
    if (expiredFrame.op === "error") {
      expect(expiredFrame.code).toBe("TOKEN_EXPIRED");
    }
    await reader.expectNoFrame(150);

    // New subscribe while expired is also rejected with TOKEN_EXPIRED.
    ws.send(JSON.stringify({ op: "subscribe", subId: "s2", collection: "items", includeInitial: false }));
    const subExpired = await reader.next();
    expect(subExpired.op).toBe("error");
    if (subExpired.op === "error") {
      expect(subExpired.code).toBe("TOKEN_EXPIRED");
    }

    // Mint a fresh token and send { op: "auth", token } to resume on the same socket.
    const freshGrant = await ctx.orgStub.exchangeAgentClientCredentials({
      clientId: agent.clientId,
      clientSecret: agent.clientSecret,
      scope: "data:read",
      ttlSeconds: 300,
    });
    ws.send(JSON.stringify({ op: "auth", token: freshGrant.access_token }));
    const authOk = await reader.next();
    expect(authOk.op).toBe("auth_ok");
    if (authOk.op === "auth_ok") {
      expect(authOk.principalId).toBe(agent.agentId);
      expect(typeof authOk.expiresAt).toBe("number");
    }

    // Subsequent writes resume delivering normally on the existing subscription.
    await ctx.dbStub.createRecord(ctx.ownerAuth, "items", { title: "after-refresh" }, { id: "i2" });
    const resumedEvent = await reader.next();
    expect(resumedEvent.op).toBe("event");
    if (resumedEvent.op === "event") {
      expect(resumedEvent.record.id).toBe("i2");
      expect(resumedEvent.record.data.title).toBe("after-refresh");
    }

    // Replay the first change using the cursor from the events-only registration.
    ws.send(JSON.stringify({
      op: "subscribe", subId: "s1", collection: "items", includeInitial: false, afterSeq: registered.seq,
    }));
    expect(await reader.next()).toMatchObject({ op: "subscribed", subId: "s1" });
    expect(await reader.next()).toMatchObject({ op: "event", subId: "s1", record: { id: "i1" } });
    expect(await reader.next()).toMatchObject({ op: "event", subId: "s1", record: { id: "i2" } });
    expect(await reader.next()).toMatchObject({ op: "synced", subId: "s1" });

    ws.close();
  });

  it("#16269: deleting a database reclaims its unused quota lease back to the org", async () => {
    // Org with 10_000 ops limit: DBs lease lazily on first op, capped at 10% (1_000) per chunk.
    const ctx = await bootstrapOrg("quota-reclaim", { opsLimit: 10_000 });
    const readOpsLeased = () =>
      runInDurableObject(ctx.orgStub, async (_instance, state) => {
        const row = state.storage.sql
          .exec<{ ops_leased: number }>("SELECT ops_leased FROM _org_meta LIMIT 1")
          .toArray()[0];
        return row?.ops_leased ?? -1;
      });
    // First op on DB 1 leases a 1_000-op chunk lazily.
    expect(await readOpsLeased()).toBe(0);
    await ctx.dbStub.getRecord(ctx.ownerAuth, "items/probe");
    expect(await readOpsLeased()).toBe(1_000);

    // Create a second DB and perform one op -> leases another 1_000 (total 2_000 leased).
    const secondDb = await ctx.orgStub.createDatabase({ name: "temp-db", ownerId: ctx.ownerId });
    const secondStub = env.DATABASE_DO.getByName(doNames.site(ctx.orgId, secondDb.id));
    await secondStub.getRecord(ctx.ownerAuth, "items/probe");
    expect(await readOpsLeased()).toBe(2_000);

    // Delete the second DB -> its unused 999 ops lease must be returned to the org.
    await ctx.orgStub.deleteDatabase({ databaseId: secondDb.id, confirmDatabaseId: secondDb.id });
    expect(await readOpsLeased()).toBe(1_001);

    // A third DB can lease ops and write normally under the hard cap.
    const thirdDb = await ctx.orgStub.createDatabase({ name: "third-db", ownerId: ctx.ownerId });
    const thirdStub = env.DATABASE_DO.getByName(doNames.site(ctx.orgId, thirdDb.id));
    const rec = (await thirdStub.createRecord(
      ctx.ownerAuth,
      "items",
      { ok: true },
      { id: "r1" },
    )) as unknown as RecordEnvelope;
    expect(rec.id).toBe("r1");
    expect(await readOpsLeased()).toBe(2_001);
  });

  it("#16590: rulesTest simulates actorAgent and reports which function/condition failed", async () => {
    const ctx = await bootstrapOrg("rules-test-actor-agent");
    await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
      rules: `
        function isOrgMember() {
          return request.auth != null && request.auth.token.flamingo.org_member == true;
        }
        function isAgent() {
          return request.auth.token.flamingo.actor_agent != null;
        }
        match /issues/{issueId} {
          allow update: if isOrgMember() && !isAgent();
        }
      `,
    });

    const asHuman = await ctx.dbStub.rulesTest(ctx.ownerAuth, {
      method: "update",
      path: "issues/iss_1",
      auth: { uid: ctx.memberId, principalType: "user", roles: ["member"] },
      resource: { data: { status: "open" } },
      requestData: { status: "closed" },
    });
    expect(asHuman.allowed).toBe(true);

    const asCodingAgent = await ctx.dbStub.rulesTest(ctx.ownerAuth, {
      method: "update",
      path: "issues/iss_1",
      auth: {
        uid: ctx.memberId,
        principalType: "user",
        roles: ["member"],
        actorAgent: "Robin",
      },
      resource: { data: { status: "open" } },
      requestData: { status: "closed" },
    });
    expect(asCodingAgent.allowed).toBe(false);
    expect(asCodingAgent.evaluations[0]?.checks).toEqual([
      { expr: "isOrgMember()", result: true, fn: "isOrgMember" },
      {
        expr: "!isAgent()",
        result: false,
        fn: "isAgent",
        details: [{ expr: "isAgent()", result: true, fn: "isAgent" }],
      },
    ]);
  });

  it("#16593, #16594, #16585: roles_set/roles_list backend, enforceRules ('View as member'), and viewer display name fallback", async () => {
    const ctx = await bootstrapOrg("roles-and-view-as-member");
    await env.USER_DO.getByName(doNames.user(ctx.ownerId)).upsertUser({
      userId: ctx.ownerId,
      displayName: "Ada Lovelace",
    });

    // #16585: resolveViewerName falls back to UserDO displayName when session/claims have no name (e.g. site_preview).
    expect(await resolveViewerName(env, ctx.ownerAuth, null)).toBe("Ada Lovelace");

    // #16593: rolesList / rolesSet via FlamingoBackend grant custom DB roles visible in rules.
    const backend = buildFlamingoBackend(env, "https://flamingo.test");
    await backend.rolesSet(ctx.ownerAuth, {
      siteId: ctx.databaseId,
      principalId: ctx.memberId,
      roles: ["approver"],
    });
    const listed = await backend.rolesList(ctx.ownerAuth, { siteId: ctx.databaseId });
    expect(listed.roles).toContainEqual({ principalId: ctx.memberId, roles: ["approver"] });

    // #16594: With enforceRules: true ("View as member"), an owner/admin no longer bypasses Security Rules.
    await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
      rules: `
        match /prs/{prId} {
          allow read: if request.auth.token.flamingo.org_member == true;
          allow update: if request.auth.token.flamingo.org_member == true
            && resource.data.authorId != request.auth.uid;
        }
      `,
    });
    await ctx.dbStub.createRecord(
      ctx.ownerAuth,
      "prs",
      { authorId: ctx.ownerId, approved: false },
      { id: "pr_1" },
    );

    // Owner normally bypasses rules and can update their own PR.
    const ownerUpdate = (await ctx.dbStub.updateRecord(ctx.ownerAuth, "prs/pr_1", {
      approved: true,
    })) as unknown as RecordEnvelope;
    expect(ownerUpdate.data.approved).toBe(true);

    // With enforceRules: true ("View as member"), owner hits the rule and is denied approving their own PR!
    const viewAsMemberAuth: AuthContext = { ...ctx.ownerAuth, enforceRules: true };
    await expectThrows(
      () => ctx.dbStub.updateRecord(viewAsMemberAuth, "prs/pr_1", { approved: false }),
      /RULE_DENIED/,
    );
  });

  it("#16595 & #16596: shell chrome and sandbox pages honor org theme /npm/ stylesheets and customCss :root tokens", async () => {
    const ctx = await bootstrapOrg("org-theme-chrome");
    await ctx.orgStub.setOrgTheme(
      {
        appearance: "system",
        stylesheets: ["/npm/@langchain/macaw@1.0.0/tokens.css"],
        customCss: ":root { --primary: #0ea5e9; }\n.page-only-rule { border: 1px solid red; }",
      },
      ctx.ownerId,
    );
    await deployTestSiteDo(ctx.dbStub, ctx.ownerAuth, {
      "index.html": "<!doctype html><html><head><title>Macaw Board</title></head><body><h1>Hello</h1></body></html>",
    });

    const shellRes = await SELF.fetch(`https://flamingo.test/sites/${ctx.orgId}/${ctx.databaseId}/`, {
      headers: { Authorization: `Bearer ${ctx.memberKey}` },
    });
    expect(shellRes.status).toBe(200);
    const shellHtml = await shellRes.text();
    expect(shellHtml).toContain('<link rel="stylesheet" href="/npm/@langchain/macaw@1.0.0/tokens.css">');
    expect(shellHtml).toContain("--primary:#0ea5e9;");
    expect(shellHtml).not.toContain(".page-only-rule");
    expect(shellHtml).toContain(':where(:root[data-flamingo-appearance="dark"])');

    // Shell bundle uses org theme CSS variables rather than hardcoded Flamingo pink chrome styles
    const shellScriptMatch = shellHtml.match(/<script src="(\/__flamingo\/shell[^"]+)"/);
    expect(shellScriptMatch).not.toBeNull();
    const shellJs = await (await SELF.fetch(`https://flamingo.test${shellScriptMatch![1]}`)).text();
    expect(shellJs).toContain("var(--primary");
    expect(shellJs).toContain("var(--background");

    // Sandbox HTML also carries the /npm/ token stylesheet and zero-specificity defaults
    const sandboxSrcMatch = shellHtml.match(/data-src="([^"]+)"/);
    expect(sandboxSrcMatch).not.toBeNull();
    const sandboxRes = await SELF.fetch(`https://flamingo.test${sandboxSrcMatch![1]}`);
    expect(sandboxRes.status).toBe(200);
    const sandboxHtml = await sandboxRes.text();
    expect(sandboxHtml).toContain('<link rel="stylesheet" href="/npm/@langchain/macaw@1.0.0/tokens.css">');
    expect(sandboxHtml).toContain(':where(:root[data-flamingo-appearance="dark"])');
    expect(sandboxHtml).toContain(".page-only-rule");
  });

  it("#16086: atomic batch getAfter()/existsAfter() sees later writes in the same batch and rolls back on failure", async () => {
    const ctx = await bootstrapOrg("batch-get-after");
    await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
      rules: `
        match /orders/{orderId} {
          allow read: if request.auth != null;
          allow create: if request.auth != null
            && getAfter(/inventory/item_1).data.stock >= 0
            && getAfter(/inventory/item_1).data.stock == get(/inventory/item_1).data.stock - 1;
        }
        match /inventory/{itemId} {
          allow read: if request.auth != null;
          allow update: if request.auth != null
            && existsAfter(/orders/$(request.resource.data.lastOrderId))
            && request.resource.data.stock >= 0;
        }
      `,
    });
    await ctx.dbStub.createRecord(
      ctx.ownerAuth,
      "inventory",
      { stock: 5, lastOrderId: null },
      { id: "item_1" },
    );

    // Companion update (`inventory/item_1`) FOLLOWS the guarded create (`orders/ord_1`)!
    const batchRes = (await ctx.dbStub.batch(ctx.memberAuth, [
      { op: "create", collection: "orders", id: "ord_1", data: { itemId: "item_1" } },
      { op: "update", path: "inventory/item_1", data: { stock: 4, lastOrderId: "ord_1" } },
    ])) as unknown as { results: unknown[] };
    expect(batchRes.results).toHaveLength(2);
    const inv = (await ctx.dbStub.getRecord(ctx.ownerAuth, "inventory/item_1")) as unknown as RecordEnvelope | null;
    expect(inv?.data).toEqual({ stock: 4, lastOrderId: "ord_1" });
    const ord = (await ctx.dbStub.getRecord(ctx.ownerAuth, "orders/ord_1")) as unknown as RecordEnvelope | null;
    expect(ord?.data).toEqual({ itemId: "item_1" });

    // A failing batch (op 2 fails its rule) rolls back op 1 atomically — zero partial writes!
    await expectThrows(
      () =>
        ctx.dbStub.batch(ctx.memberAuth, [
          { op: "create", collection: "orders", id: "ord_fail", data: { itemId: "item_1" } },
          { op: "update", path: "inventory/item_1", data: { stock: -1, lastOrderId: "ord_fail" } },
        ]),
      /RULE_DENIED/,
    );
    expect(await ctx.dbStub.getRecord(ctx.ownerAuth, "orders/ord_fail")).toBeNull();
    const invAfter = (await ctx.dbStub.getRecord(ctx.ownerAuth, "inventory/item_1")) as unknown as RecordEnvelope | null;
    expect(invAfter?.data.stock).toBe(4);
  });

  it("rejects invalid subscriptions without registering or charging for a snapshot", async () => {
    const ctx = await bootstrapOrg("live-validate");
    const res = await SELF.fetch(`https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${ctx.memberKey}` },
    });
    const ws = res.webSocket!;
    ws.accept();
    const reader = createWsReader(ws);
    const counts = () => runInDurableObject(ctx.dbStub, (_, state) => state.storage.sql.exec(
      "SELECT (SELECT COUNT(*) FROM _live_subscriptions) AS subs, (SELECT COUNT(*) FROM _usage_outbox) AS usage",
    ).one());
    try {
      const before = await counts();
      for (const options of [
        { limit: 0 }, { limit: -1 }, { limit: 1001 }, { limit: 1.1 }, { limit: "2" },
        { where: { $or: [null] } }, { where: { status: { $in: 1 } } },
        { orderBy: [{ field: "status", dir: "down" }] },
      ]) {
        ws.send(JSON.stringify({ op: "subscribe", subId: "bad", collection: "docs", includeInitial: true, ...options }));
        const frame = await reader.next();
        expect(frame).toMatchObject({
          op: "error", code: "INVALID_QUERY", subId: "bad", details: { limitRange: "1..1000" },
          message: expect.any(String), hint: expect.any(String),
        });
        if ("limit" in options && frame.op === "error") expect(frame.message).toContain("1..1000");
      }
      expect(await counts()).toEqual(before);
    } finally {
      ws.close();
    }
  });

  it("uses the full live limit for snapshot and event authorization", async () => {
    const ctx = await bootstrapOrg("live-limit");
    await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
      rules: "match /docs/{id} { allow list: if request.query.limit == 1000; }",
    });
    await ctx.dbStub.batch(ctx.ownerAuth, Array.from({ length: 100 }, (_, i) => ({
      op: "create" as const, collection: "docs", id: `item${i}`, data: { i },
    })));
    await ctx.dbStub.createRecord(ctx.ownerAuth, "docs", { i: 100 }, { id: "last" });
    const res = await SELF.fetch(`https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${ctx.memberKey}` },
    });
    const ws = res.webSocket!;
    ws.accept();
    const reader = createWsReader(ws);
    try {
      ws.send(JSON.stringify({ op: "subscribe", subId: "wide", collection: "docs", limit: 1000, includeInitial: true }));
      expect(await reader.next()).toMatchObject({ op: "subscribed", subId: "wide" });
      const snapshot = await reader.next();
      if (snapshot.op !== "snapshot") throw new Error(`Expected a snapshot, got ${snapshot.op}`);
      expect(snapshot.records).toHaveLength(101);
      expect(snapshot.truncated).toBeFalsy();
      await ctx.dbStub.updateRecord(ctx.ownerAuth, "docs/last", { i: 101 });
      expect(await reader.next()).toMatchObject({ op: "event", event: "update", record: { id: "last" } });
    } finally {
      ws.close();
    }
  });

  it("refills all 50 ordered slots through an index and requests resync for an over-budget scan", async () => {
    const ctx = await bootstrapOrg("live-refill");
    const { dbStub, ownerAuth } = ctx;
    await applyTestRulesDo(dbStub, ownerAuth, {
      rules: "match /messages/{id} { allow read: if exists(/members/$(request.auth.uid)); }",
      indexedFields: [{ match: "messages/{id}", fields: ["kind"] }],
    });
    const join = () => dbStub.createRecord(ownerAuth, "members", { joined: true }, { id: ctx.memberId });
    await join();
    await dbStub.createRecord(ownerAuth, "messages", { kind: "news", n: 0 }, { id: "z0" });
    const res = await SELF.fetch(`https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${ctx.memberKey}` },
    });
    const ws = res.webSocket!;
    ws.accept();
    const reader = createWsReader(ws);
    try {
      for (const subId of ["filtered", "all"]) {
        ws.send(JSON.stringify({
          op: "subscribe", subId, collection: "messages", limit: 50, includeInitial: true,
          where: subId === "filtered" ? { kind: "news" } : undefined, orderBy: [{ field: "n", dir: "desc" }],
        }));
        expect(await reader.next()).toMatchObject({ op: "subscribed", subId });
        expect(await reader.next()).toMatchObject({ op: "snapshot", subId, records: [{ id: "z0" }] });
      }
      await dbStub.deleteRecord(ownerAuth, `members/${ctx.memberId}`);
      for (let i = 0; i < 2; i++) expect(await reader.next()).toMatchObject({ event: "leave" });
      // Unrelated rows push the records of interest beyond the first scan window.
      await runInDurableObject(dbStub, (_, state) => {
        const now = new Date().toISOString();
        state.storage.sql.exec(
          `WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM ids WHERE i < ?)
           INSERT INTO _records (collection_path, collection_name, id, path, data_json, owner_id, created_at, updated_at)
           SELECT 'messages', 'messages', 'a' || i, 'messages/a' || i, '{}', ?, ?, ? FROM ids`,
          MAX_QUERY_SCAN_DOCUMENTS, ctx.ownerId, now, now,
        );
      });
      await dbStub.batch(ownerAuth, Array.from({ length: 52 }, (_, i) => ({
        op: "create" as const, collection: "messages", id: `z${i + 1}`, data: { kind: "news", n: i + 1 },
      })));
      await join();
      const frames = await Promise.all(Array.from({ length: 51 }, () => reader.next()));
      expect(frames.find((f) => f.op === "overflow")).toMatchObject({ subId: "all", resyncRequired: true });
      const enters = frames.filter((f) => f.op === "event");
      expect(enters.map((f) => [f.subId, f.event, f.record.data.n])).toEqual(
        Array.from({ length: 50 }, (_, i) => ["filtered", "enter", 52 - i]),
      );
    } finally {
      ws.close();
    }
  });

  it("#16267: related-record changes emit live leave/enter events when rules use exists()/get()", async () => {
    const ctx = await bootstrapOrg("live-related-membership");
    await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
      rules: `
        match /rooms/{roomId}/members/{uid} {
          allow read: if request.auth != null && request.auth.uid == uid;
        }
        match /rooms/{roomId}/messages/{msgId} {
          allow read: if request.auth != null
            && exists(/rooms/$(roomId)/members/$(request.auth.uid));
        }
      `,
    });
    await ctx.dbStub.createRecord(
      ctx.ownerAuth,
      "rooms/r1/members",
      { joined: true },
      { id: ctx.memberId },
    );
    await ctx.dbStub.createRecord(
      ctx.ownerAuth,
      "rooms/r1/messages",
      { text: "secret room message" },
      { id: "m1" },
    );

    const wsRes = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime`,
      {
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${ctx.memberKey}`,
        },
      },
    );
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    ws.accept();
    const reader = createWsReader(ws);

    try {
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "room_msgs",
          collection: "rooms/r1/messages",
          includeInitial: true,
        }),
      );
      const subFrame = await reader.next();
      expect(subFrame.op).toBe("subscribed");
      const snap = await reader.next();
      expect(snap.op).toBe("snapshot");
      if (snap.op === "snapshot") {
        expect(snap.records.map((r) => r.path)).toEqual(["rooms/r1/messages/m1"]);
      }

      // Removing Bob's membership doc immediately sends `leave` for the already-delivered message!
      await ctx.dbStub.deleteRecord(ctx.ownerAuth, `rooms/r1/members/${ctx.memberId}`);
      const leaveFrame = await reader.next();
      expect(leaveFrame).toMatchObject({
        op: "event",
        subId: "room_msgs",
        event: "leave",
        record: { path: "rooms/r1/messages/m1" },
      });

      // Subsequent edits to the message must NOT be delivered while Bob is no longer a member.
      await ctx.dbStub.updateRecord(ctx.ownerAuth, "rooms/r1/messages/m1", {
        text: "post-removal secret",
      });
      await reader.expectNoFrame();

      // Re-adding Bob's membership doc immediately sends `enter` with the updated message!
      await ctx.dbStub.createRecord(
        ctx.ownerAuth,
        "rooms/r1/members",
        { joined: true },
        { id: ctx.memberId },
      );
      const enterFrame = await reader.next();
      expect(enterFrame).toMatchObject({
        op: "event",
        subId: "room_msgs",
        event: "enter",
        record: {
          path: "rooms/r1/messages/m1",
          data: { text: "post-removal secret" },
        },
      });
    } finally {
      ws.close();
    }
  });

  it("#16601: nameless simulated agents have actor_agent.name == null & named == false, and page logs strip sandbox tokens", async () => {
    const ctx = await bootstrapOrg("papercuts-16601");
    await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
      rules: `
        match /runs/{runId} {
          allow create: if request.auth.token.flamingo.actor_agent != null
            && request.auth.token.flamingo.actor_agent.named == true
            && request.auth.token.flamingo.actor_agent.name != null;
        }
      `,
    });

    // A simulated nameless runtime agent must NOT get actor_agent.name == uid or named == true.
    const nameless = await ctx.dbStub.rulesTest(ctx.ownerAuth, {
      method: "create",
      path: "runs/r1",
      auth: { uid: "agt_01ABC", principalType: "agent", roles: ["member"] },
      requestData: { score: 99 },
    });
    expect(nameless.allowed).toBe(false);

    // Passing actorAgent name sets actor_agent.name and actor_agent.named == true.
    const named = await ctx.dbStub.rulesTest(ctx.ownerAuth, {
      method: "create",
      path: "runs/r1",
      auth: { uid: "agt_01ABC", principalType: "agent", roles: ["member"], actorAgent: "BenchBot" },
      requestData: { score: 99 },
    });
    expect(named.allowed).toBe(true);

    // Page log ingestion strips full /sandbox/<token> URLs down to clean routes in both stack and message.
    const hugeToken = "a".repeat(800);
    await ctx.dbStub.recordPageLogs(ctx.memberAuth, [
      {
        level: "error",
        route: "/bench",
        message: `Boom in https://flamingo.semistrict.com/sandbox/${hugeToken}/app.js`,
        stack: `TypeError: boom\n    at render (https://flamingo.semistrict.com/sandbox/${hugeToken}/app.js:42:10)\n    at main (https://flamingo.semistrict.com/sandbox/${hugeToken}/:10:2)`,
      },
    ]);
    const logs = (await ctx.dbStub.queryLogs(ctx.ownerAuth, { limit: 10 })) as unknown as {
      entries: Array<{ message: string; details: Record<string, unknown> }>;
    };
    expect(logs.entries).toHaveLength(1);
    const entry = logs.entries[0]!;
    expect(entry.message).toBe("Boom in /app.js");
    expect(entry.details.stack).toBe("TypeError: boom\n    at render (/app.js:42:10)\n    at main (/:10:2)");
    expect(String(entry.details.stack)).not.toContain(hugeToken);
  });
});
