import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  type AuthContext,
  type LiveQueryServerFrame,
} from "@flamingo/protocol";
import { handleMessage } from "../src/dos/live-query/socket.ts";
import type { LiveQueryContext, LiveSocketAttachment } from "../src/dos/live-query/types.ts";
import { env } from "./env.ts";
import { holdAlarms } from "./encryption-helpers.ts";
import { applyTestRulesDo } from "./git-site-helper.ts";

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

  await applyTestRulesDo(dbStub, ownerAuth, {
    rules: "match /tasks/{id} { allow read, write: if request.auth != null; }",
  });

  return {
    orgId,
    databaseId: dbMeta.id,
    orgStub,
    dbStub,
    ownerId,
    memberId,
    ownerKey,
    memberKey,
    ownerAuth,
  };
}

function createWsReader(ws: WebSocket) {
  const queue: LiveQueryServerFrame[] = [];
  const waiters: Array<(frame: LiveQueryServerFrame) => void> = [];
  let closedEvent: { code: number; reason: string } | null = null;
  const closeWaiters: Array<(ev: { code: number; reason: string }) => void> = [];

  ws.addEventListener("message", (ev) => {
    const frame = JSON.parse(String(ev.data)) as LiveQueryServerFrame;
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else queue.push(frame);
  });

  ws.addEventListener("close", (ev) => {
    const info = { code: ev.code, reason: ev.reason };
    closedEvent = info;
    while (closeWaiters.length > 0) {
      closeWaiters.shift()!(info);
    }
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
    waitForClose(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
      if (closedEvent) return Promise.resolve(closedEvent);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = closeWaiters.indexOf(onClose);
          if (idx >= 0) closeWaiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for WebSocket close after ${timeoutMs}ms`));
        }, timeoutMs);
        const onClose = (ev: { code: number; reason: string }) => {
          clearTimeout(timer);
          resolve(ev);
        };
        closeWaiters.push(onClose);
      });
    },
    async expectNoFrames(waitMs = 150): Promise<void> {
      await new Promise((r) => setTimeout(r, waitMs));
      expect(queue).toEqual([]);
    },
  };
}

describe("Realtime WebSocket pending-auth handshake (H1)", () => {
  it("allows cross-origin WebSocket upgrade without credentials, blocks pre-auth subscribe/presence, and unlocks after op:'auth'", async () => {
    const ctx = await bootstrapDatabase("pending-auth-ok");
    await ctx.dbStub.createRecord(ctx.ownerAuth, "tasks", { title: "Initial task" }, { id: "t1" });

    // Open an authenticated socket to verify presence does not leak to pending-auth sockets
    const ownerRes = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime`,
      { headers: { Upgrade: "websocket", Authorization: `Bearer ${ctx.ownerKey}` } },
    );
    expect(ownerRes.status).toBe(101);
    const ownerWs = ownerRes.webSocket!;
    ownerWs.accept();
    const ownerReader = createWsReader(ownerWs);

    // Cross-origin upgrade with NO cookie, NO bearer, NO ?token= (even requesting mode=inspector)
    const res = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime?mode=inspector`,
      {
        headers: {
          Upgrade: "websocket",
          Origin: "https://app.example",
        },
      },
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const reader = createWsReader(ws);

    try {
      // 1. Pre-auth subscribe MUST be rejected with UNAUTHENTICATED and leak zero records
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "pre_sub",
          collection: "tasks",
          includeInitial: true,
        }),
      );
      const preSubErr = await reader.next();
      expect(preSubErr).toMatchObject({
        op: "error",
        subId: "pre_sub",
        code: "UNAUTHENTICATED",
      });

      // 2. Pre-auth presence MUST be rejected with UNAUTHENTICATED and not leak into owner presence
      ws.send(JSON.stringify({ op: "presence", page: "/", name: "Unauthed" }));
      const prePresErr = await reader.next();
      expect(prePresErr).toMatchObject({
        op: "error",
        code: "UNAUTHENTICATED",
      });

      // Authenticated owner broadcasting presence must NOT leak to pending-auth socket
      ownerWs.send(JSON.stringify({ op: "presence", page: "/", name: "Owner" }));
      const ownerPresence = await ownerReader.next();
      expect(ownerPresence).toMatchObject({ op: "presence" });
      if (ownerPresence.op === "presence") {
        expect(ownerPresence.viewers).toHaveLength(1);
        expect(ownerPresence.viewers[0]!.uid).toBe(ctx.ownerId);
      }
      await reader.expectNoFrames(120);

      // Writes while pending-auth must NOT push invalidations or events to pending-auth socket
      await ctx.dbStub.createRecord(ctx.ownerAuth, "tasks", { title: "While pending" }, { id: "t2" });
      await reader.expectNoFrames(120);

      // 3. Authenticate with op: "auth" -> auth_ok
      ws.send(JSON.stringify({ op: "auth", token: ctx.memberKey }));
      const authOk = await reader.next();
      expect(authOk).toMatchObject({
        op: "auth_ok",
        principalId: ctx.memberId,
      });

      // 4. Subscribe with includeInitial: true -> subscribed -> snapshot -> live event on write
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "tasks_live",
          collection: "tasks",
          includeInitial: true,
        }),
      );
      const subscribed = await reader.next();
      expect(subscribed).toMatchObject({ op: "subscribed", subId: "tasks_live" });
      const snapshot = await reader.next();
      expect(snapshot).toMatchObject({ op: "snapshot", subId: "tasks_live" });
      if (snapshot.op === "snapshot") {
        expect(snapshot.records.map((r) => r.id).sort()).toEqual(["t1", "t2"]);
      }

      // Subsequent write delivers live event (and NEVER an inspector invalidate frame!)
      await ctx.dbStub.createRecord(ctx.ownerAuth, "tasks", { title: "Live push" }, { id: "t3" });
      const liveEv = await reader.next();
      expect(liveEv).toMatchObject({
        op: "event",
        subId: "tasks_live",
        event: "create",
        record: { id: "t3", data: { title: "Live push" } },
      });
      await reader.expectNoFrames(120);
    } finally {
      ws.close();
      ownerWs.close();
    }
  });

  it("supports pipelined op:'auth' followed immediately by op:'subscribe' without racing", async () => {
    const ctx = await bootstrapDatabase("pending-auth-pipelined");
    await ctx.dbStub.createRecord(ctx.ownerAuth, "tasks", { title: "Pipelined task" }, { id: "p1" });

    const res = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime`,
      { headers: { Upgrade: "websocket", Origin: "https://app.example" } },
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const reader = createWsReader(ws);

    try {
      // Send auth and subscribe back-to-back exactly like @flamingo/client SharedRealtimeSocket
      ws.send(JSON.stringify({ op: "auth", token: ctx.memberKey }));
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "pipe_1",
          collection: "tasks",
          includeInitial: true,
        }),
      );

      const f1 = await reader.next();
      const f2 = await reader.next();
      const f3 = await reader.next();
      expect(f1).toMatchObject({ op: "auth_ok", principalId: ctx.memberId });
      expect(f2).toMatchObject({ op: "subscribed", subId: "pipe_1" });
      expect(f3).toMatchObject({ op: "snapshot", subId: "pipe_1" });
      if (f3.op === "snapshot") {
        expect(f3.records.map((r) => r.id)).toEqual(["p1"]);
      }
    } finally {
      ws.close();
    }
  });

  it("rejects invalid token in op:'auth' with UNAUTHENTICATED and closes socket with 1008", async () => {
    const ctx = await bootstrapDatabase("pending-auth-invalid");

    const res = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime`,
      { headers: { Upgrade: "websocket", Origin: "https://app.example" } },
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const reader = createWsReader(ws);

    try {
      ws.send(JSON.stringify({ op: "auth", token: "flg_invalid_token_value" }));
      const errFrame = await reader.next();
      expect(errFrame).toMatchObject({
        op: "error",
        code: "UNAUTHENTICATED",
      });
      const closed = await reader.waitForClose();
      expect(closed.code).toBe(1008);
    } finally {
      ws.close();
    }
  });

  it("never grants inspector mode to a pending-auth socket even when authenticating as database owner", async () => {
    const ctx = await bootstrapDatabase("pending-auth-no-inspector");

    const res = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime?mode=inspector`,
      { headers: { Upgrade: "websocket", Origin: "https://app.example" } },
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const reader = createWsReader(ws);

    try {
      ws.send(JSON.stringify({ op: "auth", token: ctx.ownerKey }));
      const authOk = await reader.next();
      expect(authOk).toMatchObject({ op: "auth_ok", principalId: ctx.ownerId });

      // Creating a record must NOT send an inspector invalidation frame to this socket
      await ctx.dbStub.createRecord(ctx.ownerAuth, "tasks", { title: "No invalidate" }, { id: "n1" });
      await reader.expectNoFrames(150);
    } finally {
      ws.close();
    }
  });

  it("closes a pending-auth socket with 1008 when its authDeadlineMs expires (hibernation-safe)", async () => {
    const sent: LiveQueryServerFrame[] = [];
    let closedWith: { code: number; reason: string } | null = null;
    const attachment: LiveSocketAttachment = {
      socketId: "sock_expired",
      orgId: "org_1",
      connectedAt: Date.now() - 20_000,
      mode: "site",
      pendingAuth: true,
      authDeadlineMs: Date.now() - 1_000,
    };
    const fakeWs = {
      readyState: 1,
      deserializeAttachment: () => attachment,
      serializeAttachment: () => {},
      send: (payload: string) => sent.push(JSON.parse(payload) as LiveQueryServerFrame),
      close: (code: number, reason: string) => {
        closedWith = { code, reason };
      },
    } as unknown as WebSocket;

    const fakeCtx = {} as LiveQueryContext;
    await handleMessage(
      fakeCtx,
      fakeWs,
      JSON.stringify({ op: "auth", token: "flg_any_token" }),
      async () => false,
    );

    expect(sent).toEqual([
      expect.objectContaining({
        op: "error",
        code: "UNAUTHENTICATED",
      }),
    ]);
    expect(closedWith).toEqual({ code: 1008, reason: "Authentication timeout" });
  });

  it("refuses unauthenticated upgrades for non-existent or malformed databases and caps concurrent pending sockets (H1)", async () => {
    const ctx = await bootstrapDatabase("pending-auth-hardening");

    // Malformed IDs rejected with 401 before touching any DO
    const badIdRes = await SELF.fetch(
      "https://flamingo.test/v1/orgs/not-an-org/sites/not-a-db/realtime",
      { headers: { Upgrade: "websocket", Origin: "https://app.example" } },
    );
    expect(badIdRes.status).toBe(401);

    // Non-existent database in a real org rejected with 401 before instantiating DatabaseDO
    const missingDbRes = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/sites/db_does_not_exist_12345/realtime`,
      { headers: { Upgrade: "websocket", Origin: "https://app.example" } },
    );
    expect(missingDbRes.status).toBe(401);

    // Cap concurrent pending-auth sockets per DatabaseDO at 32
    const sockets: WebSocket[] = [];
    try {
      for (let i = 0; i < 32; i++) {
        const res = await SELF.fetch(
          `https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime`,
          { headers: { Upgrade: "websocket", Origin: "https://app.example" } },
        );
        expect(res.status).toBe(101);
        const ws = res.webSocket!;
        ws.accept();
        sockets.push(ws);
      }
      const overflowRes = await SELF.fetch(
        `https://flamingo.test/v1/orgs/${ctx.orgId}/sites/${ctx.databaseId}/realtime`,
        { headers: { Upgrade: "websocket", Origin: "https://app.example" } },
      );
      expect(overflowRes.status).toBe(429);
    } finally {
      for (const ws of sockets) ws.close(1000, "cleanup");
    }
  });
});
