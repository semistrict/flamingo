import { runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createId,
  doNames,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type LiveQueryServerFrame,
  type MemberContext,
  type MemberTeamSummary,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { compileRules, DatabaseRules } from "@flamingo/core";
import type { Env } from "../src/env.ts";
import { DataCodec } from "../src/dos/data-codec.ts";
import { dispatchChangesNow } from "../src/dos/live-query/dispatch.ts";
import type { LiveQueryChange, LiveQueryContext, LiveSocketAttachment } from "../src/dos/live-query/types.ts";
import { LiveSocketAuth } from "../src/dos/live-socket-auth.ts";
import { dispatchPostCommitEffects } from "../src/dos/writes/post-commit.ts";
import { env } from "./env.ts";
import { holdAlarms } from "./encryption-helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

async function bootstrapDatabase(label: string) {
  const orgId = createId("org");
  const ownerId = createId("user");
  const memberAId = createId("user");
  const memberBId = createId("user");

  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: `Org ${label}`, opsLimit: 100_000 });

  for (const [principalId, roles] of [
    [ownerId, ["admin", "member"]],
    [memberAId, ["member"]],
    [memberBId, ["member"]],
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
  const memberAKey = (
    await orgStub.issueApiKey({
      principalId: memberAId,
      principalType: "user",
      scopes: ["data:read", "data:write"],
    })
  ).apiKey;
  const memberBKey = (
    await orgStub.issueApiKey({
      principalId: memberBId,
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

  await dbStub.rulesApply(ownerAuth, {
    rules: "match /tasks/{id} { allow read, write: if request.auth != null; }",
  });

  return {
    orgId,
    databaseId: dbMeta.id,
    orgStub,
    dbStub,
    ownerId,
    memberAId,
    memberBId,
    ownerKey,
    memberAKey,
    memberBKey,
    ownerAuth,
  };
}

function createWsReader(ws: WebSocket) {
  const queue: string[] = [];
  const waiters: Array<(raw: string) => void> = [];
  ws.addEventListener("message", (ev) => {
    const raw = String(ev.data);
    const waiter = waiters.shift();
    if (waiter) waiter(raw);
    else queue.push(raw);
  });
  return {
    nextRaw(timeoutMs = 3000): Promise<string> {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(onMsg);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for WebSocket frame after ${timeoutMs}ms`));
        }, timeoutMs);
        const onMsg = (raw: string) => {
          clearTimeout(timer);
          resolve(raw);
        };
        waiters.push(onMsg);
      });
    },
    async next(timeoutMs = 3000): Promise<LiveQueryServerFrame> {
      return JSON.parse(await this.nextRaw(timeoutMs)) as LiveQueryServerFrame;
    },
    async expectNoFrames(waitMs = 150): Promise<void> {
      await new Promise((r) => setTimeout(r, waitMs));
      expect(queue).toEqual([]);
    },
  };
}

async function openRealtimeSocket(orgId: string, databaseId: string, token: string, query = "") {
  const res = await SELF.fetch(
    `https://flamingo.test/v1/orgs/${orgId}/dbs/${databaseId}/realtime${query}`,
    { headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` } },
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  return { ws, reader: createWsReader(ws) };
}

function makeAuth(orgId: string, uid: string): AuthContext {
  return {
    orgId,
    principalType: "user",
    uid,
    issuer: null,
    member: { id: `mem_${orgId}:${uid}`, roles: ["member"], dbGrants: ["*"] },
    dbRoles: [],
    teams: [],
    agent: null,
    session: null,
    claims: {},
    scopes: ["data:read", "data:write"],
  };
}

function makeRecord(collectionPath: string, id: string, data: Record<string, unknown>): RecordEnvelope {
  const now = new Date().toISOString();
  return {
    id,
    path: `${collectionPath}/${id}`,
    collection: collectionPath,
    version: 1,
    createdAt: now,
    updatedAt: now,
    ownerId: null,
    sessionId: null,
    createdBy: null,
    updatedBy: null,
    data,
  };
}

function makeMockSocket(att: LiveSocketAttachment) {
  let attachment = att;
  const sent: LiveQueryServerFrame[] = [];
  const ws = {
    readyState: 1,
    deserializeAttachment: () => attachment,
    serializeAttachment: (next: LiveSocketAttachment) => {
      attachment = next;
    },
    send: (payload: string) => {
      sent.push(JSON.parse(payload) as LiveQueryServerFrame);
    },
  } as unknown as WebSocket;
  return { ws, sent, getAttachment: () => attachment };
}

function createDispatchHarness(opts: {
  orgId: string;
  databaseId: string;
  sockets: Array<{
    socketId: string;
    uid: string;
    subscriptions?: Array<{ subId: string; collectionPath: string }>;
  }>;
  memberGetContext: (uid: string) => Promise<MemberContext | null>;
  orgMemberTeamsBatch: (userIds: string[]) => Promise<Record<string, MemberTeamSummary[]>>;
  orgMemberTeamsSingle?: (userId: string) => Promise<MemberTeamSummary[]>;
}) {
  const mockSockets = new Map<string, ReturnType<typeof makeMockSocket>>();
  const authBySocket = new Map<string, AuthContext>();
  const subRows: Array<{
    socket_id: string;
    sub_id: string;
    collection_path: string;
    collection_group: number;
    recursive: number;
    max_events_per_sec: number;
    query_hash: string;
    filter_json: string;
    after_seq: number;
  }> = [];
  const subMembers = new Set<string>();

  for (const s of opts.sockets) {
    const att: LiveSocketAttachment = {
      socketId: s.socketId,
      orgId: opts.orgId,
      connectedAt: Date.now(),
      mode: "site",
    };
    mockSockets.set(s.socketId, makeMockSocket(att));
    authBySocket.set(s.socketId, makeAuth(opts.orgId, s.uid));
    for (const sub of s.subscriptions ?? []) {
      subRows.push({
        socket_id: s.socketId,
        sub_id: sub.subId,
        collection_path: sub.collectionPath,
        collection_group: 0,
        recursive: 0,
        max_events_per_sec: 250,
        query_hash: `qh:${sub.collectionPath}`,
        filter_json: "{}",
        after_seq: 0,
      });
    }
  }

  const sql = {
    exec: (query: string, ...bindings: unknown[]) => {
      const normalized = query.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SELECT auth_json FROM _live_sockets")) {
        const socketId = String(bindings[0]);
        const auth = authBySocket.get(socketId);
        return { toArray: () => (auth ? [{ auth_json: JSON.stringify(auth) }] : []) };
      }
      if (normalized.startsWith("INSERT INTO _live_sockets")) {
        const socketId = String(bindings[0]);
        authBySocket.set(socketId, JSON.parse(String(bindings[1])) as AuthContext);
        return { toArray: () => [] };
      }
      if (normalized.includes("FROM _live_subscriptions") && !normalized.includes("_live_sub_deps")) {
        const colPath = String(bindings[0]);
        return {
          toArray: () => subRows.filter((r) => r.collection_path === colPath),
        };
      }
      if (normalized.includes("FROM _live_sub_deps")) {
        return { toArray: () => [] };
      }
      if (normalized.startsWith("SELECT 1 FROM _live_sub_members")) {
        const key = `${bindings[0]}:${bindings[1]}:${bindings[2]}`;
        return { toArray: () => (subMembers.has(key) ? [{ 1: 1 }] : []) };
      }
      if (normalized.startsWith("INSERT OR IGNORE INTO _live_sub_members")) {
        subMembers.add(`${bindings[0]}:${bindings[1]}:${bindings[2]}`);
        return { toArray: () => [] };
      }
      if (normalized.startsWith("DELETE FROM _live_sub_members")) {
        subMembers.delete(`${bindings[0]}:${bindings[1]}:${bindings[2]}`);
        return { toArray: () => [] };
      }
      return { toArray: () => [] };
    },
  } as unknown as SqlStorage;

  const memberRpcSpy = vi.fn(opts.memberGetContext);
  const memberTeamsBatchSpy = vi.fn(opts.orgMemberTeamsBatch);
  const memberTeamsSingleSpy = vi.fn(
    opts.orgMemberTeamsSingle ?? (async () => []),
  );

  const mockEnv = {
    MEMBER_DO: {
      getByName: (name: string) => {
        const uid = name.slice(name.lastIndexOf(":") + 1);
        return {
          getMemberContext: () => memberRpcSpy(uid),
        };
      },
    },
    ORG_DO: {
      getByName: () => ({
        memberTeamsBatch: (uids: string[]) => memberTeamsBatchSpy(uids),
        memberTeams: (uid: string) => memberTeamsSingleSpy(uid),
      }),
    },
  } as unknown as Env;

  const codec = new DataCodec({
    keySync: () => {
      throw new Error("no sealing keys needed");
    },
  });
  const compiled = compileRules("match /{col}/{id} { allow read, write: if request.auth != null; }");
  if (!compiled.ok) throw new Error("failed to compile test rules");
  const rules = new DatabaseRules(compiled.rules, { get: () => null });

  const deps = {
    sql,
    getWebSockets: () => [...mockSockets.values()].map((m) => m.ws),
    acceptWebSocket: () => undefined,
    env: mockEnv,
    codec,
    getMetaSync: () => ({ orgId: opts.orgId, databaseId: opts.databaseId, seq: 1 }),
    getMetaOrThrow: () => ({ orgId: opts.orgId, databaseId: opts.databaseId, seq: 1 }),
    hydrateAuth: (a: AuthContext) => a,
    rolesForAuth: () => [],
    getPrincipalRolesSync: () => [],
    chargeUsageSync: () => 0,
    rules: () => rules,
    rulesForPath: () => rules,
    getRecordSync: () => null,
    expandRecordAssets: async (r: RecordEnvelope) => r,
  } as unknown as LiveQueryContext["deps"];

  const auth = new LiveSocketAuth({
    sql,
    getWebSockets: deps.getWebSockets,
    env: mockEnv,
    socketAuthColumn: codec.column("_live_sockets", "auth_json"),
    getMetaSync: deps.getMetaSync,
    getMetaOrThrow: deps.getMetaOrThrow,
    hydrateAuth: deps.hydrateAuth,
    rolesForAuth: deps.rolesForAuth,
    getPrincipalRolesSync: deps.getPrincipalRolesSync,
  });

  const ctx: LiveQueryContext = {
    deps,
    auth,
    watch: { hasWaiters: false, notifyWaiters: async () => undefined },
    subscriptionQueryHash: codec.column("_live_subscriptions", "query_hash"),
    subscriptionFilter: codec.column("_live_subscriptions", "filter_json"),
    subRateState: new Map(),
    pendingSnapshots: new Map(),
  };

  return { ctx, mockSockets, memberRpcSpy, memberTeamsBatchSpy, memberTeamsSingleSpy, subRows, subMembers };
}

describe("Wave 30A — Post-commit resilience, write-path RPC batching, and DO hibernation (H1, M5, M1)", () => {
  describe("H1: LiveQuery dispatch skips non-matching/presence-only sockets, batches team RPCs, and isolates lookup failures", () => {
    it("triggers 0 MemberDO/OrgDO RPCs for presence-only or non-matching sockets and uses 1 OrgDO.memberTeamsBatch RPC for matching subscribers", async () => {
      const orgId = "org_batch";
      const databaseId = "db_batch";
      const harness = createDispatchHarness({
        orgId,
        databaseId,
        sockets: [
          { socketId: "sock_presence_1", uid: "usr_presence_1" },
          { socketId: "sock_presence_2", uid: "usr_presence_2" },
          {
            socketId: "sock_other_col",
            uid: "usr_other",
            subscriptions: [{ subId: "sub_proj", collectionPath: "projects" }],
          },
          {
            socketId: "sock_tasks_a",
            uid: "usr_a",
            subscriptions: [{ subId: "sub_tasks_a", collectionPath: "tasks" }],
          },
          {
            socketId: "sock_tasks_b",
            uid: "usr_b",
            subscriptions: [{ subId: "sub_tasks_b", collectionPath: "tasks" }],
          },
        ],
        memberGetContext: async (uid) => ({
          id: `mem_${orgId}:${uid}`,
          roles: ["member"],
          dbGrants: ["*"],
        }),
        orgMemberTeamsBatch: async (uids) =>
          Object.fromEntries(uids.map((uid) => [uid, [{ id: "tm_eng", slug: "eng", role: "member" as const }]])),
      });

      // 1. Change to an unsubscribed collection ("notes"): 0 RPCs across all 5 sockets!
      const notesRec = makeRecord("notes", "n1", { text: "hello" });
      await dispatchChangesNow(harness.ctx, [
        { collectionPath: "notes", collectionName: "notes", seq: 1, before: null, after: notesRec },
      ]);
      expect(harness.memberRpcSpy).toHaveBeenCalledTimes(0);
      expect(harness.memberTeamsBatchSpy).toHaveBeenCalledTimes(0);
      expect(harness.memberTeamsSingleSpy).toHaveBeenCalledTimes(0);

      // 2. Change to "tasks": only usr_a & usr_b looked up, with ONE OrgDO.memberTeamsBatch call!
      const taskRec = makeRecord("tasks", "t1", { title: "Ship Wave 30A" });
      await dispatchChangesNow(harness.ctx, [
        { collectionPath: "tasks", collectionName: "tasks", seq: 2, before: null, after: taskRec },
      ]);
      expect(harness.memberRpcSpy).toHaveBeenCalledTimes(2);
      expect(harness.memberRpcSpy.mock.calls.map(([uid]) => uid).sort()).toEqual(["usr_a", "usr_b"]);
      expect(harness.memberTeamsBatchSpy).toHaveBeenCalledTimes(1);
      expect([...harness.memberTeamsBatchSpy.mock.calls[0]![0]].sort()).toEqual(["usr_a", "usr_b"]);
      expect(harness.memberTeamsSingleSpy).toHaveBeenCalledTimes(0);

      // Both matching subscribers received the create event
      expect(harness.mockSockets.get("sock_tasks_a")!.sent).toEqual([
        expect.objectContaining({ op: "event", subId: "sub_tasks_a", event: "create" }),
      ]);
      expect(harness.mockSockets.get("sock_tasks_b")!.sent).toEqual([
        expect.objectContaining({ op: "event", subId: "sub_tasks_b", event: "create" }),
      ]);
    });

    it("uses Promise.allSettled to fail closed per failing MemberDO/OrgDO lookup without rejecting dispatch or starving healthy sockets", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const orgId = "org_settled";
      const databaseId = "db_settled";

      const harness = createDispatchHarness({
        orgId,
        databaseId,
        sockets: [
          {
            socketId: "sock_bad",
            uid: "usr_broken",
            subscriptions: [{ subId: "sub_bad", collectionPath: "tasks" }],
          },
          {
            socketId: "sock_good",
            uid: "usr_healthy",
            subscriptions: [{ subId: "sub_good", collectionPath: "tasks" }],
          },
        ],
        memberGetContext: async (uid) => {
          if (uid === "usr_broken") throw new Error("MemberDO unavailable");
          return { id: `mem_${orgId}:${uid}`, roles: ["member"], dbGrants: ["*"] };
        },
        orgMemberTeamsBatch: async (uids) => Object.fromEntries(uids.map((uid) => [uid, []])),
      });

      const task1 = makeRecord("tasks", "t1", { title: "Survive partial MemberDO failure" });
      await expect(
        dispatchChangesNow(harness.ctx, [
          { collectionPath: "tasks", collectionName: "tasks", seq: 1, before: null, after: task1 },
        ]),
      ).resolves.toBe(true);

      // Healthy subscriber still gets the event
      expect(harness.mockSockets.get("sock_good")!.sent).toEqual([
        expect.objectContaining({ op: "event", subId: "sub_good", event: "create" }),
      ]);
      // Failing subscriber fails closed (no event, no false FORBIDDEN_SCOPE) AND receives resync overflow (M-b)
      expect(harness.mockSockets.get("sock_bad")!.sent).toEqual([
        expect.objectContaining({
          op: "overflow",
          subId: "sub_bad",
          resyncRequired: true,
          reason: "backlog_expired",
        }),
      ]);
      expect(errorSpy).toHaveBeenCalled();

      // Now simulate OrgDO.memberTeamsBatch rejecting: dispatch must still resolve cleanly & signal resync
      harness.memberTeamsBatchSpy.mockRejectedValueOnce(new Error("OrgDO overloaded"));
      const task2 = makeRecord("tasks", "t2", { title: "Survive OrgDO failure" });
      await expect(
        dispatchChangesNow(harness.ctx, [
          { collectionPath: "tasks", collectionName: "tasks", seq: 2, before: null, after: task2 },
        ]),
      ).resolves.toBe(true);
      // Neither socket received task2 (fail closed), and both received resync overflow frames (M-b)
      expect(harness.mockSockets.get("sock_good")!.sent).toHaveLength(2);
      expect(harness.mockSockets.get("sock_good")!.sent[1]).toEqual(
        expect.objectContaining({ op: "overflow", subId: "sub_good", resyncRequired: true, reason: "backlog_expired" }),
      );
      expect(harness.mockSockets.get("sock_bad")!.sent).toHaveLength(2);
      expect(harness.mockSockets.get("sock_bad")!.sent[1]).toEqual(
        expect.objectContaining({ op: "overflow", subId: "sub_bad", resyncRequired: true, reason: "backlog_expired" }),
      );
    });

    it("re-queries _live_subscriptions after member-fetch await so unsubscribed or resynced subs receive 0 stale events (M-a)", async () => {
      const orgId = "org_ma";
      const databaseId = "db_ma";
      let mutateSubsMidRpc: (() => void) | null = null;

      const harness = createDispatchHarness({
        orgId,
        databaseId,
        sockets: [
          {
            socketId: "sock_unsub",
            uid: "usr_a",
            subscriptions: [{ subId: "sub_removed", collectionPath: "tasks" }],
          },
          {
            socketId: "sock_resync",
            uid: "usr_b",
            subscriptions: [{ subId: "sub_reused", collectionPath: "tasks" }],
          },
        ],
        memberGetContext: async (uid) => {
          mutateSubsMidRpc?.();
          mutateSubsMidRpc = null;
          return { id: `mem_${orgId}:${uid}`, roles: ["member"], dbGrants: ["*"] };
        },
        orgMemberTeamsBatch: async (uids) => Object.fromEntries(uids.map((uid) => [uid, []])),
      });

      // While fetchMembersByUid is awaiting, sock_unsub unsubscribes and sock_resync re-subscribes at after_seq=10
      mutateSubsMidRpc = () => {
        const idx = harness.subRows.findIndex((r) => r.sub_id === "sub_removed");
        if (idx >= 0) harness.subRows.splice(idx, 1);
        const reused = harness.subRows.find((r) => r.sub_id === "sub_reused");
        if (reused) reused.after_seq = 10;
      };

      const task10 = makeRecord("tasks", "t10", { title: "Older than resync snapshot" });
      await dispatchChangesNow(harness.ctx, [
        { collectionPath: "tasks", collectionName: "tasks", seq: 10, before: null, after: task10 },
      ]);

      expect(harness.mockSockets.get("sock_unsub")!.sent).toEqual([]);
      expect(harness.mockSockets.get("sock_resync")!.sent).toEqual([]);
      expect(harness.subMembers.size).toBe(0);
    });
  });

  describe("H1 + M5: Post-commit effects run in parallel and never fail committed writes", () => {
    it("runs liveQuery.dispatchChanges and syncSiteSummaryToOrg concurrently and isolates rejections from both", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const dispatchGate = Promise.withResolvers<boolean>();
      const siteSyncGate = Promise.withResolvers<void>();

      const dispatchChanges = vi.fn(() => dispatchGate.promise);
      const syncSiteSummaryToOrg = vi.fn(() => siteSyncGate.promise);
      const emitActivity = vi.fn(async () => undefined);

      const deps = {
        liveQuery: { dispatchChanges },
        sitesStore: { syncSiteSummaryToOrg },
        emitActivity,
      } as unknown as Parameters<typeof dispatchPostCommitEffects>[0];

      const meta = { orgId: "org_m5", databaseId: "db_m5", name: "M5 DB" };
      const auth = makeAuth(meta.orgId, "usr_owner");
      const pageRec = makeRecord(RESERVED_PAGES_COLLECTION, "home", { route: "/", body: "<h1>Hi</h1>" });
      const changes: LiveQueryChange[] = [
        {
          collectionPath: RESERVED_PAGES_COLLECTION,
          collectionName: RESERVED_PAGES_COLLECTION,
          seq: 1,
          before: null,
          after: pageRec,
        },
      ];

      // Start post-commit effects: BOTH dispatchChanges and syncSiteSummaryToOrg must start immediately (Promise.all)
      const pending = dispatchPostCommitEffects(deps, new Set(), meta, auth, changes, true);
      expect(dispatchChanges).toHaveBeenCalledTimes(1);
      expect(syncSiteSummaryToOrg).toHaveBeenCalledTimes(1);

      // Even if BOTH reject, dispatchPostCommitEffects MUST NOT throw!
      dispatchGate.reject(new Error("LiveQuery boom"));
      siteSyncGate.reject(new Error("OrgDO site sync boom"));
      await expect(pending).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledTimes(2);
      expect(emitActivity).toHaveBeenCalledTimes(1);
    });
  });

  describe("H1 (end-to-end DO): Committed createRecord / batch writes never fail when a socket's MemberDO fails", () => {
    it("commits createRecord and batch cleanly when a presence-only or subscribed socket's MemberDO errors", async () => {
      const ctx = await bootstrapDatabase("e2e-post-commit");

      // Socket A: subscribed to tasks (whose MemberDO we will break)
      const subA = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberAKey);
      // Socket B: healthy subscriber to tasks
      const subB = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberBKey);
      // Presence-only socket for owner (no subscriptions)
      const presenceOnly = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey);

      const memberAStub = env.MEMBER_DO.getByName(doNames.member(ctx.orgId, ctx.memberAId));
      let brokeMemberA = false;

      try {
        subA.ws.send(JSON.stringify({ op: "subscribe", subId: "s_a", collection: "tasks", includeInitial: false }));
        expect(await subA.reader.next()).toMatchObject({ op: "subscribed", subId: "s_a" });

        subB.ws.send(JSON.stringify({ op: "subscribe", subId: "s_b", collection: "tasks", includeInitial: false }));
        expect(await subB.reader.next()).toMatchObject({ op: "subscribed", subId: "s_b" });

        presenceOnly.ws.send(JSON.stringify({ op: "presence", page: "/", name: "Owner" }));
        expect(await presenceOnly.reader.next()).toMatchObject({ op: "presence" });

        // Induce a real MemberDO failure for memberA
        await runInDurableObject(memberAStub, (_instance, state) => {
          state.storage.sql.exec("ALTER TABLE _member_meta RENAME TO _member_meta_broken");
        });
        brokeMemberA = true;

        // 1. createRecord MUST succeed and persist the record even though memberA's MemberDO throws
        const created = (await ctx.dbStub.createRecord(
          ctx.ownerAuth,
          "tasks",
          { title: "Committed despite broken socket MemberDO" },
          { id: "t1" },
        )) as unknown as RecordEnvelope;
        expect(created.id).toBe("t1");
        const fetched = (await ctx.dbStub.getRecord(ctx.ownerAuth, "tasks/t1")) as unknown as RecordEnvelope | null;
        expect(fetched?.data).toMatchObject({ title: "Committed despite broken socket MemberDO" });

        // Healthy subscriber B still receives the live event!
        expect(await subB.reader.next()).toMatchObject({ op: "event", subId: "s_b", event: "create" });
        // Broken subscriber A fails closed (no record data, no false revocation) AND receives resync overflow (M-b)
        expect(await subA.reader.next()).toMatchObject({
          op: "overflow",
          subId: "s_a",
          resyncRequired: true,
          reason: "backlog_expired",
        });

        // 2. batch MUST also succeed cleanly
        const batchRes = (await ctx.dbStub.batch(ctx.ownerAuth, [
          { op: "create", collection: "tasks", id: "t2", data: { title: "Batch item" } },
        ])) as unknown as { results: unknown[] };
        expect(batchRes.results).toHaveLength(1);
        expect(await subB.reader.next()).toMatchObject({ op: "event", subId: "s_b", event: "create" });
      } finally {
        if (brokeMemberA) {
          await runInDurableObject(memberAStub, (_instance, state) => {
            state.storage.sql.exec("ALTER TABLE _member_meta_broken RENAME TO _member_meta");
          });
        }
        subA.ws.close();
        subB.ws.close();
        presenceOnly.ws.close();
      }
    });

    it("OrgDO.memberTeamsBatch returns team summaries for multiple users in one RPC", async () => {
      const ctx = await bootstrapDatabase("e2e-teams-batch");
      const eng = await ctx.orgStub.createTeam({ slug: "eng", name: "Engineering" });
      const ops = await ctx.orgStub.createTeam({ slug: "ops", name: "Operations" });
      await ctx.orgStub.addTeamMember({ teamId: eng.id, userId: ctx.memberAId, role: "lead" });
      await ctx.orgStub.addTeamMember({ teamId: ops.id, userId: ctx.memberAId, role: "member" });
      await ctx.orgStub.addTeamMember({ teamId: ops.id, userId: ctx.memberBId, role: "member" });

      const batch = await ctx.orgStub.memberTeamsBatch([
        ctx.memberAId,
        ctx.memberBId,
        ctx.ownerId,
        ctx.memberAId,
      ]);
      expect(batch).toEqual({
        [ctx.memberAId]: [
          { id: eng.id, slug: "eng", role: "lead" },
          { id: ops.id, slug: "ops", role: "member" },
        ],
        [ctx.memberBId]: [{ id: ops.id, slug: "ops", role: "member" }],
        [ctx.ownerId]: [],
      });

      expect(await ctx.orgStub.memberTeamsBatch([])).toEqual({});
    });
  });

  describe("M1: DatabaseDO WebSocket Hibernation auto-response for JSON ping/pong", () => {
    it("configures ctx.setWebSocketAutoResponse for {'op':'ping'} -> {'op':'pong'} and replies cleanly", async () => {
      const ctx = await bootstrapDatabase("e2e-ws-auto-ping");
      const socket = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.ownerKey);

      try {
        const autoResponse = await runInDurableObject(ctx.dbStub, (_instance, state) => {
          const pair = state.getWebSocketAutoResponse();
          return pair ? { request: pair.request, response: pair.response } : null;
        });
        expect(autoResponse).toEqual({
          request: '{"op":"ping"}',
          response: '{"op":"pong"}',
        });

        socket.ws.send('{"op":"ping"}');
        const reply = await socket.reader.nextRaw();
        expect(reply).toBe('{"op":"pong"}');
      } finally {
        socket.ws.close();
      }
    });
  });
});
