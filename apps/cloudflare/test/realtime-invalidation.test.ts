import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  RESERVED_COMMENTS_COLLECTION,
  type AuthContext,
  type BindingSchedule,
  type LiveQueryServerFrame,
} from "@flamingo/protocol";
import { PRE_AUTH_HEADER } from "../src/realtime-headers.ts";
import { env } from "./env.ts";
import { holdAlarms } from "./encryption-helpers.ts";
import { applyTestRulesDo, deployTestConfigDo, deployTestSiteDo } from "./git-site-helper.ts";

async function bootstrapDatabase(label: string) {
  const orgId = createId("org");
  const ownerId = createId("user");
  const memberId = createId("user");

  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: `Org ${label}`, opsLimit: 100_000 });

  for (const [principalId, roles] of [
    [ownerId, ["admin", "member"]],
    [memberId, ["member"]],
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

  const dbMeta = await orgStub.createDatabase({ name: `db-${label}`, ownerId });
  const dbStub = env.DATABASE_DO.getByName(doNames.site(orgId, dbMeta.id));
  await holdAlarms(dbStub);

  const ownerAuth: AuthContext = {
    orgId,
    principalType: "user",
    uid: ownerId,
    issuer: null,
    member: { id: `mem_${orgId}:${ownerId}`, roles: ["admin", "member"], siteGrants: ["*"] },
    siteRoles: ["owner"],
    agent: null,
    session: null,
    claims: {},
    scopes: ["*"],
  };

  const memberAuth: AuthContext = {
    orgId,
    principalType: "user",
    uid: memberId,
    issuer: null,
    member: { id: `mem_${orgId}:${memberId}`, roles: ["member"], siteGrants: ["*"] },
    siteRoles: [],
    agent: null,
    session: null,
    claims: {},
    scopes: ["data:read", "data:write"],
  };

  return { orgId, databaseId: dbMeta.id, orgStub, dbStub, ownerId, memberId, ownerKey, memberKey, ownerAuth, memberAuth };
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
    async nextInvalidation(timeoutMs = 3000): Promise<Extract<LiveQueryServerFrame, { op: "invalidate" }>> {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for invalidate frame after ${timeoutMs}ms`);
        }
        const frame = await this.next(remaining);
        if (frame.op === "invalidate") return frame;
      }
    },
    async expectNoInvalidation(waitMs = 150): Promise<void> {
      await new Promise((r) => setTimeout(r, waitMs));
      const invalidations = queue.filter((f) => f.op === "invalidate");
      expect(invalidations).toEqual([]);
    },
  };
}

async function openRealtimeSocket(
  orgId: string,
  databaseId: string,
  token: string,
  query = "",
): Promise<{ ws: WebSocket; reader: ReturnType<typeof createWsReader> }> {
  const res = await SELF.fetch(
    `https://flamingo.test/v1/orgs/${orgId}/sites/${databaseId}/realtime${query}`,
    { headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` } },
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  return { ws, reader: createWsReader(ws) };
}

describe("DatabaseDO WebSocket live invalidation pushes", () => {
  it("pushes { op: 'invalidate', areas } to authenticated inspector sockets when Git site deploys, bindings, comments, or records change", async () => {
    const ctx = await bootstrapDatabase("invalidation-records");
    const inspector = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey, "?mode=inspector");

    try {
      // 1. Deploying a hosted site via Git pushes "site" + "meta" + "audit" + "git"
      await deployTestSiteDo(ctx.dbStub, ctx.ownerAuth, {
        "index.html": "<h1>Hello</h1>",
      });
      const pageFrame = await inspector.reader.nextInvalidation();
      expect(pageFrame.areas).toEqual(expect.arrayContaining(["site", "meta", "audit", "git"]));
      expect(pageFrame.seq).toBeGreaterThanOrEqual(0);

      // 2. Deploying a stored binding via Git pushes "bindings" + "meta"
      await deployTestConfigDo(ctx.dbStub, ctx.ownerAuth, {
        bindings: {
          PING: {
            description: "Ping binding",
            source: "export default class PING { async ping(): Promise<string> { return 'pong'; } }",
          },
        },
      });
      const bindingFrame = await inspector.reader.nextInvalidation();
      expect(bindingFrame.areas).toEqual(expect.arrayContaining(["bindings", "meta"]));

      // 3. Creating a comment thread and reply pushes "comments" + "meta"
      await ctx.dbStub.createRecord(
        { ...ctx.ownerAuth, surface: "comments" },
        RESERVED_COMMENTS_COLLECTION,
        {
          route: "/",
          status: "open",
          anchor: { type: "page" },
          body: "Looks great!",
          author: { $actor: "caller" },
          resolvedBy: null,
          resolvedAt: null,
        },
        { id: "c1" },
      );
      await ctx.dbStub.flushPendingWork();
      const commentFrame = await inspector.reader.nextInvalidation();
      expect(commentFrame.areas).toEqual(expect.arrayContaining(["comments", "meta"]));

      await ctx.dbStub.createRecord(
        { ...ctx.ownerAuth, surface: "comments" },
        `${RESERVED_COMMENTS_COLLECTION}/c1/replies`,
        {
          body: "Agreed!",
          author: { $actor: "caller" },
        },
        { id: "r1" },
      );
      await ctx.dbStub.flushPendingWork();
      const replyFrame = await inspector.reader.nextInvalidation();
      expect(replyFrame.areas).toEqual(expect.arrayContaining(["comments", "meta"]));

      // 4. Creating a user record pushes "records" + "meta"
      await ctx.dbStub.createRecord(ctx.ownerAuth, "tasks", { title: "Ship live reactivity" }, { id: "t1" });
      const recordFrame = await inspector.reader.nextInvalidation();
      expect(recordFrame.areas).toEqual(expect.arrayContaining(["records", "meta"]));
    } finally {
      inspector.ws.close();
    }
  });

  it("pushes control-plane invalidations for roles, schedules, rules, checkpoints, rename, and external audit", async () => {
    const ctx = await bootstrapDatabase("invalidation-control-plane");
    await deployTestConfigDo(ctx.dbStub, ctx.ownerAuth, {
      bindings: {
        JOBS: {
          description: "Worker binding",
          source: "export default class JOBS { async tick(): Promise<boolean> { return true; } }",
        },
      },
    });

    const inspector = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey, "?mode=inspector");

    try {
      // 1. setPrincipalRoles -> ["roles", "audit"]
      await ctx.dbStub.setPrincipalRoles(ctx.ownerAuth, ctx.memberId, ["editor"]);
      const rolesFrame = await inspector.reader.nextInvalidation();
      expect(rolesFrame.areas).toEqual(expect.arrayContaining(["roles", "audit"]));

      // 2. createSchedule -> ["schedules", "audit"]
      const schedule = (await ctx.dbStub.createSchedule(ctx.ownerAuth, {
        name: "Hourly tick",
        bindingName: "JOBS",
        method: "tick",
        args: [],
        schedule: "every 1h",
        enabled: true,
      })) as unknown as BindingSchedule;
      const scheduleCreateFrame = await inspector.reader.nextInvalidation();
      expect(scheduleCreateFrame.areas).toEqual(expect.arrayContaining(["schedules", "audit"]));

      // 3. updateSchedule -> ["schedules", "audit"]
      await ctx.dbStub.updateSchedule(ctx.ownerAuth, schedule.id, { enabled: false });
      const scheduleUpdateFrame = await inspector.reader.nextInvalidation();
      expect(scheduleUpdateFrame.areas).toEqual(expect.arrayContaining(["schedules", "audit"]));

      // 4. deleteSchedule -> ["schedules", "audit"]
      await ctx.dbStub.deleteSchedule(ctx.ownerAuth, schedule.id);
      const scheduleDeleteFrame = await inspector.reader.nextInvalidation();
      expect(scheduleDeleteFrame.areas).toEqual(expect.arrayContaining(["schedules", "audit"]));

      // 5. rulesApply -> ["rules", "audit"]
      await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
        rules: "match /tasks/{id} { allow read: if request.auth != null; }",
      });
      const rulesFrame = await inspector.reader.nextInvalidation();
      expect(rulesFrame.areas).toEqual(expect.arrayContaining(["rules", "audit"]));

      // 6. createCheckpoint -> ["checkpoints", "records", "meta", "audit"]
      await ctx.dbStub.createCheckpoint(ctx.ownerAuth, "pre-deploy");
      const checkpointFrame = await inspector.reader.nextInvalidation();
      expect(checkpointFrame.areas).toEqual(expect.arrayContaining(["checkpoints", "records", "meta", "audit"]));

      // 7. setName -> ["meta", "audit"]
      await ctx.dbStub.setName("Renamed Reactive DB");
      const renameFrame = await inspector.reader.nextInvalidation();
      expect(renameFrame.areas).toEqual(expect.arrayContaining(["meta", "audit"]));

      // 8. recordExternalAudit -> ["audit", "meta"]
      await ctx.dbStub.recordExternalAudit({
        action: "site.slug",
        resourceType: "site",
        resourceId: ctx.databaseId,
        resourceName: "Renamed Reactive DB",
        actor: { id: ctx.ownerId, type: "user", source: "console" },
        details: { slug: "reactive-db" },
      });
      const extAuditFrame = await inspector.reader.nextInvalidation();
      expect(extAuditFrame.areas).toEqual(expect.arrayContaining(["audit", "meta"]));
    } finally {
      inspector.ws.close();
    }
  });

  it("NEVER sends control-plane invalidate frames to hosted-site sockets (mode=site, default site sockets, or guest sockets)", async () => {
    const ctx = await bootstrapDatabase("invalidation-security-boundary");
    await ctx.dbStub.setPrincipalRoles(ctx.ownerAuth, ctx.memberId, ["reader"]);

    const explicitSite = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey, "?mode=site");
    const defaultSite = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey);
    const inspector = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey, "?mode=inspector");

    // Also test a guest attempting to request ?mode=inspector directly.
    const guestRes = await ctx.dbStub.fetch("https://flamingo.test/realtime?mode=inspector", {
      headers: {
        Upgrade: "websocket",
        [PRE_AUTH_HEADER]: JSON.stringify({ ...ctx.memberAuth, isGuest: true }),
      },
    });
    expect(guestRes.status).toBe(101);
    const guestWs = guestRes.webSocket!;
    guestWs.accept();
    const guestReader = createWsReader(guestWs);

    try {
      await deployTestSiteDo(ctx.dbStub, ctx.ownerAuth, {
        "index.html": "<h1>Site</h1>",
      });
      await ctx.dbStub.setPrincipalRoles(ctx.ownerAuth, ctx.memberId, ["editor"]);
      await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
        rules: "match /items/{id} { allow read: if request.auth != null; }",
      });

      // Inspector socket receives all three control-plane invalidations
      const f1 = await inspector.reader.nextInvalidation();
      expect(f1.areas).toEqual(expect.arrayContaining(["meta", "audit"]));
      const f2 = await inspector.reader.nextInvalidation();
      expect(f2.areas).toEqual(expect.arrayContaining(["roles", "audit"]));
      const f3 = await inspector.reader.nextInvalidation();
      expect(f3.areas).toEqual(expect.arrayContaining(["rules", "audit"]));

      // Hosted-site sockets and guest sockets receive ZERO control-plane invalidations
      await explicitSite.reader.expectNoInvalidation(150);
      await defaultSite.reader.expectNoInvalidation(150);
      await guestReader.expectNoInvalidation(150);
    } finally {
      explicitSite.ws.close();
      defaultSite.ws.close();
      inspector.ws.close();
      guestWs.close();
    }
  });

  it("downgrades non-owner org members requesting ?mode=inspector to site mode (no invalidate frames, LiveQuery still works)", async () => {
    const ctx = await bootstrapDatabase("invalidation-non-owner");
    await ctx.dbStub.setPrincipalRoles(ctx.ownerAuth, ctx.memberId, ["editor"]);
    await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
      rules: "match /tasks/{id} { allow read: if request.auth != null; }",
    });

    const ownerInspector = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey, "?mode=inspector");
    const nonOwnerAttempt = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberKey, "?mode=inspector");

    try {
      // Non-owner can still use normal LiveQuery subscriptions governed by Security Rules
      nonOwnerAttempt.ws.send(
        JSON.stringify({ op: "subscribe", subId: "sub_tasks", collection: "tasks", includeInitial: false }),
      );
      const subAck = await nonOwnerAttempt.reader.next();
      expect(subAck).toMatchObject({ op: "subscribed", subId: "sub_tasks" });

      // Record mutation delivers a normal LiveQuery `event` to the non-owner, and `invalidate` ONLY to the owner
      await ctx.dbStub.createRecord(ctx.ownerAuth, "tasks", { title: "Visible task" }, { id: "t1" });
      const liveEvent = await nonOwnerAttempt.reader.next();
      expect(liveEvent).toMatchObject({ op: "event", subId: "sub_tasks", event: "create" });

      const ownerRecFrame = await ownerInspector.reader.nextInvalidation();
      expect(ownerRecFrame.areas).toEqual(expect.arrayContaining(["records", "meta"]));

      // Control-plane mutations push invalidate ONLY to owner, never to non-owner
      await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
        rules: "match /tasks/{id} { allow read, write: if request.auth != null; }",
      });
      await ctx.dbStub.setPrincipalRoles(ctx.ownerAuth, ctx.memberId, ["viewer"]);
      const ownerRulesFrame = await ownerInspector.reader.nextInvalidation();
      expect(ownerRulesFrame.areas).toEqual(expect.arrayContaining(["rules", "audit"]));
      const ownerRolesFrame = await ownerInspector.reader.nextInvalidation();
      expect(ownerRolesFrame.areas).toEqual(expect.arrayContaining(["roles", "audit"]));

      await nonOwnerAttempt.reader.expectNoInvalidation(150);
    } finally {
      ownerInspector.ws.close();
      nonOwnerAttempt.ws.close();
    }
  });

  it("stops sending invalidate frames immediately when an owner's database owner role is revoked mid-connection", async () => {
    const ctx = await bootstrapDatabase("invalidation-owner-revoked");
    // Grant database `owner` role to non-admin org member
    await ctx.dbStub.setPrincipalRoles(ctx.ownerAuth, ctx.memberId, ["owner"]);

    const adminInspector = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey, "?mode=inspector");
    const coOwnerInspector = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberKey, "?mode=inspector");

    try {
      // While holding `owner`, co-owner receives control-plane invalidations
      await ctx.dbStub.createRecord(ctx.ownerAuth, "items", { name: "before-revoke" }, { id: "i1" });
      const adminBefore = await adminInspector.reader.nextInvalidation();
      expect(adminBefore.areas).toEqual(expect.arrayContaining(["records", "meta"]));
      const coOwnerBefore = await coOwnerInspector.reader.nextInvalidation();
      expect(coOwnerBefore.areas).toEqual(expect.arrayContaining(["records", "meta"]));

      // Revoke co-owner's `owner` role mid-connection
      await ctx.dbStub.setPrincipalRoles(ctx.ownerAuth, ctx.memberId, ["editor"]);
      const adminRoleChange = await adminInspector.reader.nextInvalidation();
      expect(adminRoleChange.areas).toEqual(expect.arrayContaining(["roles", "audit"]));

      // Subsequent control-plane and data mutations still reach admin, but NEVER reach the demoted user
      await applyTestRulesDo(ctx.dbStub, ctx.ownerAuth, {
        rules: "match /items/{id} { allow read: if request.auth != null; }",
      });
      const adminRules = await adminInspector.reader.nextInvalidation();
      expect(adminRules.areas).toEqual(expect.arrayContaining(["rules", "audit"]));

      await ctx.dbStub.createRecord(ctx.ownerAuth, "items", { name: "after-revoke" }, { id: "i2" });
      const adminAfter = await adminInspector.reader.nextInvalidation();
      expect(adminAfter.areas).toEqual(expect.arrayContaining(["records", "meta"]));

      await coOwnerInspector.reader.expectNoInvalidation(150);
    } finally {
      adminInspector.ws.close();
      coOwnerInspector.ws.close();
    }
  });

  it("pushes ONLY { op: 'invalidate', areas: ['site'] } to authenticated embed sockets (including pending-auth) on Git site deploys", async () => {
    const ctx = await bootstrapDatabase("invalidation-embed");
    const embed = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberKey, "?flamingo_embed=1");
    const site = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberKey, "?mode=site");

    // Also verify the pending-auth embed flow used by EmbeddedPage (no Authorization header on upgrade, then op:'auth')
    const pendingRes = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime?flamingo_embed=1`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(pendingRes.status).toBe(101);
    const pendingWs = pendingRes.webSocket!;
    pendingWs.accept();
    const pendingReader = createWsReader(pendingWs);

    try {
      // Unauthenticated pending embed socket must NOT receive invalidations before op:'auth'
      await deployTestSiteDo(ctx.dbStub, ctx.ownerAuth, {
        "index.html": "<h1>Before auth</h1>",
      });
      await pendingReader.expectNoInvalidation(150);
      expect((await embed.reader.nextInvalidation()).areas).toEqual(["site"]);

      // Authenticate the pending embed socket
      pendingWs.send(JSON.stringify({ op: "auth", token: ctx.memberKey }));
      const authAck = await pendingReader.next();
      expect(authAck).toMatchObject({ op: "auth_ok" });

      // Non-site mutations (records, roles, rules) must NOT reach embed sockets
      await ctx.dbStub.createRecord(ctx.ownerAuth, "tasks", { title: "Task 1" }, { id: "t1" });
      await ctx.dbStub.setPrincipalRoles(ctx.ownerAuth, ctx.memberId, ["editor"]);
      await embed.reader.expectNoInvalidation(150);
      await pendingReader.expectNoInvalidation(150);

      // Deploying a site via Git pushes ONLY ["site"] to both authenticated embed sockets (and never to mode=site)
      await deployTestSiteDo(ctx.dbStub, ctx.ownerAuth, {
        "index.html": "<h1>Updated embed site</h1>",
      });
      const siteFrame = await embed.reader.nextInvalidation();
      expect(siteFrame.areas).toEqual(["site"]);
      expect(siteFrame.seq).toBeGreaterThanOrEqual(0);
      const pendingFrame = await pendingReader.nextInvalidation();
      expect(pendingFrame.areas).toEqual(["site"]);
      expect(pendingFrame.seq).toBeGreaterThanOrEqual(0);
      await site.reader.expectNoInvalidation(150);
    } finally {
      embed.ws.close();
      pendingWs.close();
      site.ws.close();
    }
  });
});
