import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  type AuthContext,
  type LiveQueryServerFrame,
} from "@flamingo/protocol";
import type { DatabaseInspectorOverview } from "../src/dos/database-do.ts";
import { env } from "./env.ts";
import { holdAlarms } from "./encryption-helpers.ts";
import { deployTestSiteDo } from "./git-site-helper.ts";

async function bootstrapSite(label: string) {
  const orgId = createId("org");
  const aliceId = createId("user");
  const bobId = createId("user");

  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: `Org ${label}`, opsLimit: 100_000 });

  for (const [principalId, roles] of [
    [aliceId, ["admin", "member"]],
    [bobId, ["member"]],
  ] as const) {
    await env.MEMBER_DO.getByName(doNames.member(orgId, principalId)).upsertMember({
      orgId,
      principalId,
      principalType: "user",
      roles: [...roles],
      siteGrants: ["*"],
    });
  }

  const aliceKey = (
    await orgStub.issueApiKey({ principalId: aliceId, principalType: "user", scopes: ["*"] })
  ).apiKey;
  const bobKey = (
    await orgStub.issueApiKey({
      principalId: bobId,
      principalType: "user",
      scopes: ["data:read", "data:write"],
    })
  ).apiKey;

  const siteMeta = await orgStub.createDatabase({ name: `site-${label}`, ownerId: aliceId });
  const dbStub = env.DATABASE_DO.getByName(doNames.site(orgId, siteMeta.id));
  await holdAlarms(dbStub);

  const ownerAuth: AuthContext = {
    orgId,
    principalType: "user",
    uid: aliceId,
    issuer: null,
    member: { id: `mem_${orgId}:${aliceId}`, roles: ["admin", "member"], siteGrants: ["*"] },
    siteRoles: ["owner"],
    agent: null,
    session: null,
    claims: { name: "Alice" },
    scopes: ["*"],
  };

  return { orgId, siteId: siteMeta.id, orgStub, dbStub, aliceId, bobId, aliceKey, bobKey, ownerAuth };
}

function createWsReader(ws: WebSocket) {
  const queue: LiveQueryServerFrame[] = [];
  const waiters: Array<(frame: LiveQueryServerFrame) => void> = [];
  let closed: { code: number; reason: string } | null = null;
  const closeWaiters: Array<(ev: { code: number; reason: string }) => void> = [];

  ws.addEventListener("message", (ev) => {
    const frame = JSON.parse(String(ev.data)) as LiveQueryServerFrame;
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else queue.push(frame);
  });
  ws.addEventListener("close", (ev) => {
    closed = { code: ev.code, reason: ev.reason };
    while (closeWaiters.length > 0) closeWaiters.shift()!(closed);
  });

  const next = (timeoutMs = 3000): Promise<LiveQueryServerFrame> => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onFrame);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS frame (closed=${JSON.stringify(closed)})`));
      }, timeoutMs);
      const onFrame = (frame: LiveQueryServerFrame) => {
        clearTimeout(timer);
        resolve(frame);
      };
      waiters.push(onFrame);
    });
  };

  const nextOf = async <Op extends LiveQueryServerFrame["op"]>(
    op: Op,
    predicate: (frame: Extract<LiveQueryServerFrame, { op: Op }>) => boolean = () => true,
  ): Promise<Extract<LiveQueryServerFrame, { op: Op }>> => {
    const deadline = Date.now() + 3000;
    const seen: LiveQueryServerFrame[] = [];
    while (Date.now() < deadline) {
      let frame: LiveQueryServerFrame;
      try {
        frame = await next(Math.max(100, deadline - Date.now()));
      } catch {
        break;
      }
      seen.push(frame);
      if (frame.op === op && predicate(frame as Extract<LiveQueryServerFrame, { op: Op }>)) {
        return frame as Extract<LiveQueryServerFrame, { op: Op }>;
      }
    }
    throw new Error(`Timed out waiting for op=${op} (closed=${JSON.stringify(closed)}, seen=${JSON.stringify(seen)})`);
  };

  const waitClosed = (timeoutMs = 3000): Promise<{ code: number; reason: string }> => {
    if (closed) return Promise.resolve(closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for socket close")), timeoutMs);
      closeWaiters.push((ev) => {
        clearTimeout(timer);
        resolve(ev);
      });
    });
  };

  return { next, nextOf, waitClosed };
}

async function openRealtimeSocket(
  orgId: string,
  siteId: string,
  token?: string,
  extraHeaders?: Record<string, string>,
): Promise<WebSocket> {
  const headers: Record<string, string> = { Upgrade: "websocket", ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await SELF.fetch(`https://flamingo.test/v1/orgs/${orgId}/sites/${siteId}/realtime`, { headers });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  return ws;
}

