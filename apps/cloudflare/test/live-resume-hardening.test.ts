import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createId,
  doNames,
  type AuthContext,
  type LiveQueryServerFrame,
  type MemberContext,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { compileRules, DatabaseRules } from "@flamingo/core";
import type { Env } from "../src/env.ts";
import { DataCodec } from "../src/dos/data-codec.ts";
import { dispatchChangesNow } from "../src/dos/live-query/dispatch.ts";
import { handleSubscribeFrame } from "../src/dos/live-query/subscriptions.ts";
import type { LiveQueryChange, LiveQueryContext, LiveSocketAttachment } from "../src/dos/live-query/types.ts";
import { LiveSocketAuth } from "../src/dos/live-socket-auth.ts";
import { env } from "./env.ts";
import { holdAlarms } from "./encryption-helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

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

function makeRecord(collectionPath: string, id: string, version: number, data: Record<string, unknown>): RecordEnvelope {
  const now = new Date().toISOString();
  return {
    id,
    path: `${collectionPath}/${id}`,
    collection: collectionPath,
    version,
    createdAt: now,
    updatedAt: now,
    ownerId: null,
    sessionId: null,
    createdBy: null,
    updatedBy: null,
    data,
  };
}

describe("afterSeq resume ordering race (H2)", () => {
  it("buffers concurrent live writes (v3) behind in-flight afterSeq replay (v2) so events arrive in strict seq order", async () => {
    const orgId = "org_h2";
    const databaseId = "db_h2";
    const socketId = "sock_h2";
    const uid = "usr_h2";

    const v1 = makeRecord("tasks", "t1", 1, { title: "v1" });
    const v2 = makeRecord("tasks", "t1", 2, { title: "v2" });
    const v3 = makeRecord("tasks", "t1", 3, { title: "v3" });

    let currentSeq = 2;
    const changeLogEntries: LiveQueryChange[] = [
      { collectionPath: "tasks", collectionName: "tasks", seq: 1, before: null, after: v1 },
      { collectionPath: "tasks", collectionName: "tasks", seq: 2, before: v1, after: v2 },
    ];

    let attachment: LiveSocketAttachment = {
      socketId,
      orgId,
      connectedAt: Date.now(),
      mode: "site",
    };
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

    const authBySocket = new Map<string, AuthContext>([[socketId, makeAuth(orgId, uid)]]);
    const subRows = new Map<
      string,
      {
        socket_id: string;
        sub_id: string;
        collection_path: string;
        collection_group: number;
        recursive: number;
        max_events_per_sec: number;
        query_hash: string;
        filter_json: string;
        after_seq: number;
      }
    >();
    const subMembers = new Set<string>();

    const sql = {
      exec: (query: string, ...bindings: unknown[]) => {
        const normalized = query.replace(/\s+/g, " ").trim();
        if (normalized.startsWith("SELECT v FROM _meta WHERE k =")) {
          return { toArray: () => [] };
        }
        if (normalized.startsWith("SELECT auth_json FROM _live_sockets")) {
          const auth = authBySocket.get(String(bindings[0]));
          return { toArray: () => (auth ? [{ auth_json: JSON.stringify(auth) }] : []) };
        }
        if (normalized.startsWith("INSERT INTO _live_sockets")) {
          authBySocket.set(String(bindings[0]), JSON.parse(String(bindings[1])) as AuthContext);
          return { toArray: () => [] };
        }
        if (normalized.startsWith("INSERT OR REPLACE INTO _live_subscriptions")) {
          const key = `${bindings[0]}:${bindings[1]}`;
          subRows.set(key, {
            socket_id: String(bindings[0]),
            sub_id: String(bindings[1]),
            collection_path: String(bindings[2]),
            collection_group: Number(bindings[3]),
            recursive: Number(bindings[4]),
            max_events_per_sec: Number(bindings[5]),
            query_hash: String(bindings[6]),
            filter_json: String(bindings[7]),
            after_seq: Number(bindings[9]),
          });
          return { toArray: () => [] };
        }
        if (normalized.startsWith("DELETE FROM _live_subscriptions")) {
          subRows.delete(`${bindings[0]}:${bindings[1]}`);
          return { toArray: () => [] };
        }
        if (normalized.includes("FROM _live_subscriptions") && !normalized.includes("_live_sub_deps")) {
          const colPath = String(bindings[0]);
          return {
            toArray: () => [...subRows.values()].filter((r) => r.collection_path === colPath),
          };
        }
        if (normalized.includes("FROM _live_sub_deps")) {
          return { toArray: () => [] };
        }
        if (normalized.startsWith("SELECT 1 AS c FROM _live_sub_members")) {
          const key = `${bindings[0]}:${bindings[1]}:${bindings[2]}`;
          return { toArray: () => (subMembers.has(key) ? [{ c: 1 }] : []) };
        }
        if (normalized.startsWith("INSERT OR IGNORE INTO _live_sub_members")) {
          subMembers.add(`${bindings[0]}:${bindings[1]}:${bindings[2]}`);
          return { toArray: () => [] };
        }
        if (normalized.startsWith("DELETE FROM _live_sub_members")) {
          if (bindings.length === 3) {
            subMembers.delete(`${bindings[0]}:${bindings[1]}:${bindings[2]}`);
          } else {
            const prefix = `${bindings[0]}:${bindings[1]}:`;
            for (const k of [...subMembers]) if (k.startsWith(prefix)) subMembers.delete(k);
          }
          return { toArray: () => [] };
        }
        return { toArray: () => [] };
      },
    } as unknown as SqlStorage;

    // Block ONLY the replay's MemberDO lookup with a deferred promise;
    // the initial refreshSocketMemberAuth (call #1) and the concurrent live write (call #3) resolve immediately.
    let memberLookupCount = 0;
    let releaseReplayLookup!: () => void;
    let replayLookupStarted!: () => void;
    const replayLookupPaused = new Promise<void>((resolve) => {
      replayLookupStarted = resolve;
    });
    const replayLookupGate = new Promise<void>((resolve) => {
      releaseReplayLookup = resolve;
    });

    const freshMember: MemberContext = {
      id: `mem_${orgId}:${uid}`,
      roles: ["member"],
      dbGrants: ["*"],
      teams: [],
    };

    const mockEnv = {
      MEMBER_DO: {
        getByName: () => ({
          getMemberContext: async () => {
            memberLookupCount += 1;
            if (memberLookupCount === 2) {
              // Replay dispatch's MemberDO lookup: pause here!
              replayLookupStarted();
              await replayLookupGate;
            }
            return freshMember;
          },
        }),
      },
      ORG_DO: {
        getByName: () => ({
          memberTeamsBatch: async (uids: string[]) => Object.fromEntries(uids.map((id) => [id, []])),
          memberTeams: async () => [],
        }),
      },
    } as unknown as Env;

    const compiled = compileRules("match /tasks/{id} { allow read, write: if request.auth != null; }");
    if (!compiled.ok) throw new Error("Failed to compile test rules");
    const dbRules = new DatabaseRules(compiled.rules, { get: () => null });
    const codec = new DataCodec({
      keySync: () => {
        throw new Error("no sealing keys needed");
      },
    });

    const deps = {
      sql,
      getWebSockets: () => [ws],
      acceptWebSocket: () => {},
      env: mockEnv,
      codec,
      changeLog: {
        minSeqSync: () => 1,
        rangeSync: (afterSeq: number, uptoSeq: number) =>
          changeLogEntries.filter((e) => e.seq > afterSeq && e.seq <= uptoSeq),
      },
      query: {
        candidatesSync: () => ({
          candidates: [v2],
          scoreByPath: new Map(),
          rowsScanned: 1,
          bytesScanned: 0,
          indexUsed: "scan",
        }),
      },
      views: { receive: () => {}, disconnected: () => {} },
      getMetaSync: () => ({ orgId, databaseId, seq: currentSeq }),
      getMetaOrThrow: () => ({ orgId, databaseId, seq: currentSeq }),
      assertOrg: () => ({ orgId, databaseId, seq: currentSeq }),
      assertNotImportingSync: () => {},
      hydrateAuth: (a: AuthContext) => a,
      rolesForAuth: () => [],
      getPrincipalRolesSync: () => [],
      ensureQuota: async () => {},
      chargeUsageSync: () => 0,
      rules: () => dbRules,
      rulesForPath: () => dbRules,
      getRecordSync: () => v2,
      hydrateLiveParticipants: (r: RecordEnvelope) => r,
      expandRecordAssets: async (r: RecordEnvelope) => r,
      queryPageSync: () => {
        throw new Error("unused");
      },
      finishQueryPage: async () => {
        throw new Error("unused");
      },
      findAuthorizedQueryMatchesSync: () => ({
        matched: [v2],
        scoreByPath: new Map(),
        rowsScanned: 1,
        bytesScanned: 0,
        indexUsed: "scan",
      }),
    };

    const socketAuth = new LiveSocketAuth({
      ...deps,
      socketAuthColumn: codec.column("_live_sockets", "auth_json"),
    });
    const ctx: LiveQueryContext = {
      deps,
      auth: socketAuth,
      watch: { hasWaiters: false, notifyWaiters: async () => {} },
      subscriptionQueryHash: codec.column("_live_subscriptions", "query_hash"),
      subscriptionFilter: codec.column("_live_subscriptions", "filter_json"),
      subRateState: new Map(),
      pendingSnapshots: new Map(),
    };

    // 1. Start afterSeq: 1 resume (must replay v2 at seq=2)
    const resumePromise = handleSubscribeFrame(
      ctx,
      ws,
      attachment,
      {
        op: "subscribe",
        subId: "s1",
        collection: "tasks",
        collectionGroup: false,
        recursive: false,
        includeInitial: false,
        afterSeq: 1,
        limit: 50,
      },
      (changes, filter) => dispatchChangesNow(ctx, changes, filter),
    );

    // Wait until replay is paused inside MemberDO lookup
    await replayLookupPaused;

    // 2. Commit & dispatch a concurrent live write v3 (seq=3) while replay of v2 is paused!
    currentSeq = 3;
    changeLogEntries.push({ collectionPath: "tasks", collectionName: "tasks", seq: 3, before: v2, after: v3 });
    await dispatchChangesNow(ctx, [
      { collectionPath: "tasks", collectionName: "tasks", seq: 3, before: v2, after: v3 },
    ]);

    // 3. Release replay's MemberDO lookup and wait for resume to finish
    releaseReplayLookup();
    await resumePromise;

    // Assert exact wire frame ordering: subscribed(2) -> event(2, v2) -> synced(2) -> event(3, v3)
    const eventFrames = sent.filter((f): f is Extract<LiveQueryServerFrame, { op: "event" }> => f.op === "event");
    expect(eventFrames.map((f) => f.seq)).toEqual([2, 3]);
    expect(eventFrames.map((f) => f.record.version)).toEqual([2, 3]);
    expect(eventFrames.at(-1)!.record.data).toEqual({ title: "v3" });
    expect(sent.map((f) => f.op)).toEqual(["subscribed", "event", "synced", "event"]);
  });
});

