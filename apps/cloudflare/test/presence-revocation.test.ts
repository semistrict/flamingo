import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  type AuthContext,
  type LiveQueryServerFrame,
  type PresenceViewer,
} from "@flamingo/protocol";
import { env } from "./env.ts";
import { holdAlarms } from "./encryption-helpers.ts";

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

  const dbMeta = await orgStub.createDatabase({ name: `db-${label}`, ownerId });
  const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, dbMeta.id));
  await holdAlarms(dbStub);

  const ownerAuth: AuthContext = {
    orgId,
    principalType: "user",
    uid: ownerId,
    issuer: null,
    member: { id: `mem_${orgId}:${ownerId}`, roles: ["admin", "member"], dbGrants: ["*"] },
    dbRoles: ["owner"],
    agent: null,
    session: null,
    claims: {},
    scopes: ["*"],
  };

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
  const allFrames: LiveQueryServerFrame[] = [];
  const waiters: Array<(frame: LiveQueryServerFrame) => void> = [];
  let closedEvent: { code: number; reason: string } | null = null;
  const closeWaiters: Array<(ev: { code: number; reason: string }) => void> = [];

  ws.addEventListener("message", (ev) => {
    const frame = JSON.parse(String(ev.data)) as LiveQueryServerFrame;
    allFrames.push(frame);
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

  const next = (timeoutMs = 3000): Promise<LiveQueryServerFrame> => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onFrame);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WebSocket frame after ${timeoutMs}ms (seen=${JSON.stringify(allFrames)}, closed=${JSON.stringify(closedEvent)})`));
      }, timeoutMs);
      const onFrame = (frame: LiveQueryServerFrame) => {
        clearTimeout(timer);
        resolve(frame);
      };
      waiters.push(onFrame);
    });
  };

  return {
    allFrames,
    next,
    async nextPresence(
      predicate: (frame: Extract<LiveQueryServerFrame, { op: "presence" }>) => boolean = () => true,
      timeoutMs = 3000,
    ): Promise<Extract<LiveQueryServerFrame, { op: "presence" }>> {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for matching presence frame (seen=${JSON.stringify(allFrames)})`);
        }
        const frame = await next(remaining);
        if (frame.op === "presence" && predicate(frame)) {
          return frame;
        }
      }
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
    drainQueued(): LiveQueryServerFrame[] {
      return queue.splice(0, queue.length);
    },
    async expectNoFrame(waitMs = 150): Promise<void> {
      await new Promise((r) => setTimeout(r, waitMs));
      expect(queue).toEqual([]);
    },
  };
}