describe("DatabaseDO ephemeral presence rooms", () => {
  it("fans out peer join, cursor state updates, ephemeral broadcasts, and disconnect cleanup with zero SQLite writes", async () => {
    const { orgId, siteId, dbStub, aliceId, bobId, aliceKey, bobKey, ownerAuth } =
      await bootstrapSite("rooms-basic");

    const wsA = await openRealtimeSocket(orgId, siteId, aliceKey);
    const readerA = createWsReader(wsA);
    const wsB = await openRealtimeSocket(orgId, siteId, bobKey);
    const readerB = createWsReader(wsB);

    const overviewBefore = (await dbStub.inspectOverview(ownerAuth)) as unknown as DatabaseInspectorOverview;

    wsA.send(
      JSON.stringify({
        op: "presence_join",
        room: "canvas:main",
        name: "Alice",
        state: { cursor: { x: 10, y: 20 } },
      }),
    );
    const snapA = await readerA.nextOf("presence_snapshot");
    expect(snapA.room).toBe("canvas:main");
    expect(snapA.peers).toHaveLength(1);
    expect(snapA.peers[0]?.uid).toBe(aliceId);
    expect(snapA.peers[0]?.name).toBe("Alice");
    expect(snapA.peers[0]?.state).toEqual({ cursor: { x: 10, y: 20 } });

    wsB.send(
      JSON.stringify({
        op: "presence_join",
        room: "canvas:main",
        name: "Bob",
        state: { cursor: null },
      }),
    );
    const [snapB, joinedOnA] = await Promise.all([
      readerB.nextOf("presence_snapshot"),
      readerA.nextOf("presence_peer_joined"),
    ]);
    expect(snapB.peers).toHaveLength(2);
    expect(joinedOnA.peer.uid).toBe(bobId);
    expect(joinedOnA.peer.name).toBe("Bob");

    // High-frequency pointer update from A reaches B cleanly
    wsA.send(
      JSON.stringify({
        op: "presence_state",
        room: "canvas:main",
        state: { cursor: { x: 240, y: 380, rx: 0.25, ry: 0.4, pressed: true } },
        merge: true,
      }),
    );
    const updatedOnB = await readerB.nextOf("presence_peer_updated");
    expect(updatedOnB.peerId).toBe(snapA.selfPeerId);
    expect(updatedOnB.merge).toBe(true);
    expect(updatedOnB.state).toEqual({ cursor: { x: 240, y: 380, rx: 0.25, ry: 0.4, pressed: true } });

    // Ephemeral reaction broadcast from A reaches B with verified identity
    wsA.send(
      JSON.stringify({
        op: "presence_broadcast",
        room: "canvas:main",
        event: "reaction",
        payload: { emoji: "🔥", x: 240, y: 380 },
      }),
    );
    const eventOnB = await readerB.nextOf("presence_event");
    expect(eventOnB.event).toBe("reaction");
    expect(eventOnB.uid).toBe(aliceId);
    expect(eventOnB.name).toBe("Alice");
    expect(eventOnB.payload).toEqual({ emoji: "🔥", x: 240, y: 380 });

    // Disconnect of A notifies B via presence_peer_left
    wsA.close(1000, "bye");
    const leftOnB = await readerB.nextOf("presence_peer_left");
    expect(leftOnB.peerId).toBe(snapA.selfPeerId);

    // Zero SQLite document / sequence writes occurred during ephemeral presence traffic
    const overviewAfter = (await dbStub.inspectOverview(ownerAuth)) as unknown as DatabaseInspectorOverview;
    expect(overviewAfter.database.seq).toBe(overviewBefore.database.seq);
    expect(overviewAfter.collections).toEqual(overviewBefore.collections);

    wsB.close(1000, "done");
  });

  it("enforces payload size limits, room caps, and member revocation on presence_join", async () => {
    const { orgId, siteId, bobId, bobKey } = await bootstrapSite("rooms-guards");

    const ws = await openRealtimeSocket(orgId, siteId, bobKey);
    const reader = createWsReader(ws);

    // Oversized state rejected
    ws.send(
      JSON.stringify({
        op: "presence_join",
        room: "too-big",
        state: { blob: "x".repeat(5000) },
      }),
    );
    const sizeErr = await reader.nextOf("error");
    expect(sizeErr.code).toBe("INVALID_QUERY");
    expect(sizeErr.room).toBe("too-big");

    // Room cap (8 rooms per socket) enforced
    for (let i = 0; i < 8; i++) {
      ws.send(JSON.stringify({ op: "presence_join", room: `r_${i}` }));
      await reader.nextOf("presence_snapshot", (f) => f.room === `r_${i}`);
    }
    ws.send(JSON.stringify({ op: "presence_join", room: "r_overflow" }));
    const capErr = await reader.nextOf("error");
    expect(capErr.code).toBe("INVALID_QUERY");
    expect(capErr.room).toBe("r_overflow");

    // Revoking Bob's site grant blocks new presence_join and closes socket
    await env.MEMBER_DO.getByName(doNames.member(orgId, bobId)).upsertMember({
      orgId,
      principalId: bobId,
      principalType: "user",
      roles: ["member"],
      siteGrants: [],
    });
    ws.send(JSON.stringify({ op: "presence_join", room: "after-revoke" }));
    const revokeErr = await reader.nextOf("error");
    expect(revokeErr.code).toBe("FORBIDDEN_SCOPE");
    const closed = await reader.waitClosed();
    expect(closed.code).toBe(1008);
  });

  it("respects site presence: false opt-out in resolveSitePage", async () => {
    const { dbStub, ownerAuth } = await bootstrapSite("rooms-page-flag");

    await deployTestSiteDo(
      dbStub,
      ownerAuth,
      { "/index.html": "<!doctype html><html><body>Collab</body></html>" },
    );
    const collab = await dbStub.resolveSitePage(ownerAuth, "/");
    expect(collab?.presence).toBeUndefined();

    await deployTestSiteDo(
      dbStub,
      ownerAuth,
      { "/index.html": "<!doctype html><html><body>Quiet</body></html>" },
      { manifest: { presence: false } },
    );
    const quiet = await dbStub.resolveSitePage(ownerAuth, "/");
    expect(quiet?.presence).toBe(false);
  });

  it("stamps server-verified agent and controller attribution for coding agents and runtime agents", async () => {
    const { orgId, siteId, orgStub, dbStub, aliceId, aliceKey, ownerAuth } =
      await bootstrapSite("rooms-agents");

    // Populate Alice's UserDO profile so server resolves her verified controller display name.
    await env.USER_DO.getByName(doNames.user(aliceId)).upsertUser({
      userId: aliceId,
      email: "alice@example.com",
      displayName: "Alice Rivera",
    });

    // Register a runtime agent + an AgentSession with Alice as human participant.
    const runtimeAgent = await orgStub.registerAgent({
      name: "Triage Bot",
      kind: "runtime",
      scopes: ["*"],
    });
    await env.MEMBER_DO.getByName(doNames.member(orgId, runtimeAgent.agentId)).upsertMember({
      orgId,
      principalId: runtimeAgent.agentId,
      principalType: "agent",
      roles: ["member"],
      siteGrants: ["*"],
    });
    const runtimeOAuth = await orgStub.exchangeAgentClientCredentials({
      clientId: runtimeAgent.clientId,
      clientSecret: runtimeAgent.clientSecret,
      scope: "*",
    });
    const session = (await dbStub.createSession(ownerAuth, {
      agentId: runtimeAgent.agentId,
      participants: [aliceId],
      metadata: {},
    })) as unknown as { id: string };

    // 1. Alice (human) + Alice's coding agent ("Claude") authenticate separately.
    const wsHuman = await openRealtimeSocket(orgId, siteId, aliceKey);
    const readerHuman = createWsReader(wsHuman);

    const wsCodingAgent = await openRealtimeSocket(orgId, siteId);
    const readerCodingAgent = createWsReader(wsCodingAgent);
    wsCodingAgent.send(JSON.stringify({ op: "auth", token: aliceKey, agentName: "Claude" }));
    await readerCodingAgent.nextOf("auth_ok");

    // In page presence (`op: "presence"`), human Alice and coding agent Claude are kept distinct (never collapsed).
    wsHuman.send(JSON.stringify({ op: "presence", page: "/", name: "Alice Rivera" }));
    const humanPres1 = await readerHuman.nextOf("presence");
    expect(humanPres1.viewers).toHaveLength(1);
    expect(humanPres1.viewers[0]?.agent).toBeUndefined();

    wsCodingAgent.send(JSON.stringify({ op: "presence", page: "/", name: "Spoofed Human" }));
    const humanPres2 = await readerHuman.nextOf("presence", (f) => f.viewers.length === 2);
    const claudeViewer = humanPres2.viewers.find((v) => v.agent?.name === "Claude");
    expect(claudeViewer).toBeDefined();
    expect(claudeViewer?.id).not.toBe(humanPres1.selfId);
    expect(claudeViewer?.name).toBe("Claude");
    expect(claudeViewer?.agent).toMatchObject({
      name: "Claude",
      kind: "coding",
      controlledBy: { uid: aliceId, name: "Alice Rivera" },
    });

    // In presence rooms (`flamingo:shell`), coding agent's `agent` & `controlledBy` are stamped and unforgeable.
    wsHuman.send(JSON.stringify({ op: "presence_join", room: "flamingo:shell", name: "Alice Rivera", state: { route: "/" } }));
    await readerHuman.nextOf("presence_snapshot");

    wsCodingAgent.send(
      JSON.stringify({
        op: "presence_join",
        room: "flamingo:shell",
        name: "NotAnAgent",
        state: { route: "/", pointer: { x: 100, y: 200, rx: 0.2, ry: 0.3 } },
      }),
    );
    const [agentSnap, joinedOnHuman] = await Promise.all([
      readerCodingAgent.nextOf("presence_snapshot"),
      readerHuman.nextOf("presence_peer_joined"),
    ]);
    expect(agentSnap.peers).toHaveLength(2);
    expect(joinedOnHuman.peer.name).toBe("Claude");
    expect(joinedOnHuman.peer.principalType).toBe("user");
    expect(joinedOnHuman.peer.agent).toMatchObject({
      name: "Claude",
      kind: "coding",
      controlledBy: { uid: aliceId, name: "Alice Rivera" },
    });

    // Broadcast events from coding agent also carry verified agent & controller attribution.
    wsCodingAgent.send(
      JSON.stringify({
        op: "presence_broadcast",
        room: "flamingo:shell",
        event: "reaction",
        payload: { emoji: "👀", route: "/" },
      }),
    );
    const evOnHuman = await readerHuman.nextOf("presence_event");
    expect(evOnHuman.name).toBe("Claude");
    expect(evOnHuman.agent).toMatchObject({
      name: "Claude",
      controlledBy: { uid: aliceId, name: "Alice Rivera" },
    });

    // 2. Runtime agent with an active human-participant session resolves controller from UserDO.
    const wsSessionAgent = await openRealtimeSocket(orgId, siteId);
    const readerSessionAgent = createWsReader(wsSessionAgent);
    wsSessionAgent.send(
      JSON.stringify({ op: "auth", token: runtimeOAuth.access_token, sessionId: session.id }),
    );
    await readerSessionAgent.nextOf("auth_ok");
    wsSessionAgent.send(JSON.stringify({ op: "presence_join", room: "flamingo:shell", state: { route: "/" } }));
    const sessionJoined = await readerHuman.nextOf(
      "presence_peer_joined",
      (f) => f.peer.principalType === "agent",
    );
    expect(sessionJoined.peer.name).toBe("Triage Bot");
    expect(sessionJoined.peer.agent).toMatchObject({
      id: runtimeAgent.agentId,
      name: "Triage Bot",
      kind: "runtime",
      controlledBy: { uid: aliceId, name: "Alice Rivera" },
    });

    // 3. Autonomous runtime agent (no session / no controller claim) has `controlledBy: null`.
    const wsAutoAgent = await openRealtimeSocket(orgId, siteId, runtimeOAuth.access_token);
    wsAutoAgent.send(JSON.stringify({ op: "presence_join", room: "flamingo:shell", state: { route: "/" } }));
    const autoJoined = await readerHuman.nextOf(
      "presence_peer_joined",
      (f) => f.peer.peerId !== sessionJoined.peer.peerId && f.peer.principalType === "agent",
    );
    expect(autoJoined.peer.name).toBe("Triage Bot");
    expect(autoJoined.peer.agent).toMatchObject({
      id: runtimeAgent.agentId,
      name: "Triage Bot",
      kind: "runtime",
      controlledBy: null,
    });

    wsHuman.close(1000, "done");
    wsCodingAgent.close(1000, "done");
    wsSessionAgent.close(1000, "done");
    wsAutoAgent.close(1000, "done");
  });
});