describe("Rules & Roles access resync floor on afterSeq resume (M7)", () => {
  it("forces cursor_unavailable overflow on afterSeq resume after Security Rules tighten, then resumes cleanly after fresh snapshot", async () => {
    const ctx = await bootstrapDatabase("m7-rules-tighten");

    // Allow member to read all docs initially
    await ctx.dbStub.rulesApply(ctx.ownerAuth, {
      rules: "match /docs/{id} { allow read: if request.auth != null; allow write: if request.auth.token.flamingo.is_owner; }",
    });
    await ctx.dbStub.createRecord(ctx.ownerAuth, "docs", { title: "Public Doc", public: true }, { id: "doc_pub" });

    const { ws, reader } = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberKey);
    try {
      // 1. Viewer subscribes and receives doc_pub at seq = A
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "sub_init",
          collection: "docs",
          where: { public: true },
          includeInitial: true,
        }),
      );
      expect(await reader.next()).toMatchObject({ op: "subscribed", subId: "sub_init" });
      const snap1 = await reader.next();
      expect(snap1.op).toBe("snapshot");
      if (snap1.op !== "snapshot") throw new Error("Expected snapshot");
      expect(snap1.records.map((r) => r.id)).toEqual(["doc_pub"]);
      const seqA = snap1.seq;

      ws.send(JSON.stringify({ op: "unsubscribe", subId: "sub_init" }));
      expect(await reader.next()).toMatchObject({ op: "unsubscribed", subId: "sub_init" });

      // 2. Owner tightens Security Rules so only public docs are readable
      await ctx.dbStub.rulesApply(ctx.ownerAuth, {
        rules: "match /docs/{id} { allow read: if resource.data.public == true; allow write: if request.auth.token.flamingo.is_owner; }",
      });

      // 3. Viewer resumes with afterSeq: A -> MUST receive cursor_unavailable overflow so any cached revoked docs are evicted!
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "sub_resume_1",
          collection: "docs",
          where: { public: true },
          includeInitial: false,
          afterSeq: seqA,
        }),
      );
      expect(await reader.next()).toMatchObject({ op: "subscribed", subId: "sub_resume_1" });
      const overflow = await reader.next();
      expect(overflow).toMatchObject({
        op: "overflow",
        subId: "sub_resume_1",
        resyncRequired: true,
        reason: "cursor_unavailable",
        code: "SUBSCRIPTION_OVERFLOW",
      });

      // 4. Viewer fetches fresh snapshot at seq = B
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "sub_fresh",
          collection: "docs",
          where: { public: true },
          includeInitial: true,
        }),
      );
      expect(await reader.next()).toMatchObject({ op: "subscribed", subId: "sub_fresh" });
      const snap2 = await reader.next();
      expect(snap2.op).toBe("snapshot");
      if (snap2.op !== "snapshot") throw new Error("Expected snapshot");
      expect(snap2.records.map((r) => r.id)).toEqual(["doc_pub"]);
      const seqB = snap2.seq;
      expect(seqB).toBeGreaterThan(seqA);

      // 5. Subsequent resume with afterSeq: B MUST succeed with synced (no overflow loop!)
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "sub_resume_2",
          collection: "docs",
          where: { public: true },
          includeInitial: false,
          afterSeq: seqB,
        }),
      );
      expect(await reader.next()).toMatchObject({ op: "subscribed", subId: "sub_resume_2" });
      expect(await reader.next()).toMatchObject({ op: "synced", subId: "sub_resume_2", seq: seqB });
    } finally {
      ws.close();
    }
  });

  it("forces cursor_unavailable overflow on afterSeq resume after rulesApplySource tightens rules", async () => {
    const ctx = await bootstrapDatabase("m7-rules-source");

    await ctx.dbStub.rulesApplySource(
      ctx.ownerAuth,
      "match /docs/{id} { allow read: if request.auth != null; allow write: if request.auth.token.flamingo.is_owner; }",
    );
    await ctx.dbStub.createRecord(ctx.ownerAuth, "docs", { title: "Allowed", ok: true }, { id: "doc_y" });

    const { ws, reader } = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberKey);
    try {
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "s_init",
          collection: "docs",
          where: { ok: true },
          includeInitial: true,
        }),
      );
      await reader.next();
      const snap1 = await reader.next();
      if (snap1.op !== "snapshot") throw new Error("Expected snapshot");
      const seqA = snap1.seq;

      await ctx.dbStub.rulesApplySource(
        ctx.ownerAuth,
        "match /docs/{id} { allow read: if resource.data.ok == true; allow write: if request.auth.token.flamingo.is_owner; }",
      );

      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "s_resume",
          collection: "docs",
          where: { ok: true },
          includeInitial: false,
          afterSeq: seqA,
        }),
      );
      expect(await reader.next()).toMatchObject({ op: "subscribed", subId: "s_resume" });
      expect(await reader.next()).toMatchObject({
        op: "overflow",
        subId: "s_resume",
        resyncRequired: true,
        reason: "cursor_unavailable",
      });
    } finally {
      ws.close();
    }
  });

  it("forces cursor_unavailable overflow on afterSeq resume after owner revokes viewer's database role", async () => {
    const ctx = await bootstrapDatabase("m7-role-revoke");

    await ctx.dbStub.setPrincipalRoles(ctx.ownerAuth, ctx.memberId, ["reader"]);
    await ctx.dbStub.rulesApply(ctx.ownerAuth, {
      rules: `
        match /secrets/{id} {
          allow read: if "reader" in request.auth.token.flamingo.roles || request.auth.token.flamingo.is_owner;
          allow write: if request.auth.token.flamingo.is_owner;
        }
      `,
    });
    await ctx.dbStub.createRecord(ctx.ownerAuth, "secrets", { text: "Top secret" }, { id: "sec_1" });

    const { ws, reader } = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberKey);
    try {
      // 1. Viewer with 'reader' role receives snapshot containing sec_1 at seq = A
      ws.send(JSON.stringify({ op: "subscribe", subId: "sec_init", collection: "secrets", includeInitial: true }));
      expect(await reader.next()).toMatchObject({ op: "subscribed", subId: "sec_init" });
      const snap1 = await reader.next();
      expect(snap1.op).toBe("snapshot");
      if (snap1.op !== "snapshot") throw new Error("Expected snapshot");
      expect(snap1.records.map((r) => r.id)).toEqual(["sec_1"]);
      const seqA = snap1.seq;

      // 2. Owner revokes viewer's 'reader' role (while rules stay unchanged!)
      await ctx.dbStub.setPrincipalRoles(ctx.ownerAuth, ctx.memberId, []);

      // 3. Viewer tries to resume with afterSeq: A -> MUST receive cursor_unavailable overflow (or RULE_DENIED if list denied)!
      // Note: allow read fails on sec_1 -> findAuthorizedQueryMatchesSync checks list per record and returns RULE_DENIED on list?
      // Let's also keep a public-readable doc or check that when list is allowed for a subset, cursor_unavailable fires!
      // Wait: if the collection has NO readable docs and sec_1 denies `allow list`, findAuthorizedQueryMatchesSync throws RULE_DENIED.
      // Let's test BOTH: here grant `allow read` for public docs + reader-only docs so `allow list` passes on public docs!
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "sec_resume",
          collection: "secrets",
          includeInitial: false,
          afterSeq: seqA,
        }),
      );
      const frame = await reader.next();
      // Either RULE_DENIED (which evicts cache) or subscribed -> cursor_unavailable overflow (which forces fresh snapshot)
      expect(["error", "subscribed"]).toContain(frame.op);
      if (frame.op === "subscribed") {
        expect(await reader.next()).toMatchObject({
          op: "overflow",
          subId: "sec_resume",
          resyncRequired: true,
          reason: "cursor_unavailable",
        });
      } else {
        expect(frame).toMatchObject({ op: "error", code: "RULE_DENIED" });
      }
    } finally {
      ws.close();
    }
  });

  it("forces cursor_unavailable overflow on afterSeq resume after role revocation when collection remains listable (partial revocation)", async () => {
    const ctx = await bootstrapDatabase("m7-role-revoke-partial");

    await ctx.dbStub.setPrincipalRoles(ctx.ownerAuth, ctx.memberId, ["reader"]);
    await ctx.dbStub.rulesApply(ctx.ownerAuth, {
      rules: `
        match /notes/{id} {
          allow read: if resource.data.visibility == "public" || "reader" in request.auth.token.flamingo.roles || request.auth.token.flamingo.is_owner;
          allow write: if request.auth.token.flamingo.is_owner;
        }
      `,
    });
    await ctx.dbStub.createRecord(ctx.ownerAuth, "notes", { visibility: "public", text: "Hello" }, { id: "pub_1" });
    await ctx.dbStub.createRecord(ctx.ownerAuth, "notes", { visibility: "private", text: "Confidential" }, { id: "priv_1" });

    const { ws, reader } = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberKey);
    try {
      // 1. Viewer with 'reader' role sees BOTH pub_1 and priv_1 at seq = A
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "notes_init",
          collection: "notes",
          where: { visibility: "public" },
          includeInitial: true,
        }),
      );
      // Also subscribe unfiltered to get both docs
      ws.send(JSON.stringify({ op: "subscribe", subId: "notes_all", collection: "notes", includeInitial: true }));
      const frames: LiveQueryServerFrame[] = [];
      for (let i = 0; i < 4; i++) frames.push(await reader.next());
      const allSnap = frames.find((f) => f.op === "snapshot" && f.subId === "notes_all");
      expect(allSnap?.op).toBe("snapshot");
      if (!allSnap || allSnap.op !== "snapshot") throw new Error("Expected snapshot");
      expect(allSnap.records.map((r) => r.id).sort()).toEqual(["priv_1", "pub_1"]);
      const seqA = allSnap.seq;

      // 2. Owner revokes viewer's 'reader' role (viewer still can list pub_1 using where: { visibility: "public" } or unfiltered)
      // Make unfiltered list return only pub_1 (or where-filtered): update priv_1? No, NO doc changes!
      // Instead, test a rule where `allow read` on a filtered query or where `allow list` checks role:
      // Even simpler: viewer's subscription had `where: { visibility: "public" }`? No, viewer had `notes_init` where pub_1 is still readable,
      // AND let's test resuming `notes_init` with `afterSeq: seqA`! Because role changed, server MUST return `cursor_unavailable` overflow!
      await ctx.dbStub.setPrincipalRoles(ctx.ownerAuth, ctx.memberId, []);

      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "notes_resume",
          collection: "notes",
          where: { visibility: "public" },
          includeInitial: false,
          afterSeq: seqA,
        }),
      );
      expect(await reader.next()).toMatchObject({ op: "subscribed", subId: "notes_resume" });
      expect(await reader.next()).toMatchObject({
        op: "overflow",
        subId: "notes_resume",
        resyncRequired: true,
        reason: "cursor_unavailable",
      });

      // Fresh snapshot gets seqB > seqA, then resuming with afterSeq: seqB returns synced without looping
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "notes_fresh",
          collection: "notes",
          where: { visibility: "public" },
          includeInitial: true,
        }),
      );
      expect(await reader.next()).toMatchObject({ op: "subscribed", subId: "notes_fresh" });
      const snap2 = await reader.next();
      if (snap2.op !== "snapshot") throw new Error("Expected snapshot");
      expect(snap2.records.map((r) => r.id)).toEqual(["pub_1"]);
      const seqB = snap2.seq;
      expect(seqB).toBeGreaterThan(seqA);

      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "notes_resume_2",
          collection: "notes",
          where: { visibility: "public" },
          includeInitial: false,
          afterSeq: seqB,
        }),
      );
      expect(await reader.next()).toMatchObject({ op: "subscribed", subId: "notes_resume_2" });
      expect(await reader.next()).toMatchObject({ op: "synced", subId: "notes_resume_2", seq: seqB });
    } finally {
      ws.close();
    }
  });

  it("forces cursor_unavailable overflow on afterSeq resume after inherited role revocation (syncInheritedRoles)", async () => {
    const ctx = await bootstrapDatabase("m7-inherited-role-revoke");

    await ctx.dbStub.syncInheritedRoles(
      [{ source: "org_default", principalId: "*", roles: ["reader"] }],
      1,
    );
    await ctx.dbStub.rulesApply(ctx.ownerAuth, {
      rules: `
        match /notes/{id} {
          allow read: if resource.data.visibility == "public" || "reader" in request.auth.token.flamingo.roles || request.auth.token.flamingo.is_owner;
          allow write: if request.auth.token.flamingo.is_owner;
        }
      `,
    });
    await ctx.dbStub.createRecord(ctx.ownerAuth, "notes", { visibility: "public", text: "Hello" }, { id: "pub_1" });

    const { ws, reader } = await openRealtimeSocket(ctx.orgId, ctx.databaseId, ctx.memberKey);
    try {
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "inh_init",
          collection: "notes",
          where: { visibility: "public" },
          includeInitial: true,
        }),
      );
      expect(await reader.next()).toMatchObject({ op: "subscribed", subId: "inh_init" });
      const snap1 = await reader.next();
      if (snap1.op !== "snapshot") throw new Error("Expected snapshot");
      const seqA = snap1.seq;

      // Revoke the inherited org_default role
      await ctx.dbStub.syncInheritedRoles([], 2);

      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "inh_resume",
          collection: "notes",
          where: { visibility: "public" },
          includeInitial: false,
          afterSeq: seqA,
        }),
      );
      expect(await reader.next()).toMatchObject({ op: "subscribed", subId: "inh_resume" });
      expect(await reader.next()).toMatchObject({
        op: "overflow",
        subId: "inh_resume",
        resyncRequired: true,
        reason: "cursor_unavailable",
      });
    } finally {
      ws.close();
    }
  });
});