async function openRealtimeSocket(orgId: string, databaseId: string, token: string) {
  const res = await SELF.fetch(
    `https://flamingo.test/v1/orgs/${orgId}/dbs/${databaseId}/realtime`,
    { headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` } },
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  return { ws, reader: createWsReader(ws) };
}

describe("LiveQuery presence revocation and token expiry (Wave 41C)", () => {
  it("evicts a presence-only viewer with revoked dbGrants and stops leaking presence updates", async () => {
    const ctx = await bootstrapDatabase("presence-revoke-grant");
    const owner = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey);
    const member = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberKey);

    try {
      // Both send presence with NO subscriptions on Member's socket.
      owner.ws.send(JSON.stringify({ op: "presence", page: "/home", name: "Owner" }));
      const pOwner1 = await owner.reader.nextPresence((f) => f.viewers.length === 1);
      expect(pOwner1.viewers.map((v) => v.uid)).toEqual([ctx.ownerId]);

      member.ws.send(JSON.stringify({ op: "presence", page: "/home", name: "Member" }));
      const [pOwner2, pMember2] = await Promise.all([
        owner.reader.nextPresence((f) => f.viewers.length === 2),
        member.reader.nextPresence((f) => f.viewers.length === 2),
      ]);
      expect(pOwner2.viewers.map((v) => v.uid)).toContain(ctx.memberId);
      expect(pMember2.viewers.map((v) => v.uid)).toContain(ctx.ownerId);

      // Revoke Member's database grant via MemberDO.
      const memberDo = env.MEMBER_DO.getByName(doNames.member(ctx.orgId, ctx.memberId));
      await memberDo.upsertMember({
        orgId: ctx.orgId,
        principalId: ctx.memberId,
        principalType: "user",
        roles: ["member"],
        dbGrants: ["db_other"],
      });

      const memberFrameCountBefore = member.reader.allFrames.length;

      // Owner navigates to a sensitive page and sends presence.
      owner.ws.send(JSON.stringify({ op: "presence", page: "/private", name: "Owner" }));

      // Member MUST receive FORBIDDEN_SCOPE and close with 1008, and MUST NOT receive "/private".
      const memberErr = await member.reader.next();
      expect(memberErr).toMatchObject({ op: "error", code: "FORBIDDEN_SCOPE" });
      const closeEv = await member.reader.waitForClose();
      expect(closeEv.code).toBe(1008);

      // Owner's updated presence list MUST no longer include Member.
      const pOwnerAfter = await owner.reader.nextPresence(
        (f) => f.viewers.length === 1 && f.viewers[0]!.page === "/private",
      );
      expect(pOwnerAfter.viewers.map((v) => v.uid)).toEqual([ctx.ownerId]);

      // Verify zero presence frames leaked "/private" to Member.
      const memberFramesAfter = member.reader.allFrames.slice(memberFrameCountBefore);
      const leakedPresence = memberFramesAfter.filter(
        (f) => f.op === "presence" && f.viewers.some((v) => v.page === "/private"),
      );
      expect(leakedPresence).toEqual([]);
    } finally {
      owner.ws.close();
      member.ws.close();
    }
  });

  it("evicts a presence-only viewer whose org membership is removed", async () => {
    const ctx = await bootstrapDatabase("presence-revoke-org");
    const owner = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey);
    const member = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberKey);

    try {
      owner.ws.send(JSON.stringify({ op: "presence", page: "/board", name: "Owner" }));
      await owner.reader.nextPresence((f) => f.viewers.length === 1);

      member.ws.send(JSON.stringify({ op: "presence", page: "/board", name: "Member" }));
      await Promise.all([
        owner.reader.nextPresence((f) => f.viewers.length === 2),
        member.reader.nextPresence((f) => f.viewers.length === 2),
      ]);

      // Remove Member's org membership row in MemberDO.
      const memberDo = env.MEMBER_DO.getByName(doNames.member(ctx.orgId, ctx.memberId));
      await runInDurableObject(memberDo, (_instance, state) => {
        state.storage.sql.exec("DELETE FROM _member_meta");
      });

      const memberFrameCountBefore = member.reader.allFrames.length;

      // Owner updates presence to a new page.
      owner.ws.send(JSON.stringify({ op: "presence", page: "/confidential", name: "Owner" }));

      // Member MUST receive FORBIDDEN_SCOPE and close with 1008, with no leaked presence frame.
      const memberErr = await member.reader.next();
      expect(memberErr).toMatchObject({ op: "error", code: "FORBIDDEN_SCOPE" });
      const closeEv = await member.reader.waitForClose();
      expect(closeEv.code).toBe(1008);

      // Owner's viewers list MUST exclude the removed member.
      const pOwnerAfter = await owner.reader.nextPresence(
        (f) => f.viewers.length === 1 && f.viewers[0]!.page === "/confidential",
      );
      expect(pOwnerAfter.viewers.map((v) => v.uid)).toEqual([ctx.ownerId]);

      const memberFramesAfter = member.reader.allFrames.slice(memberFrameCountBefore);
      expect(memberFramesAfter.some((f) => f.op === "presence")).toBe(false);
    } finally {
      owner.ws.close();
      member.ws.close();
    }
  });

  it("evicts a revoked viewer who sends a presence update themselves and notifies remaining viewers", async () => {
    const ctx = await bootstrapDatabase("presence-self-revoke");
    const owner = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey);
    const member = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberKey);

    try {
      owner.ws.send(JSON.stringify({ op: "presence", page: "/home", name: "Owner" }));
      await owner.reader.nextPresence((f) => f.viewers.length === 1);

      member.ws.send(JSON.stringify({ op: "presence", page: "/home", name: "Member" }));
      await Promise.all([
        owner.reader.nextPresence((f) => f.viewers.length === 2),
        member.reader.nextPresence((f) => f.viewers.length === 2),
      ]);

      // Revoke Member's grant, then Member tries to update presence.
      const memberDo = env.MEMBER_DO.getByName(doNames.member(ctx.orgId, ctx.memberId));
      await memberDo.upsertMember({
        orgId: ctx.orgId,
        principalId: ctx.memberId,
        principalType: "user",
        roles: ["member"],
        dbGrants: ["db_other"],
      });

      member.ws.send(JSON.stringify({ op: "presence", page: "/after-revoke", name: "Member" }));

      const memberErr = await member.reader.next();
      expect(memberErr).toMatchObject({ op: "error", code: "FORBIDDEN_SCOPE" });
      const closeEv = await member.reader.waitForClose();
      expect(closeEv.code).toBe(1008);

      // Owner immediately sees Member leave.
      const pOwnerAfter = await owner.reader.nextPresence((f) => f.viewers.length === 1);
      expect(pOwnerAfter.viewers.map((v) => v.uid)).toEqual([ctx.ownerId]);
    } finally {
      owner.ws.close();
      member.ws.close();
    }
  });

  it("excludes expired tokens from listPresenceSync() and evicts them with TOKEN_EXPIRED + close 1008 on broadcast", async () => {
    const ctx = await bootstrapDatabase("presence-expired-token");

    const owner = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey);

    try {
      // Warm up DatabaseDO and establish Owner's presence before starting the short token TTL.
      owner.ws.send(JSON.stringify({ op: "presence", page: "/start", name: "Owner" }));
      await owner.reader.nextPresence((f) => f.viewers.length === 1);

      // Issue a short-lived OAuth 2.1 token for a runtime agent and expire it shortly after joining presence.
      const agent = await ctx.orgStub.registerAgent({
        name: "short-lived-presence-agent",
        kind: "runtime",
        scopes: ["data:read", "data:write"],
      });
      const shortGrant = await ctx.orgStub.exchangeAgentClientCredentials({
        clientId: agent.clientId,
        clientSecret: agent.clientSecret,
        scope: "data:read",
      });
      const expiresAt = await runInDurableObject(ctx.orgStub, async (_instance, state) => {
        const exp = Date.now() + 6000;
        state.storage.sql.exec("UPDATE _oauth_tokens SET expires_at = ?", exp);
        return exp;
      });

      const expiring = await openRealtimeSocket(ctx.orgId, ctx.databaseId, shortGrant.access_token);
      try {
        expiring.ws.send(JSON.stringify({ op: "presence", page: "/start", name: "Agent" }));
        await Promise.all([
          owner.reader.nextPresence((f) => f.viewers.length === 2),
          expiring.reader.nextPresence((f) => f.viewers.length === 2),
        ]);

        // Before expiry: listPresenceSync() (via inspectOverview) includes both viewers.
        const overviewBefore = (await ctx.dbStub.inspectOverview(
          ctx.ownerAuth,
        )) as unknown as { activePresence: PresenceViewer[] };
        expect(overviewBefore.activePresence.map((v) => v.uid).sort()).toEqual(
          [ctx.ownerId, agent.agentId].sort(),
        );

        // Wait for token expiry.
        const waitMs = Math.max(0, expiresAt - Date.now()) + 150;
        await new Promise((r) => setTimeout(r, waitMs));

        // After expiry: listPresenceSync() MUST already exclude the expired socket.
        const overviewExpired = (await ctx.dbStub.inspectOverview(
          ctx.ownerAuth,
        )) as unknown as { activePresence: PresenceViewer[] };
        expect(overviewExpired.activePresence.map((v) => v.uid)).toEqual([ctx.ownerId]);

        const expiringFrameCountBefore = expiring.reader.allFrames.length;

        // Owner broadcasts a new presence page -> expired viewer receives TOKEN_EXPIRED + close 1008, no presence leak.
        owner.ws.send(JSON.stringify({ op: "presence", page: "/post-expiry", name: "Owner" }));

        const expiredErr = await expiring.reader.next();
        expect(expiredErr).toMatchObject({ op: "error", code: "TOKEN_EXPIRED" });
        const closeEv = await expiring.reader.waitForClose();
        expect(closeEv.code).toBe(1008);

        const pOwnerAfter = await owner.reader.nextPresence(
          (f) => f.viewers.length === 1 && f.viewers[0]!.page === "/post-expiry",
        );
        expect(pOwnerAfter.viewers.map((v) => v.uid)).toEqual([ctx.ownerId]);

        const expiringFramesAfter = expiring.reader.allFrames.slice(expiringFrameCountBefore);
        expect(expiringFramesAfter.some((f) => f.op === "presence")).toBe(false);
      } finally {
        expiring.ws.close();
      }
    } finally {
      owner.ws.close();
    }
  });

  it("positive control: authorized Owner and active Member continue exchanging presence updates normally", async () => {
    const ctx = await bootstrapDatabase("presence-positive");
    const owner = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey);
    const member = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberKey);

    try {
      owner.ws.send(JSON.stringify({ op: "presence", page: "/home", name: "Owner" }));
      await owner.reader.nextPresence((f) => f.viewers.length === 1);

      member.ws.send(JSON.stringify({ op: "presence", page: "/docs", name: "Member" }));
      const [pOwner1, pMember1] = await Promise.all([
        owner.reader.nextPresence((f) => f.viewers.length === 2),
        member.reader.nextPresence((f) => f.viewers.length === 2),
      ]);
      expect(pOwner1.viewers.find((v) => v.uid === ctx.memberId)?.page).toBe("/docs");
      expect(pMember1.viewers.find((v) => v.uid === ctx.ownerId)?.page).toBe("/home");

      // Owner moves to a new page -> both sockets receive the updated presence list.
      owner.ws.send(JSON.stringify({ op: "presence", page: "/settings", name: "Owner" }));
      const [pOwner2, pMember2] = await Promise.all([
        owner.reader.nextPresence(
          (f) => f.viewers.length === 2 && f.viewers.find((v) => v.uid === ctx.ownerId)?.page === "/settings",
        ),
        member.reader.nextPresence(
          (f) => f.viewers.length === 2 && f.viewers.find((v) => v.uid === ctx.ownerId)?.page === "/settings",
        ),
      ]);
      expect(pOwner2.viewers.map((v) => v.uid).sort()).toEqual([ctx.ownerId, ctx.memberId].sort());
      expect(pMember2.viewers.map((v) => v.uid).sort()).toEqual([ctx.ownerId, ctx.memberId].sort());
    } finally {
      owner.ws.close();
      member.ws.close();
    }
  });
});
