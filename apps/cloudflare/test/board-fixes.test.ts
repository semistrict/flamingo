import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  FlamingoError,
  type AuthContext,
  type LiveQueryServerFrame,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { rollbackDatabaseCheckpoint } from "../src/rollback.ts";
import { buildFlamingoBackend } from "../src/backend.ts";
import { resolveViewerName } from "../src/sites/viewer.ts";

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
      dbGrants: ["*"],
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
  const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, dbMeta.id));

  const authFor = (uid: string, roles: string[]): AuthContext => ({
    orgId,
    principalType: "user",
    uid,
    issuer: null,
    member: { id: `mem_${orgId}:${uid}`, roles, dbGrants: ["*"] },
    dbRoles: uid === ownerId ? ["owner", "developer"] : [],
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
  it("#16577: rollbackDatabaseCheckpoint triggers abortForRestore and finishRollback when native PITR requires restart", async () => {
    const calls: string[] = [];
    const fakeStub = {
      async rollbackToCheckpoint(_auth: AuthContext, checkpointId: string) {
        calls.push(`rollbackToCheckpoint:${checkpointId}`);
        return {
          restored: true as const,
          checkpointId,
          bookmark: "bm_native_123",
          label: "before-migration",
          needsRestart: true,
        };
      },
      async abortForRestore() {
        calls.push("abortForRestore");
        throw new Error("Durable Object aborted for checkpoint.rollback");
      },
      async finishRollback(
        _auth: AuthContext,
        input: { checkpointId: string; bookmark: string; label: string | null },
      ) {
        calls.push(`finishRollback:${input.checkpointId}:${input.bookmark}:${input.label}`);
        return { restored: true as const };
      },
    };
    const fakeEnv = {
      DATABASE_DO: {
        getByName: () => fakeStub,
      },
    } as unknown as typeof env;
    const auth: AuthContext = {
      orgId: "tnt_test",
      principalType: "user",
      uid: "usr_owner",
      issuer: null,
      member: { id: "mem_tnt_test:usr_owner", roles: ["admin"], dbGrants: ["*"] },
      dbRoles: ["owner", "developer"],
      agent: null,
      session: null,
      claims: {},
      scopes: ["*"],
    };

    const res = await rollbackDatabaseCheckpoint(fakeEnv, auth, "db_1", "chk_1");
    expect(res).toEqual({
      restored: true,
      checkpointId: "chk_1",
      bookmark: "bm_native_123",
    });
    expect(calls).toEqual([
      "rollbackToCheckpoint:chk_1",
      "abortForRestore",
      "finishRollback:chk_1:bm_native_123:before-migration",
    ]);

    // Non-abort FlamingoErrors from abortForRestore must still propagate.
    const authFailStub = {
      ...fakeStub,
      async abortForRestore() {
        throw new FlamingoError("FORBIDDEN_SCOPE", "denied");
      },
    };
    await expect(
      rollbackDatabaseCheckpoint(
        { DATABASE_DO: { getByName: () => authFailStub } } as unknown as typeof env,
        auth,
        "db_1",
        "chk_1",
      ),
    ).rejects.toThrow("denied");
  });

  it("#16266: scopes idempotency keys per principal and prevents replay disclosure after access revocation", async () => {
    const ctx = await bootstrapOrg("idempotency");
    await ctx.dbStub.rulesApply(ctx.ownerAuth, {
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

  it("#16270: revoking org admin role or database grant takes effect immediately on open LiveQuery sockets", async () => {
    const ctx = await bootstrapOrg("live-revoke");
    await ctx.dbStub.rulesApply(ctx.ownerAuth, {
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
      dbGrants: ["*"],
    });

    const upgrade = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/realtime`,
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
      dbGrants: ["*"],
    });

    await ctx.dbStub.createRecord(ctx.ownerAuth, "private", { secret: "v2" }, { id: "p2" });
    await reader.expectNoFrame(200);

    ws.send(JSON.stringify({ op: "subscribe", subId: "s2", collection: "private", includeInitial: false }));
    const subErr = await reader.next();
    expect(subErr.op).toBe("error");
    if (subErr.op === "error") {
      expect(subErr.code).toBe("RULE_DENIED");
    }

    // Now allow public reads on /open, subscribe, then revoke member's dbGrants for this DB.
    await ctx.dbStub.rulesApply(ctx.ownerAuth, {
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
      dbGrants: ["db_some_other_db"],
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
    await ctx.dbStub.rulesApply(ctx.ownerAuth, {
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
      `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/realtime`,
      { headers: { Upgrade: "websocket", Authorization: `Bearer ${shortGrant.access_token}` } },
    );
    expect(upgrade.status).toBe(101);
    const ws = upgrade.webSocket!;
    ws.accept();
    const reader = createWsReader(ws);

    ws.send(JSON.stringify({ op: "subscribe", subId: "s1", collection: "items", includeInitial: false }));
    expect((await reader.next()).op).toBe("subscribed");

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

    ws.close();
  });

  it("#16269: deleting a database reclaims its unused quota lease back to the org", async () => {
    // Org with 10_000 ops limit (each new DB leases DEFAULT_LEASE_OPS = 5_000).
    const ctx = await bootstrapOrg("quota-reclaim", { opsLimit: 10_000 });
    const readOpsLeased = () =>
      runInDurableObject(ctx.orgStub, async (_instance, state) => {
        const row = state.storage.sql
          .exec<{ ops_leased: number }>("SELECT ops_leased FROM _org_meta LIMIT 1")
          .toArray()[0];
        return row?.ops_leased ?? -1;
      });
    expect(await readOpsLeased()).toBe(5_000);

    // Create a second DB -> leases another 5_000 (total 10_000 leased).
    const secondDb = await ctx.orgStub.createDatabase({ name: "temp-db", ownerId: ctx.ownerId });
    expect(await readOpsLeased()).toBe(10_000);

    // Delete the second DB -> unused 5_000 lease must be returned to the org.
    await ctx.orgStub.deleteDatabase({ databaseId: secondDb.id, confirmDatabaseId: secondDb.id });
    expect(await readOpsLeased()).toBe(5_000);

    // A third DB can now lease the reclaimed 5_000 ops and write normally under the hard cap.
    const thirdDb = await ctx.orgStub.createDatabase({ name: "third-db", ownerId: ctx.ownerId });
    expect(await readOpsLeased()).toBe(10_000);
    const thirdStub = env.DATABASE_DO.getByName(doNames.database(ctx.orgId, thirdDb.id));
    const rec = (await thirdStub.createRecord(
      ctx.ownerAuth,
      "items",
      { ok: true },
      { id: "r1" },
    )) as unknown as RecordEnvelope;
    expect(rec.id).toBe("r1");
  });

  it("#16590: rulesTest simulates actorAgent and reports which function/condition failed", async () => {
    const ctx = await bootstrapOrg("rules-test-actor-agent");
    await ctx.dbStub.rulesApply(ctx.ownerAuth, {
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

    // #16585: resolveViewerName falls back to UserDO displayName when session/claims have no name (e.g. pages_preview).
    expect(await resolveViewerName(env, ctx.ownerAuth, null)).toBe("Ada Lovelace");

    // #16593: rolesList / rolesSet via FlamingoBackend grant custom DB roles visible in rules.
    const backend = buildFlamingoBackend(env, "https://flamingo.test");
    await backend.rolesSet(ctx.ownerAuth, {
      databaseId: ctx.databaseId,
      principalId: ctx.memberId,
      roles: ["approver"],
    });
    const listed = await backend.rolesList(ctx.ownerAuth, { databaseId: ctx.databaseId });
    expect(listed.roles).toContainEqual({ principalId: ctx.memberId, roles: ["approver"] });

    // #16594: With enforceRules: true ("View as member"), an owner/admin no longer bypasses Security Rules.
    await ctx.dbStub.rulesApply(ctx.ownerAuth, {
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
});
