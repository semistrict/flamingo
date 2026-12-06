import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { generateKeyPair, SignJWT } from "jose";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { newHttpBatchRpcSession } from "capnweb";
import {
  createId,
  doNames,
  type FlamingoRpcRootApi,
  type LiveQueryServerFrame,
  type TemplateSnapshot,
} from "@flamingo/protocol";
import { PQ_AUTH_SCHEME, verifyAppAuthToken, type BouncerPqPublicKeyEntry } from "@bouncer/client";
import {
  buildProtectedResourceMetadata,
  buildWellKnownBouncerJson,
  getBouncerClient,
} from "../src/bouncer.ts";

const testTextEncoder = new TextEncoder();

function toB64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function createMlDsa65TestKey(kid: string) {
  const seed = new Uint8Array(32);
  crypto.getRandomValues(seed);
  const { publicKey, secretKey } = ml_dsa65.keygen(seed);
  const jwk = {
    kty: "AKP" as const,
    alg: "ML-DSA-65" as const,
    use: "sig" as const,
    kid,
    pub: toB64Url(publicKey),
  };
  return { kid, seed, publicKey, secretKey, jwk };
}

function signMlDsa65TestJwt(
  secretKey: Uint8Array,
  header: { alg?: string; typ?: string; kid: string },
  payload: Record<string, unknown>,
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const fullHeader = { alg: "ML-DSA-65", ...header };
  const fullPayload = { iat: nowSec, exp: nowSec + 3600, ...payload };
  const h = toB64Url(testTextEncoder.encode(JSON.stringify(fullHeader)));
  const p = toB64Url(testTextEncoder.encode(JSON.stringify(fullPayload)));
  const sig = ml_dsa65.sign(testTextEncoder.encode(`${h}.${p}`), secretKey);
  return `${h}.${p}.${toB64Url(sig)}`;
}

const SESSION_TASK_RULES = `function inSession(sessionId) {
  return request.auth != null
    && request.auth.token.flamingo.session != null
    && request.auth.token.flamingo.session.id == sessionId;
}
match /sessions/{sessionId}/tasks/{taskId} {
  allow read, create: if inSession(sessionId);
  allow update: if inSession(sessionId)
    && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['status', 'count']);
}
`;

describe("Flamingo Cloudflare 4-DO + Cap'n Web + R2 + Pages + MCP", () => {
  async function bootstrapTenantAndDb(label: string, opts?: { opsLimit?: number }) {
    const tenantId = createId("tenant");
    const ownerUserId = createId("user");
    const endUserId = createId("user");

    // 1. Initialize TenantDO, UserDO, MemberDOs via native Workers RPC
    const tenantStub = env.ORG_DO.getByName(doNames.org(tenantId));
    await tenantStub.initTenant({ tenantId, name: `Acme ${label}`, opsLimit: opts?.opsLimit ?? 1000 });

    const ownerUserStub = env.USER_DO.getByName(doNames.user(ownerUserId));
    await ownerUserStub.upsertUser({ userId: ownerUserId, displayName: "Alice" });
    await ownerUserStub.linkTenant(tenantId);

    const ownerMemberStub = env.MEMBER_DO.getByName(doNames.member(tenantId, ownerUserId));
    await ownerMemberStub.upsertMember({
      tenantId,
      principalId: ownerUserId,
      principalType: "user",
      roles: ["member"],
      dbGrants: ["*"],
    });

    const endUserMemberStub = env.MEMBER_DO.getByName(doNames.member(tenantId, endUserId));
    await endUserMemberStub.upsertMember({
      tenantId,
      principalId: endUserId,
      principalType: "user",
      roles: ["member"],
      dbGrants: ["*"],
    });

    const ownerKey = await tenantStub.issueApiKey({
      principalId: ownerUserId,
      principalType: "user",
      scopes: ["*"],
    });
    const endUserKey = await tenantStub.issueApiKey({
      principalId: endUserId,
      principalType: "user",
      scopes: ["data:read", "data:write", "assets:write", "sessions:write"],
    });

    // Register a first-class runtime Agent (gets its own MemberDO + OAuth 2.1 client credentials)
    const agentCreds = await tenantStub.registerAgent({
      name: "planner-bot",
      kind: "runtime",
      scopes: ["tenant:read", "data:read", "data:write", "sessions:write", "assets:write", "billing:read"],
    });

    // Owner creates a database -> automatically becomes database-scoped `owner` + `developer`
    const dbMeta = await tenantStub.createDatabase({
      name: `app-${label}`,
      ownerId: ownerUserId,
    });

    return {
      tenantId,
      databaseId: dbMeta.id,
      ownerUserId,
      endUserId,
      ownerKey: ownerKey.apiKey,
      endUserKey: endUserKey.apiKey,
      agentCreds,
    };
  }

  it("supports Cap'n Web promise pipelining, database-scoped developer roles, Security Rules, AgentSessions (0..N humans), and quota accounting", async () => {
    const ctx = await bootstrapTenantAndDb("core");

    // Override global fetch to route through Cloudflare test SELF worker
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      // 1. Database creator (owner/developer) applies Security Rules via Cap'n Web pipelining
      const ownerRoot = newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc");
      const admin = ownerRoot
        .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
        .database(ctx.databaseId)
        .admin();
      const applyRes = await admin.rulesApply({ rules: SESSION_TASK_RULES, indexes: [] });
      expect(applyRes.version).toBe(2);

      // End-user (non-developer) cannot acquire `db.admin()` capability!
      const userRoot = newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc");
      const userDb = userRoot
        .authenticate({ tenantId: ctx.tenantId, token: ctx.endUserKey })
        .database(ctx.databaseId);
      await expect(userDb.admin().rulesGet()).rejects.toThrow("FORBIDDEN_SCOPE");

      // 2. Create a first-class AgentSession with 0 humans initially, then add endUserId
      const sesRoot = newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc");
      const sesDb = sesRoot
        .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
        .database(ctx.databaseId);
      const session = await sesDb.createSession({
        agentId: ctx.agentCreds.agentId,
        participants: [],
        metadata: { mode: "autonomous" },
      });
      expect(session.participants).toEqual([]);

      const addRoot = newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc");
      const updatedSes = await addRoot
        .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
        .database(ctx.databaseId)
        .addSessionParticipant(session.id, ctx.endUserId);
      expect(updatedSes.participants).toEqual([ctx.endUserId]);

      const inSession = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: ctx.endUserKey, sessionId: session.id })
          .database(ctx.databaseId, { sessionId: session.id });
      const outsideSession = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: ctx.endUserKey })
          .database(ctx.databaseId);
      const tasks = `sessions/${session.id}/tasks`;

      // 3. Session participant creates a task; a non-participant request is denied
      const created = await inSession().create(tasks, { title: "Ship Cap'n Web", status: "open", count: 1 });
      expect(created.version).toBe(1);
      await expect(outsideSession().create(tasks, { title: "Nope", status: "open", count: 1 })).rejects.toThrow(
        "RULE_DENIED",
      );

      // 4. Queries: allowed inside the session; outside it the whole query is rejected (rules are not filters)
      const queried = await inSession().query({
        collection: tasks,
        collectionGroup: false,
        where: { status: { $eq: "open" } },
        limit: 25,
        explain: true,
      });
      expect(queried.records.map((r) => r.data.title)).toEqual(["Ship Cap'n Web"]);
      expect(queried.explain?.indexUsed).toBe("idx_entries_col_field(status)");
      expect(queried.explain?.rulesChecked).toBe(1);
      await expect(
        outsideSession().query({ collection: tasks, collectionGroup: false, limit: 25, explain: false }),
      ).rejects.toThrow("denied by rules");

      // 5. Write guard via map diff: only `status` and `count` may change
      await expect(inSession().update(created.path, { title: "Renamed" })).rejects.toThrow("RULE_DENIED");
      const updated = await inSession().update(created.path, { status: "done", count: { $inc: 1 } });
      expect(updated.data).toEqual({ title: "Ship Cap'n Web", status: "done", count: 2 });

      // 6. rules_get returns canonical source plus the JSON AST
      const active = await newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
        .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
        .database(ctx.databaseId)
        .admin()
        .rulesGet();
      expect(active.version).toBe(2);
      expect(active.rules).toBe(SESSION_TASK_RULES);
      expect(active.ast.matches[0]!.segments).toEqual([
        { kind: "literal", value: "sessions" },
        { kind: "wildcard", name: "sessionId" },
        { kind: "literal", value: "tasks" },
        { kind: "wildcard", name: "taskId" },
      ]);
      expect(active.unindexedFields).toEqual([]);

      // 7. rules_test simulates callers against active or draft rules with a rule trace
      const adminRpc = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
          .database(ctx.databaseId)
          .admin();
      const anonymousTest = await adminRpc().rulesTest({ method: "get", path: created.path, auth: null });
      expect(anonymousTest.allowed).toBe(false);
      expect(anonymousTest.bypass).toBe(null);
      expect(anonymousTest.evaluations.map((e) => [e.line, e.result])).toEqual([[7, false]]);
      const participantTest = await adminRpc().rulesTest({
        method: "get",
        path: created.path,
        auth: {
          uid: ctx.endUserId,
          session: { id: session.id, agentId: ctx.agentCreds.agentId, participants: [ctx.endUserId] },
        },
      });
      expect(participantTest.allowed).toBe(true);
      const ownerTest = await adminRpc().rulesTest({ method: "delete", path: created.path });
      expect(ownerTest).toEqual({ allowed: true, bypass: "developer", evaluations: [], diagnostics: [] });

      // 8. Invalid rules: rules_plan reports positioned diagnostics, rules_apply rejects with INVALID_RULES
      const badRules = "match /things/{id} {\n  allow read: if nope;\n}";
      const plan = await adminRpc().rulesPlan({ rules: badRules });
      expect(plan).toEqual({
        valid: false,
        diagnostics: [{ message: "Unknown variable 'nope'", line: 2, column: 18 }],
        indexCount: 0,
        unindexedFieldCount: 0,
      });
      await expect(adminRpc().rulesApply({ rules: badRules })).rejects.toThrow("INVALID_RULES");

      // 9. Flush usage outbox from DatabaseDO -> TenantDO and verify billing ledger
      const dbStub = env.DATABASE_DO.getByName(doNames.database(ctx.tenantId, ctx.databaseId));
      const flushed = await dbStub.flushUsageOutbox();
      expect(flushed.flushed).toBeGreaterThan(0);

      const tenantStub = env.ORG_DO.getByName(doNames.org(ctx.tenantId));
      const report = await tenantStub.getUsageReport({ databaseId: ctx.databaseId });
      expect(report.totals["op.write"]).toBeGreaterThanOrEqual(1);
      expect(report.totals["op.read"]).toBeGreaterThanOrEqual(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("serves LiveQuery listeners only when every matching document satisfies `allow list`", async () => {
    const ctx = await bootstrapTenantAndDb("live-rules");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    try {
      const owner = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
          .database(ctx.databaseId);
      await owner().admin().rulesApply({
        rules: `match /notes/{noteId} {
  allow read: if resource.data.owner == request.auth.uid;
}`,
      });
      const mine = await owner().create("notes", { owner: ctx.endUserId, text: "mine" });
      await owner().create("notes", { owner: ctx.ownerUserId, text: "not mine" });

      const wsRes = await SELF.fetch(
        `https://flamingo.test/v1/tenants/${ctx.tenantId}/dbs/${ctx.databaseId}/realtime`,
        { headers: { Upgrade: "websocket", Authorization: `Bearer ${ctx.endUserKey}` } },
      );
      expect(wsRes.status).toBe(101);
      const ws = wsRes.webSocket!;
      ws.accept();
      const received: LiveQueryServerFrame[] = [];
      ws.addEventListener("message", (evt) => received.push(JSON.parse(String(evt.data)) as LiveQueryServerFrame));
      /** Resolve with the `n`-th frame (1-based) once it has arrived. */
      const frameAt = (n: number) =>
        new Promise<LiveQueryServerFrame>((resolve, reject) => {
          const deadline = Date.now() + 3000;
          const poll = () => {
            if (received.length >= n) resolve(received[n - 1]!);
            else if (Date.now() > deadline) reject(new Error(`Timed out waiting for WS frame #${n} (got ${received.length})`));
            else setTimeout(poll, 10);
          };
          poll();
        });

      // Unconstrained listener matches a document the caller cannot read -> rejected, never registered
      ws.send(JSON.stringify({ op: "subscribe", subId: "all", collection: "notes", collectionGroup: false, includeInitial: true }));
      const denied = await frameAt(1);
      expect(denied.op === "error" && [denied.subId, denied.code]).toEqual(["all", "RULE_DENIED"]);

      // Constrained listener satisfies the rule for every match
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "mine",
          collection: "notes",
          collectionGroup: false,
          where: { owner: { $eq: ctx.endUserId } },
          includeInitial: true,
        }),
      );
      expect((await frameAt(2)).op).toBe("subscribed");
      const snapshot = await frameAt(3);
      expect(snapshot.op === "snapshot" && snapshot.records.map((r) => r.data.text)).toEqual(["mine"]);

      // Re-assigning the note away from the subscriber makes it `leave` with the last image they
      // could read — never the now-private new contents.
      await owner().update(mine.path, { owner: ctx.ownerUserId, text: "now private" });
      const leave = await frameAt(4);
      expect(leave.op === "event" && [leave.event, leave.record.data.text, "previous" in leave]).toEqual([
        "leave",
        "mine",
        false,
      ]);
      ws.close();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("stops delivering session-room LiveQuery events to a participant removed after subscribing", async () => {
    const ctx = await bootstrapTenantAndDb("live-session");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    try {
      const owner = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
          .database(ctx.databaseId);
      await owner().admin().rulesApply({
        rules: `match /rooms/{sessionId}/messages/{messageId} {
  allow read: if request.auth.token.flamingo.session != null
              && request.auth.token.flamingo.session.id == sessionId;
}`,
      });
      const session = await owner().createSession({
        agentId: ctx.agentCreds.agentId,
        participants: [ctx.endUserId],
        metadata: {},
      });
      const room = `rooms/${session.id}/messages`;

      const wsRes = await SELF.fetch(
        `https://flamingo.test/v1/tenants/${ctx.tenantId}/dbs/${ctx.databaseId}/realtime`,
        {
          headers: {
            Upgrade: "websocket",
            Authorization: `Bearer ${ctx.endUserKey}`,
            "X-Flamingo-Session": session.id,
          },
        },
      );
      expect(wsRes.status).toBe(101);
      const ws = wsRes.webSocket!;
      ws.accept();
      const received: LiveQueryServerFrame[] = [];
      ws.addEventListener("message", (evt) => received.push(JSON.parse(String(evt.data)) as LiveQueryServerFrame));
      const frameAt = (n: number) =>
        new Promise<LiveQueryServerFrame>((resolve, reject) => {
          const deadline = Date.now() + 3000;
          const poll = () => {
            if (received.length >= n) resolve(received[n - 1]!);
            else if (Date.now() > deadline) reject(new Error(`Timed out waiting for WS frame #${n} (got ${received.length})`));
            else setTimeout(poll, 10);
          };
          poll();
        });

      ws.send(JSON.stringify({ op: "subscribe", subId: "room", collection: room, collectionGroup: false }));
      expect((await frameAt(1)).op).toBe("subscribed");

      await owner().create(room, { text: "hello" });
      const event = await frameAt(2);
      expect(event.op === "event" && [event.event, event.record.data.text]).toEqual(["create", "hello"]);

      await owner().removeSessionParticipant(session.id, ctx.endUserId);
      await owner().create(room, { text: "after removal" });
      // Frames are delivered in order, so a pong right after proves no event was sent for the second message.
      ws.send(JSON.stringify({ op: "ping" }));
      expect((await frameAt(3)).op).toBe("pong");
      // Subscribing again (with a fresh snapshot) is checked against the session as it is now.
      ws.send(JSON.stringify({ op: "subscribe", subId: "again", collection: room, collectionGroup: false, includeInitial: true }));
      const again = await frameAt(4);
      expect(again.op === "error" && again.code).toBe("RULE_DENIED");
      ws.close();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("re-checks each listener's own query and current roles for every LiveQuery event", async () => {
    const ctx = await bootstrapTenantAndDb("live-recheck");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    try {
      const owner = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
          .database(ctx.databaseId);
      await owner().admin().rulesApply({
        rules: `match /posts/{postId} {
  allow list: if resource.data.public == true || request.query.limit <= 10;
}`,
      });

      const connect = async () => {
        const res = await SELF.fetch(`https://flamingo.test/v1/tenants/${ctx.tenantId}/dbs/${ctx.databaseId}/realtime`, {
          headers: { Upgrade: "websocket", Authorization: `Bearer ${ctx.endUserKey}` },
        });
        const ws = res.webSocket!;
        ws.accept();
        const received: LiveQueryServerFrame[] = [];
        ws.addEventListener("message", (evt) => received.push(JSON.parse(String(evt.data)) as LiveQueryServerFrame));
        const frameAt = (n: number) =>
          new Promise<LiveQueryServerFrame>((resolve, reject) => {
            const deadline = Date.now() + 3000;
            const poll = () => {
              if (received.length >= n) resolve(received[n - 1]!);
              else if (Date.now() > deadline) reject(new Error(`Timed out waiting for WS frame #${n} (got ${received.length})`));
              else setTimeout(poll, 10);
            };
            poll();
          });
        return { ws, frameAt };
      };

      // Same collection and filter, different limits: each listener is checked with its own request.query.
      const small = await connect();
      const large = await connect();
      small.ws.send(JSON.stringify({ op: "subscribe", subId: "s", collection: "posts", limit: 5 }));
      large.ws.send(JSON.stringify({ op: "subscribe", subId: "l", collection: "posts", limit: 50 }));
      expect((await small.frameAt(1)).op).toBe("subscribed");
      expect((await large.frameAt(1)).op).toBe("subscribed");
      await owner().create("posts", { public: false, title: "draft" });
      const smallEvent = await small.frameAt(2);
      expect(smallEvent.op === "event" && smallEvent.record.data.title).toBe("draft");
      large.ws.send(JSON.stringify({ op: "ping" }));
      expect((await large.frameAt(2)).op).toBe("pong");

      // A developer role taken away stops bypassing the rules on an already-open socket.
      await owner().admin().setRole(ctx.endUserId, ["developer"]);
      const dev = await connect();
      dev.ws.send(JSON.stringify({ op: "subscribe", subId: "d", collection: "posts", limit: 50 }));
      expect((await dev.frameAt(1)).op).toBe("subscribed");
      await owner().admin().setRole(ctx.endUserId, []);
      await owner().create("posts", { public: false, title: "secret" });
      dev.ws.send(JSON.stringify({ op: "ping" }));
      expect((await dev.frameAt(2)).op).toBe("pong");
      for (const c of [small, large, dev]) c.ws.close();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("answers queries from complete candidate sets and literal subtree prefixes; simulations are for developers", async () => {
    const ctx = await bootstrapTenantAndDb("query-candidates");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    try {
      const db = (key: string) =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: key })
          .database(ctx.databaseId);
      const owner = () => db(ctx.ownerKey);
      await owner().create("items", { done: true, label: "a" }, { id: "i1" });
      await owner().create("items", { done: false, label: "b" }, { id: "i2" });
      const paths = async (where: Record<string, unknown>) =>
        (await owner().query({ collection: "items", collectionGroup: false, where, limit: 10, explain: false })).records
          .map((r) => r.path)
          .sort();

      // System fields and booleans are matched for real, not through the data index.
      expect(await paths({ ownerId: ctx.ownerUserId })).toEqual(["items/i1", "items/i2"]);
      expect(await paths({ done: true })).toEqual(["items/i1"]);

      // Subtree prefixes are literal: `_` is not a wildcard and case matters.
      await owner().create("a_b/x/notes", { n: 1 }, { id: "n1" });
      await owner().create("aXb/x/notes", { n: 2 }, { id: "n2" });
      await owner().create("A_B/x/notes", { n: 3 }, { id: "n3" });
      const subtree = await owner().query({ collection: "a_b", collectionGroup: false, recursive: true, limit: 10, explain: false });
      expect(subtree.records.map((r) => r.path)).toEqual(["a_b/x/notes/n1"]);

      // Simulations read real documents as any caller: owners and developers only.
      await expect(
        Promise.resolve(db(ctx.endUserKey).admin().rulesTest({ method: "get", path: "items/i1" })),
      ).rejects.toThrow("FORBIDDEN_SCOPE");
      expect((await owner().admin().rulesTest({ method: "get", path: "items/i1" })).allowed).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("copies template databases (rules, settings, documents, R2 assets) into new databases owned by the caller", async () => {
    const source = await bootstrapTenantAndDb("template-source");
    // Each database leases its org's ops; leave room for a second database in this org.
    const other = await bootstrapTenantAndDb("template-other", { opsLimit: 20_000 });
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    const rpc = (tenantId: string, token: string) =>
      newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc").authenticate({ tenantId, token });

    try {
      // 1. Build the template: rules + index settings, nested documents with a $ref, and an R2 asset page.
      const uploadRes = await SELF.fetch(
        `https://flamingo.test/v1/tenants/${source.tenantId}/dbs/${source.databaseId}/assets/upload?filename=app.js`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${source.ownerKey}`, "Content-Type": "application/javascript" },
          body: new TextEncoder().encode("console.log('board ui');"),
        },
      );
      const { assetId } = (await uploadRes.json()) as { assetId: string };
      const boardRules = `match /{document=**} {
  allow read: if request.auth.token.flamingo.org_member == true;
}

match /channels/{channelId}/threads/{threadId} {
  allow create, update: if request.auth.token.flamingo.org_member == true;
}
`;
      const sourceDb = () => rpc(source.tenantId, source.ownerKey).database(source.databaseId);
      await sourceDb().admin().rulesApply({
        rules: boardRules,
        unindexedFields: [{ match: "channels/{channelId}/threads/{threadId}", fields: ["body"] }],
      });
      // A reference to the template database itself becomes a reference to each copy.
      await sourceDb().create("channels", { title: "Dev", home: { $dbRef: source.databaseId, path: "channels/dev" } }, { id: "dev" });
      await sourceDb().create("channels/dev/threads", { title: "Set up CI", status: "ready", labels: ["kind=chore"] }, { id: "t_1" });
      await sourceDb().create(
        "channels/dev/threads",
        { title: "Ship it", status: "blocked", dependsOn: [{ $ref: "channels/dev/threads/t_1" }] },
        { id: "t_2" },
      );
      await sourceDb().create("flamingo:pages", { route: "/app.js", contentType: "application/javascript", asset: { $asset: assetId } }, { id: "pg_app" });

      // 2. Share it with the organization (owners/developers only).
      await expect(
        Promise.resolve(
          rpc(source.tenantId, source.endUserKey).database(source.databaseId).admin().templateSet({ title: "Agent Board" }),
        ),
      ).rejects.toThrow("FORBIDDEN_SCOPE");
      const shared = await sourceDb().admin().templateSet({ title: "Agent Board", description: "Channels, threads and a live UI." });
      expect(shared).toMatchObject({ orgId: source.tenantId, databaseId: source.databaseId, visibility: "org" });
      const templateRef = `${source.tenantId}/${source.databaseId}`;
      expect((await rpc(source.tenantId, source.endUserKey).listTemplates()).map((t) => t.title)).toEqual(["Agent Board"]);

      // 3. Org templates are invisible to other organizations.
      await expect(
        Promise.resolve(rpc(other.tenantId, other.endUserKey).createDatabase({ name: "copy", template: templateRef })),
      ).rejects.toThrow("NOT_FOUND");

      // 4. Published publicly, anyone signed in can copy it into their own organization.
      await env.ORG_DO.getByName(doNames.org(source.tenantId)).setDatabaseTemplate(source.databaseId, {
        title: "Agent Board",
        description: "Channels, threads and a live UI.",
        visibility: "public",
      });
      const copy = await rpc(other.tenantId, other.endUserKey).createDatabase({ name: "my-board", template: templateRef });
      expect(copy).toMatchObject({ tenantId: other.tenantId, name: "my-board", ownerId: other.endUserId });
      const homeRef = (await rpc(other.tenantId, other.endUserKey).database(copy.id).get("channels/dev"))!.data.home;
      expect(homeRef).toMatchObject({ $dbRef: copy.id, tenantId: other.tenantId, path: "channels/dev" });

      // Retrying with an existing id returns that database untouched (never deletes or overwrites it).
      const retried = await rpc(other.tenantId, other.endUserKey).createDatabase({ template: templateRef, id: copy.id });
      expect(retried).toMatchObject({ id: copy.id, name: "my-board" });
      expect((await rpc(other.tenantId, other.endUserKey).database(copy.id).get("channels/dev"))?.data.title).toBe("Dev");

      // The copy belongs to the caller (owner role), with the template's rules, settings and documents.
      const copyDb = () => rpc(other.tenantId, other.endUserKey).database(copy.id);
      const active = await copyDb().admin().rulesGet();
      expect([active.rules, active.unindexedFields]).toEqual([
        boardRules,
        [{ match: "channels/{channelId}/threads/{threadId}", fields: ["body"] }],
      ]);
      const threads = await copyDb().query({ collection: "channels/dev/threads", collectionGroup: false, limit: 10, explain: false });
      expect(threads.records.map((r) => [r.path, r.data.status, r.ownerId])).toEqual([
        ["channels/dev/threads/t_1", "ready", other.endUserId],
        ["channels/dev/threads/t_2", "blocked", other.endUserId],
      ]);
      expect(threads.records[1]!.data.dependsOn).toEqual([{ $ref: "channels/dev/threads/t_1" }]);

      // The R2 asset was copied under the new database: served by the copy's hosted site.
      const jsRes = await SELF.fetch(`https://flamingo.test/sites/${other.tenantId}/${copy.id}/app.js`, {
        headers: { Authorization: `Bearer ${other.endUserKey}` },
      });
      expect([jsRes.status, await jsRes.text()]).toEqual([200, "console.log('board ui');"]);

      // The template itself is untouched.
      const original = await sourceDb().query({ collection: "channels/dev/threads", collectionGroup: false, limit: 10, explain: false });
      expect(original.records.map((r) => r.ownerId)).toEqual([source.ownerUserId, source.ownerUserId]);

      // While a copy is still importing, its id is neither reported as ready nor removable by another attempt.
      const otherOrg = env.ORG_DO.getByName(doNames.org(other.tenantId));
      const importing = await otherOrg.provisionDatabase({ name: "importing", ownerId: other.endUserId, importToken: "tok_1" });
      await expect(
        Promise.resolve(rpc(other.tenantId, other.endUserKey).createDatabase({ template: templateRef, id: importing.database.id })),
      ).rejects.toThrow("still being copied from a template");
      // Nobody else can write to it meanwhile (a failed copy would take those writes with it).
      await expect(
        Promise.resolve(rpc(other.tenantId, other.endUserKey).database(importing.database.id).create("notes", { n: 1 })),
      ).rejects.toThrow("still being copied from a template");
      await otherOrg.abortImport(importing.database.id, "tok_other");
      expect(await otherOrg.getDatabaseMeta(importing.database.id)).not.toBeNull();
      await otherOrg.finishImport(importing.database.id, "tok_1");
      await otherOrg.abortImport(importing.database.id, "tok_1");
      expect(await otherOrg.getDatabaseMeta(importing.database.id)).not.toBeNull();
      // A failed copy is cancelled at the database first, then removed.
      const failed = await otherOrg.provisionDatabase({ name: "failed", ownerId: other.endUserId, importToken: "tok_2" });
      await otherOrg.abortImport(failed.database.id, "tok_2");
      expect(await otherOrg.getDatabaseMeta(failed.database.id)).toBeNull();

      // Templates are self-contained: a reference to another database blocks copying (nothing is created).
      const elsewhere = await rpc(source.tenantId, source.ownerKey).createDatabase({ name: "elsewhere" });
      await sourceDb().create("channels", { title: "Ops", report: { $dbRef: elsewhere.id } }, { id: "ops" });
      const countBefore = (await rpc(other.tenantId, other.endUserKey).overview()).databases.length;
      await expect(
        Promise.resolve(rpc(other.tenantId, other.endUserKey).createDatabase({ template: templateRef })),
      ).rejects.toThrow("Templates cannot reference other databases");
      expect((await rpc(other.tenantId, other.endUserKey).overview()).databases.length).toBe(countBefore);
      await sourceDb().delete("channels/ops");

      // Developers editing a public template keep it public (only superadmins change visibility).
      const edited = await sourceDb().admin().templateSet({ title: "Agent Board v2", description: "Now with reviews." });
      expect(edited).toMatchObject({ title: "Agent Board v2", visibility: "public" });
      expect(await rpc(source.tenantId, source.endUserKey).listTemplates()).toMatchObject([
        { title: "Agent Board v2", visibility: "public" },
      ]);

      // 5. One-click links send signed-out visitors through sign-in first.
      const useRes = await SELF.fetch(`https://flamingo.test/templates/${encodeURIComponent(templateRef)}/use`, {
        redirect: "manual",
      });
      expect(useRes.status).toBe(302);
      expect(useRes.headers.get("Location")).toBe(
        `https://flamingo.test/auth/login?return_to=${encodeURIComponent(`/templates/${encodeURIComponent(templateRef)}/use`)}`,
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("serves `flamingo:pages` as a shell framing the site in a cookie-less, network-less sandbox", async () => {
    const ctx = await bootstrapTenantAndDb("site");

    // 1. Upload a small JS bundle (<1 MiB) via binary proxy endpoint straight to R2
    const jsBytes = new TextEncoder().encode("console.log('hello from flamingo:pages');");
    const uploadRes = await SELF.fetch(
      `https://flamingo.test/v1/tenants/${ctx.tenantId}/dbs/${ctx.databaseId}/assets/upload?filename=app.js`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ctx.ownerKey}`,
          "Content-Type": "application/javascript",
        },
        body: jsBytes,
      },
    );
    expect(uploadRes.status).toBe(201);
    const { assetId } = (await uploadRes.json()) as { assetId: string };
    expect(assetId.startsWith("ast_")).toBe(true);

    // 2. Owner writes index.html (inline) and /app.js (R2 $asset) into `flamingo:pages`
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const root = newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc");
      const db = root
        .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
        .database(ctx.databaseId);

      // Pipeline both page writes inside ONE single Cap'n Web HTTP batch round-trip!
      await Promise.all([
        db.create("flamingo:pages", {
          route: "/",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><h1>Flamingo Site</h1><script src='./app.js'></script>",
        }),
        db.create("flamingo:pages", {
          route: "/app.js",
          contentType: "application/javascript; charset=utf-8",
          asset: { $asset: assetId },
        }),
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }

    // 3. Hosted site is PRIVATE to org members by default: anonymous gets 403, org member gets 200!
    const siteUrl = `https://flamingo.test/sites/${ctx.tenantId}/${ctx.databaseId}/`;
    expect((await SELF.fetch(siteUrl)).status).toBe(403);

    // 4. Members get the shell: Flamingo's own page (session holder), framing the site in a sandbox.
    const authHeaders = { Authorization: `Bearer ${ctx.endUserKey}` };
    const shellRes = await SELF.fetch(siteUrl, { headers: authHeaders });
    expect(shellRes.status).toBe(200);
    expect(shellRes.headers.get("Cache-Control")).toBe("no-store");
    expect(shellRes.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(shellRes.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' wss://flamingo.test; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
    );
    const shellHtml = await shellRes.text();
    // No way out of the frame: no same-origin, popups, top navigation or downloads.
    expect(shellHtml).toContain('sandbox="allow-scripts allow-forms allow-modals"');
    // The shell script is versioned by content (so a shell page never runs an older script).
    const shellScript = /<script src="(\/__flamingo\/shell\.js\?v=[0-9a-z]+)" defer><\/script>/.exec(shellHtml)![1]!;
    const config = JSON.parse(/<script type="application\/json" id="flamingo-shell-config">(.*?)<\/script>/.exec(shellHtml)![1]!) as {
      databaseName: string;
      viewer: { uid: string | null; principalType: string };
      chrome: boolean;
      siteBase: string;
      sandboxBase: string;
      apiBase: string;
      realtimeUrl: string;
    };
    expect(config).toMatchObject({
      databaseName: "app-site",
      viewer: { uid: ctx.endUserId, principalType: "user" },
      chrome: true,
      siteBase: `/sites/${ctx.tenantId}/${ctx.databaseId}`,
      apiBase: `/v1/tenants/${ctx.tenantId}/dbs/${ctx.databaseId}`,
      realtimeUrl: `wss://flamingo.test/v1/tenants/${ctx.tenantId}/dbs/${ctx.databaseId}/realtime`,
    });
    expect(config.sandboxBase).toMatch(/^\/sandbox\/[\w-]+\.[\w-]+$/);
    // The shell script loads the frame (adding the URL fragment, which the server never sees).
    expect(shellHtml).toContain(`data-src="${config.sandboxBase}/"`);

    // 5. The site itself: no cookies needed (the sandbox token is the capability), opaque-origin
    //    sandbox with no network access, and a bootstrap script ahead of the page's own scripts.
    const pageRes = await SELF.fetch(`https://flamingo.test${config.sandboxBase}/`);
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(pageRes.headers.get("Cache-Control")).toBe("private, no-store");
    expect(pageRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const sandboxCsp = pageRes.headers.get("Content-Security-Policy")!;
    expect(sandboxCsp).toMatch(/^sandbox allow-scripts allow-forms allow-modals; /);
    expect(sandboxCsp).toContain("connect-src 'none'");
    expect(sandboxCsp).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:");
    const pageHtml = await pageRes.text();
    expect(pageHtml.startsWith("<!doctype html><script>")).toBe(true);
    expect(pageHtml).toContain('const SITE_BASE = "/sites/');
    expect(pageHtml).toContain(`const SANDBOX_BASE = "${config.sandboxBase}";`);
    expect(pageHtml).toContain("flamingo:location");
    expect(pageHtml).toContain("flamingo:open-link");
    expect(pageHtml.endsWith("<h1>Flamingo Site</h1><script src='./app.js'></script>")).toBe(true);

    // The sandbox URL re-checks the viewer on every request: losing access to the database ends it.
    const endUserMember = env.MEMBER_DO.getByName(doNames.member(ctx.tenantId, ctx.endUserId));
    await endUserMember.upsertMember({ tenantId: ctx.tenantId, principalId: ctx.endUserId, principalType: "user", roles: ["member"], dbGrants: ["db_other"] });
    expect((await SELF.fetch(`https://flamingo.test${config.sandboxBase}/`)).status).toBe(403);
    await endUserMember.upsertMember({ tenantId: ctx.tenantId, principalId: ctx.endUserId, principalType: "user", roles: ["member"], dbGrants: ["*"] });

    const jsRes = await SELF.fetch(`https://flamingo.test${config.sandboxBase}/app.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("Content-Type")).toBe("application/javascript; charset=utf-8");
    expect(jsRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await jsRes.text()).toBe("console.log('hello from flamingo:pages');");

    // Opening a site file through the shell URL redirects into the sandbox.
    const shellJsRes = await SELF.fetch(`${siteUrl}app.js`, { headers: authHeaders, redirect: "manual" });
    expect(shellJsRes.status).toBe(302);
    expect(shellJsRes.headers.get("Location")).toMatch(/^\/sandbox\/[\w-]+\.[\w-]+\/app\.js$/);

    // A forged or expired sandbox token asks the shell to reload (and mint a fresh one).
    const forgedRes = await SELF.fetch(`https://flamingo.test/sandbox/AAAA.BBBB/`);
    expect(forgedRes.status).toBe(403);
    expect(await forgedRes.text()).toContain("flamingo:sandbox-expired");

    // 6. Browser bundles: the shell script and the page SDK (loadable as modules from Origin: null).
    const clientRes = await SELF.fetch("https://flamingo.test/__flamingo/client.js");
    expect(clientRes.status).toBe(200);
    expect(clientRes.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(clientRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await clientRes.text()).toContain("createSiteClient");
    const shellJs = await SELF.fetch(`https://flamingo.test${shellScript}`);
    expect(shellJs.status).toBe(200);
    expect(shellJs.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(await shellJs.text()).toContain("flamingo-shell-config");
  });

  it("proxies /npm packages from the jsDelivr npm CDN for sandboxed pages", async () => {
    const requested: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (reqUrl.startsWith("https://cdn.jsdelivr.net/")) {
        requested.push(reqUrl);
        return new Response('import{options as R}from"/npm/preact@10.24.3/+esm";export{R};', {
          headers: {
            "Content-Type": "application/javascript; charset=utf-8",
            "Cache-Control": "public, max-age=31536000, immutable",
            "Set-Cookie": "tracking=1",
          },
        });
      }
      return origFetch(input, init);
    }) as typeof fetch;
    try {
      const res = await SELF.fetch("https://flamingo.test/npm/preact@10.24.3/hooks/+esm?ignored=1");
      expect(res.status).toBe(200);
      expect(requested).toEqual(["https://cdn.jsdelivr.net/npm/preact@10.24.3/hooks/+esm"]);
      expect(res.headers.get("Content-Type")).toBe("application/javascript; charset=utf-8");
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      // Package files opened as documents (SVG, HTML) are sandboxed, never run as Flamingo.
      expect(res.headers.get("Content-Security-Policy")).toBe(
        "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
      );
      expect(res.headers.get("Set-Cookie")).toBeNull();
      expect(await res.text()).toBe('import{options as R}from"/npm/preact@10.24.3/+esm";export{R};');

      const scoped = await SELF.fetch("https://flamingo.test/npm/@preact/signals@1.3.0/+esm");
      expect(scoped.status).toBe(200);
      expect(requested.at(-1)).toBe("https://cdn.jsdelivr.net/npm/@preact/signals@1.3.0/+esm");

      const bad = await SELF.fetch("https://flamingo.test/npm/preact@10/..%2F..%2Fsecret");
      expect(bad.status).toBe(400);
      expect(await bad.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });
      expect(requested.length).toBe(2);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("proxies Google Fonts stylesheets and font files for sandboxed pages", async () => {
    const requested: Array<{ url: string; userAgent: string | null }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (reqUrl.startsWith("https://fonts.googleapis.com/")) {
        requested.push({ url: reqUrl, userAgent: new Headers(init?.headers).get("User-Agent") });
        return new Response(
          "@font-face { font-family: 'Inter'; src: url(https://fonts.gstatic.com/s/inter/v18/UcC.woff2) format('woff2'); }",
          { headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "private, max-age=86400", "Set-Cookie": "NID=1" } },
        );
      }
      if (reqUrl.startsWith("https://fonts.gstatic.com/")) {
        requested.push({ url: reqUrl, userAgent: new Headers(init?.headers).get("User-Agent") });
        return new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32]), {
          headers: { "Content-Type": "font/woff2", "Cache-Control": "public, max-age=31536000" },
        });
      }
      return origFetch(input, init);
    }) as typeof fetch;
    try {
      const css = await SELF.fetch("https://flamingo.test/fonts/css2?family=Inter:wght@400;700&display=swap", {
        headers: { "User-Agent": "Viewer/1.0" },
      });
      expect(css.status).toBe(200);
      expect(requested[0]!.url).toBe("https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap");
      // One fixed browser User-Agent (WOFF2 subsets), never the viewer's: the edge cache is shared.
      expect(requested[0]!.userAgent).toMatch(/Chrome\//);
      expect(css.headers.get("Content-Type")).toBe("text/css; charset=utf-8");
      expect(css.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(css.headers.get("Content-Security-Policy")).toBe(
        "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
      );
      expect(css.headers.get("Set-Cookie")).toBeNull();
      expect(await css.text()).toBe(
        "@font-face { font-family: 'Inter'; src: url(/fonts/s/inter/v18/UcC.woff2) format('woff2'); }",
      );

      const font = await SELF.fetch("https://flamingo.test/fonts/s/inter/v18/UcC.woff2");
      expect(font.status).toBe(200);
      expect(requested[1]!.url).toBe("https://fonts.gstatic.com/s/inter/v18/UcC.woff2");
      expect(font.headers.get("Content-Type")).toBe("font/woff2");
      expect(font.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(new Uint8Array(await font.arrayBuffer())).toEqual(new Uint8Array([0x77, 0x4f, 0x46, 0x32]));

      const kit = await SELF.fetch("https://flamingo.test/fonts/l/font?kit=abc&skey=def&v=v18");
      expect(kit.status).toBe(200);
      expect(requested[2]!.url).toBe("https://fonts.gstatic.com/l/font?kit=abc&skey=def&v=v18");

      for (const bad of ["/fonts/s/inter/..%2F..%2Fsecret", "/fonts/css2", "/fonts/webfonts?family=x"]) {
        const res = await SELF.fetch(`https://flamingo.test${bad}`);
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });
      }
      expect(requested.length).toBe(3);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("installs outside APIs with write-only $secret credentials and proxies calls (static keys, OAuth connect + refresh)", async () => {
    const ctx = await bootstrapTenantAndDb("apis");
    const base = `https://flamingo.test/v1/tenants/${ctx.tenantId}/dbs/${ctx.databaseId}`;
    const upstream: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
    const tokenRequests: URLSearchParams[] = [];
    let nextToken = { access_token: "gho_token1", refresh_token: "ghr_1", expires_in: 30, scope: "repo" };
    let tokenRedirect = false;
    let duringRefresh: (() => Promise<unknown>) | null = null;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.url.startsWith("https://flamingo.test/")) return SELF.fetch(req);
      if (req.url === "https://github.com/login/oauth/access_token") {
        tokenRequests.push(new URLSearchParams(await req.text()));
        if (tokenRedirect) return new Response(null, { status: 307, headers: { Location: "https://evil.example/token" } });
        if (duringRefresh && tokenRequests.at(-1)!.get("grant_type") === "refresh_token") {
          const action = duringRefresh;
          duringRefresh = null;
          await action();
        }
        return Response.json(nextToken);
      }
      if (req.url.startsWith("https://api.example.com/") || req.url.startsWith("https://api.github.com/")) {
        upstream.push({
          url: req.url,
          method: req.method,
          headers: Object.fromEntries(req.headers),
          body: req.method === "GET" ? "" : await req.text(),
        });
        return Response.json(
          { ok: true },
          { headers: { "Set-Cookie": "upstream=1", "X-Upstream": "yes", "Clear-Site-Data": '"cookies"', "Strict-Transport-Security": "max-age=1" } },
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const db = (token: string) =>
      newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
        .authenticate({ tenantId: ctx.tenantId, token })
        .database(ctx.databaseId);
    const proxy = (token: string | null, path: string, init: RequestInit = {}) =>
      SELF.fetch(`${base}/apis/proxy/${path}`, {
        ...init,
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers as Record<string, string>) },
      });

    try {
      // 1. `$secret` fields: encrypted on write, every read shows only a marker with a hint.
      const settings = await db(ctx.ownerKey).create("settings", { apiKey: { $secret: "sk_live_abcd1234" }, plan: "pro" });
      const marker = settings.data.apiKey as { $secret: true; hint: string; setAt: string };
      expect(marker).toEqual({ $secret: true, hint: "…1234", setAt: expect.any(String) });
      expect((await db(ctx.ownerKey).get(settings.path))!.data.apiKey).toEqual(marker);
      expect(JSON.stringify((await db(ctx.ownerKey).query({ collection: "settings", collectionGroup: false, recursive: false, limit: 10, explain: false })).records)).not.toContain("sk_live");
      // Writing a record back unchanged keeps the stored secret; a marker elsewhere is rejected.
      const roundTrip = await db(ctx.ownerKey).update(settings.path, { ...settings.data, plan: "team" });
      expect(roundTrip.data.apiKey).toEqual(marker);
      await expect(db(ctx.ownerKey).update(settings.path, { other: { $secret: true } })).rejects.toThrow(
        "No secret is stored at 'other'",
      );

      // 2. Only database owners/developers install APIs; documents are validated.
      const exampleApi = {
        name: "Example",
        hosts: ["api.example.com"],
        paths: ["/v1/"],
        methods: ["GET", "POST"],
        auth: {
          type: "headers",
          headers: { Authorization: { $secret: "Bearer ex_secret_9999" } },
          query: { key: { $secret: "q_secret_7777" } },
        },
      };
      await expect(db(ctx.endUserKey).create("flamingo:apis", exampleApi, { id: "example" })).rejects.toThrow(
        "Only a database owner/developer can install outside APIs (flamingo:apis).",
      );
      await expect(db(ctx.ownerKey).create("flamingo:apis", { auth: { type: "none" } }, { id: "bad" })).rejects.toThrow(
        "Invalid flamingo:apis document: hosts:",
      );
      const installed = await db(ctx.ownerKey).create("flamingo:apis", exampleApi, { id: "example" });
      expect(installed.data.auth).toEqual({
        type: "headers",
        headers: { Authorization: { $secret: true, hint: "…9999", setAt: expect.any(String) } },
        query: { key: { $secret: true, hint: "…7777", setAt: expect.any(String) } },
      });
      await expect(
        db(ctx.ownerKey).create("flamingo:apis", { hosts: ["api.example.com"], auth: { type: "none" } }, { id: "dupe" }),
      ).rejects.toThrow("Host 'api.example.com' is already served by outside API 'example'");

      // 3. The proxy adds the credential, drops cookies and Flamingo auth, and strips Set-Cookie.
      const res = await proxy(ctx.ownerKey, "api.example.com/v1/items?x=1", {
        headers: { Cookie: "flg_session=abc", "X-Custom": "kept" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("Set-Cookie")).toBeNull();
      expect(res.headers.get("Clear-Site-Data")).toBeNull();
      expect(res.headers.get("Strict-Transport-Security")).toBeNull();
      expect(res.headers.get("X-Upstream")).toBe("yes");
      expect(await res.json()).toEqual({ ok: true });
      expect(upstream.at(-1)).toMatchObject({
        url: "https://api.example.com/v1/items?x=1&key=q_secret_7777",
        method: "GET",
        headers: { authorization: "Bearer ex_secret_9999", "x-custom": "kept" },
      });
      expect(upstream.at(-1)!.headers.cookie).toBeUndefined();

      const post = await proxy(ctx.ownerKey, "api.example.com/v1/items", {
        method: "POST",
        body: '{"a":1}',
        headers: { "X-HTTP-Method-Override": "DELETE", "X-Original-URL": "/admin" },
      });
      expect(post.status).toBe(200);
      expect(upstream.at(-1)).toMatchObject({ method: "POST", body: '{"a":1}' });
      // Method/URL overrides would bypass the methods/paths allowlists: never forwarded.
      expect(upstream.at(-1)!.headers["x-http-method-override"]).toBeUndefined();
      expect(upstream.at(-1)!.headers["x-original-url"]).toBeUndefined();

      // Bearer callers need data:write to call APIs.
      const readOnlyKey = (
        await env.ORG_DO.getByName(doNames.org(ctx.tenantId)).issueApiKey({
          principalId: ctx.ownerUserId,
          principalType: "user",
          scopes: ["data:read"],
        })
      ).apiKey;
      const readOnly = await proxy(readOnlyKey, "api.example.com/v1/items");
      expect(readOnly.status).toBe(403);
      expect(await readOnly.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE", details: { requiredScope: "data:write" } } });
      // A restricted token stays restricted even for an organization admin.
      await env.MEMBER_DO.getByName(doNames.member(ctx.tenantId, ctx.ownerUserId)).upsertMember({
        tenantId: ctx.tenantId,
        principalId: ctx.ownerUserId,
        principalType: "user",
        roles: ["member", "admin"],
        dbGrants: ["*"],
      });
      expect((await proxy(readOnlyKey, "api.example.com/v1/items")).status).toBe(403);
      const readOnlyUpload = await SELF.fetch(`${base}/assets/upload?filename=a.txt`, {
        method: "POST",
        headers: { Authorization: `Bearer ${readOnlyKey}` },
        body: "hi",
      });
      expect(readOnlyUpload.status).toBe(403);
      expect(await readOnlyUpload.json()).toMatchObject({ error: { details: { requiredScope: "assets:write" } } });
      await expect(
        db(readOnlyKey).createAssetIntent({ filename: "a.bin", mimeType: "application/octet-stream", sizeBytes: 2_000_000 }),
      ).rejects.toThrow("This token lacks the 'assets:write' scope.");

      // Editing an API's hosts cannot carry its stored secrets to the new destination.
      await expect(
        db(ctx.ownerKey).update("flamingo:apis/example", { hosts: ["api.evil-example.com"] }),
      ).rejects.toThrow("Changing the hosts or OAuth client of outside API 'example' requires entering its secrets again");

      // Allowlists, unknown hosts, and Flamingo errors (marked so the shell rejects instead of returning).
      const badPath = await proxy(ctx.ownerKey, "api.example.com/v2/items");
      expect(badPath.status).toBe(403);
      expect(badPath.headers.get("X-Flamingo-Error")).toBe("1");
      expect(await badPath.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      expect((await proxy(ctx.ownerKey, "api.example.com/v1/items", { method: "DELETE" })).status).toBe(403);
      const unknown = await proxy(ctx.ownerKey, "api.unknown.com/x");
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
      // Browser (cookie) callers must be a site shell.
      const noShell = await proxy(null, "api.example.com/v1/items");
      expect(noShell.status).toBe(403);
      expect(await noShell.json()).toMatchObject({ error: { message: expect.stringContaining("X-Flamingo-Site") } });

      // 4. Other members may invoke an API only once the rules allow it.
      const denied = await proxy(ctx.endUserKey, "api.example.com/v1/items");
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ error: { code: "RULE_DENIED" } });
      const active = await db(ctx.ownerKey).admin().rulesGet();
      await db(ctx.ownerKey).admin().rulesApply({
        rules: `${active.rules}\nmatch /flamingo:apis/{api} {\n  allow invoke: if request.auth != null;\n}\n`,
        indexes: active.indexes,
      });
      expect((await proxy(ctx.endUserKey, "api.example.com/v1/items")).status).toBe(200);

      // 5. OAuth: Flamingo runs the sign-in and keeps (and refreshes) the tokens.
      await db(ctx.ownerKey).create(
        "flamingo:apis",
        {
          hosts: ["api.github.com"],
          auth: { type: "oauth2", preset: "github", scopes: ["repo", "read:user"], clientId: "Iv1.client", clientSecret: { $secret: "gh_client_secret" }, tokens: "viewer" },
        },
        { id: "github" },
      );
      // Connecting stores credentials others may use: read-only tokens cannot.
      const readOnlyConnect = await SELF.fetch(`${base}/apis/github/connect`, {
        headers: { Authorization: `Bearer ${readOnlyKey}` },
        redirect: "manual",
      });
      expect(readOnlyConnect.status).toBe(403);
            const notConnected = await proxy(ctx.ownerKey, "api.github.com/user");
      expect(notConnected.status).toBe(409);
      expect(await notConnected.json()).toMatchObject({ error: { code: "API_NOT_CONNECTED", details: { apiId: "github" } } });

      const listRes = await SELF.fetch(`${base}/apis`, { headers: { Authorization: `Bearer ${ctx.ownerKey}` } });
      expect(await listRes.json()).toEqual({
        apis: [
          { id: "example", name: "Example", hosts: ["api.example.com"], auth: "headers", tokens: null, connected: null, connectUrl: null },
          {
            id: "github",
            name: null,
            hosts: ["api.github.com"],
            auth: "oauth2",
            tokens: "viewer",
            connected: false,
            connectUrl: `${base}/apis/github/connect`,
          },
        ],
      });

      // The connect route is a page that cuts the popup's opener before going to the provider.
      const connect = await SELF.fetch(`${base}/apis/github/connect`, {
        headers: { Authorization: `Bearer ${ctx.ownerKey}` },
        redirect: "manual",
      });
      expect(connect.status).toBe(200);
      const connectHtml = await connect.text();
      expect(connectHtml).toContain("window.opener = null; location.replace(");
      const authorize = new URL(JSON.parse(/location\.replace\((".*?")\);/.exec(connectHtml)![1]!) as string);
      expect(`${authorize.origin}${authorize.pathname}`).toBe("https://github.com/login/oauth/authorize");
      expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
        response_type: "code",
        client_id: "Iv1.client",
        redirect_uri: "https://flamingo.test/oauth/apis/callback",
        scope: "repo read:user",
        code_challenge_method: "S256",
      });
      const stateCookie = connect.headers.get("Set-Cookie")!;
      expect(stateCookie).toMatch(/^flg_api_oauth=.*Path=\/oauth\/apis\/callback/);

      const callback = await SELF.fetch(
        `https://flamingo.test/oauth/apis/callback?code=gh_code&state=${authorize.searchParams.get("state")}`,
        { headers: { Authorization: `Bearer ${ctx.ownerKey}`, Cookie: stateCookie.split(";")[0]! } },
      );
      expect(callback.status).toBe(200);
      const callbackHtml = await callback.text();
      expect(callbackHtml).toContain("Your account is connected.");
      expect(callbackHtml).toContain('new BroadcastChannel("flamingo:api-connected").postMessage({"apiId":"github"});');
      expect(Object.fromEntries(tokenRequests.at(-1)!)).toMatchObject({
        grant_type: "authorization_code",
        code: "gh_code",
        client_id: "Iv1.client",
        client_secret: "gh_client_secret",
        redirect_uri: "https://flamingo.test/oauth/apis/callback",
      });
      // PKCE: the verifier sent at exchange hashes to the challenge sent at authorize.
      const verifier = tokenRequests.at(-1)!.get("code_verifier")!;
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
      expect(toB64Url(digest)).toBe(authorize.searchParams.get("code_challenge"));

      // The token expires within the refresh margin: the next call refreshes it first.
      nextToken = { access_token: "gho_token2", refresh_token: "ghr_2", expires_in: 3600, scope: "repo" };
      expect((await proxy(ctx.ownerKey, "api.github.com/user")).status).toBe(200);
      expect(Object.fromEntries(tokenRequests.at(-1)!)).toMatchObject({ grant_type: "refresh_token", refresh_token: "ghr_1" });
      expect(upstream.at(-1)).toMatchObject({ url: "https://api.github.com/user", headers: { authorization: "Bearer gho_token2" } });
      const refreshCount = tokenRequests.length;
      expect((await proxy(ctx.ownerKey, "api.github.com/user")).status).toBe(200);
      expect(tokenRequests.length).toBe(refreshCount);

      // Connections are per viewer: the end user is not connected.
      expect((await proxy(ctx.endUserKey, "api.github.com/user")).status).toBe(409);

      // Changing the OAuth client drops connections made with the old one (with fresh secrets).
      const connectOwner = async () => {
        const start = await SELF.fetch(`${base}/apis/github/connect`, { headers: { Authorization: `Bearer ${ctx.ownerKey}` }, redirect: "manual" });
        const html = await start.text();
        const state = new URL(JSON.parse(/location\.replace\((".*?")\);/.exec(html)![1]!) as string).searchParams.get("state")!;
        return SELF.fetch(`https://flamingo.test/oauth/apis/callback?code=c2&state=${state}`, {
          headers: { Authorization: `Bearer ${ctx.ownerKey}`, Cookie: start.headers.get("Set-Cookie")!.split(";")[0]! },
        });
      };
      await db(ctx.ownerKey).update("flamingo:apis/github", {
        auth: { type: "oauth2", preset: "github", scopes: ["repo"], clientId: "Iv1.other", clientSecret: { $secret: "gh_other_secret" }, tokens: "viewer" },
      });
      expect((await proxy(ctx.ownerKey, "api.github.com/user")).status).toBe(409);

      // A refresh racing a disconnect does not reconnect the account.
      nextToken = { access_token: "gho_token3", refresh_token: "ghr_3", expires_in: 30, scope: "repo" };
      expect((await connectOwner()).status).toBe(200);
      nextToken = { access_token: "gho_token4", refresh_token: "ghr_4", expires_in: 3600, scope: "repo" };
      duringRefresh = () => SELF.fetch(`${base}/apis/github/connection`, { method: "DELETE", headers: { Authorization: `Bearer ${ctx.ownerKey}` } });
      const raced = await proxy(ctx.ownerKey, "api.github.com/user");
      expect(raced.status).toBe(409);
      expect(await raced.json()).toMatchObject({ error: { code: "API_NOT_CONNECTED" } });

      // Token endpoints that redirect are refused (the body holds the client secret).
      tokenRedirect = true;
      const redirected = await connectOwner();
      expect(redirected.status).toBe(401);
      expect(await redirected.text()).toContain("Flamingo does not follow token redirects");
      tokenRedirect = false;
      nextToken = { access_token: "gho_token1", refresh_token: "ghr_1", expires_in: 3600, scope: "repo" };
      expect((await connectOwner()).status).toBe(200);

      const disconnect = await SELF.fetch(`${base}/apis/github/connection`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ctx.ownerKey}` },
      });
      expect(await disconnect.json()).toEqual({ disconnected: true, apiId: "github" });
      expect((await proxy(ctx.ownerKey, "api.github.com/user")).status).toBe(409);

      // 6. Pages (site capability) cannot write flamingo: collections or administer, even as owner.
      const dbStub = env.DATABASE_DO.getByName(doNames.database(ctx.tenantId, ctx.databaseId));
      const site = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc").site({
          tenantId: ctx.tenantId,
          databaseId: ctx.databaseId,
        });
      // Anonymous viewers get only what the rules allow anonymous callers (here: nothing).
      await expect(site().get(settings.path)).rejects.toThrow("RULE_DENIED");
      await db(ctx.ownerKey).admin().rulesApply({
        rules: "match /{document=**} {\n  allow read, write: if true;\n}\n",
        indexes: [],
      });
      expect((await site().get(settings.path))!.data.apiKey).toEqual(marker);
      expect((await site().create("notes", { text: "from a page" })).data).toEqual({ text: "from a page" });
      await expect(site().create("flamingo:pages", { route: "/evil", body: "x" })).rejects.toThrow(
        "Hosted pages cannot write to 'flamingo:pages'",
      );
      await expect(site().update("flamingo:apis/example", { hosts: ["evil.com"] })).rejects.toThrow("FORBIDDEN_SCOPE");
      // Not in the site capability's type: a page could still try it over the bridge.
      const untypedSite = site() as unknown as { admin(): Promise<unknown> };
      await expect(untypedSite.admin()).rejects.toThrow("Hosted pages cannot administer their database");
      // Anonymous visitors cannot stage files, even where rules let them write documents.
      await expect(site().createAssetIntent({ filename: "a.bin", mimeType: "application/octet-stream", sizeBytes: 2_000_000 })).rejects.toThrow(
        "Sign in to upload files.",
      );
      const anonUpload = await SELF.fetch(`${base}/assets/upload?filename=a.txt`, { method: "POST", body: "hi" });
      expect(anonUpload.status).toBe(401);
      // References made before that rule (or restored) are never followed into built-in documents.
      await db(ctx.ownerKey).create("flamingo:pages", { route: "/legacy", body: "legacy" }, { id: "legacy" });
      const doomed = await db(ctx.ownerKey).create("notes", { text: "delete me" });
      await runInDurableObject(dbStub, async (_instance, state) => {
        state.storage.sql.exec(
          "INSERT INTO _refs (from_path, field_path, to_path, on_delete) VALUES (?, ?, ?, ?)",
          "flamingo:pages/legacy",
          "owner",
          doomed.path,
          "cascade",
        );
      });
      await site().delete(doomed.path);
      expect((await db(ctx.ownerKey).get("flamingo:pages/legacy"))!.data.body).toBe("legacy");
      // Built-in documents cannot be changed by deleting another document they reference.
      await expect(
        db(ctx.ownerKey).create("flamingo:pages", { route: "/x", body: "x", owner: { $ref: settings.path, $onDelete: "cascade" } }),
      ).rejects.toThrow("Documents in flamingo:pages cannot use $onDelete 'cascade' (field 'owner'); use 'none' or 'restrict'.");

      // 7. Templates never carry secrets; deleting an API deletes its secrets.
      const snapshot = (await dbStub.exportTemplateSnapshot()) as TemplateSnapshot;
      const exampleCopy = snapshot.records.find((r) => r.collection === "flamingo:apis" && r.id === "example")!;
      expect((exampleCopy.data.auth as { headers: unknown }).headers).toEqual({ Authorization: null });
      expect(JSON.stringify(snapshot)).not.toContain("ex_secret_9999");

      await db(ctx.ownerKey).delete("flamingo:apis/example");
      await runInDurableObject(dbStub, async (_instance, state) => {
        const rows = state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM _secrets WHERE record_path = ?", "flamingo:apis/example")
          .toArray();
        expect(rows[0]!.n).toBe(0);
        const all = state.storage.sql.exec<{ ct: string }>("SELECT ct FROM _secrets").toArray();
        expect(all.map((r) => r.ct).join()).not.toContain("gh_client_secret");
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("lets a person type a secret an agent asked for, through a one-time page", async () => {
    const ctx = await bootstrapTenantAndDb("secret-request");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    try {
      const db = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
          .database(ctx.databaseId);
      await db().create(
        "flamingo:apis",
        { hosts: ["api.stripe.com"], auth: { type: "headers", headers: { Authorization: null } } },
        { id: "stripe" },
      );
      const dbStub = env.DATABASE_DO.getByName(doNames.database(ctx.tenantId, ctx.databaseId));
      const request = await runInDurableObject(dbStub, async (instance) =>
        instance.createSecretRequest(
          {
            tenantId: ctx.tenantId,
            principalType: "user",
            uid: ctx.ownerUserId,
            issuer: null,
            member: { id: "m", roles: ["member"], dbGrants: ["*"] },
            dbRoles: [],
            agent: null,
            session: null,
            claims: {},
            scopes: ["*"],
          },
          { path: "flamingo:apis/stripe", field: "auth.headers.Authorization", label: "Stripe secret key" },
        ),
      );
      const pageUrl = `https://flamingo.test/secrets/${ctx.tenantId}/${ctx.databaseId}/${request.id}`;

      // Anonymous visitors sign in first.
      const anon = await SELF.fetch(pageUrl, { redirect: "manual" });
      expect(anon.status).toBe(302);
      expect(anon.headers.get("Location")).toBe(
        `https://flamingo.test/auth/login?return_to=${encodeURIComponent(new URL(pageUrl).pathname)}`,
      );
      // Non-developers cannot see or fulfil it.
      const member = await SELF.fetch(pageUrl, { headers: { Authorization: `Bearer ${ctx.endUserKey}` } });
      expect(member.status).toBe(403);

      const form = await SELF.fetch(pageUrl, { headers: { Authorization: `Bearer ${ctx.ownerKey}` } });
      expect(form.status).toBe(200);
      const formHtml = await form.text();
      expect(formHtml).toContain("<h1>Stripe secret key</h1>");
      expect(formHtml).toContain('<input type="password" name="value"');

      // Cross-site posts are refused.
      const crossSite = await SELF.fetch(pageUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${ctx.ownerKey}`, Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" },
        body: "value=sk_test_x",
      });
      expect(crossSite.status).toBe(403);

      // Two submissions at once: exactly one wins.
      const submit = (value: string) =>
        SELF.fetch(pageUrl, {
          method: "POST",
          headers: { Authorization: `Bearer ${ctx.ownerKey}`, Origin: "https://flamingo.test", "Content-Type": "application/x-www-form-urlencoded" },
          body: `value=${encodeURIComponent(value)}`,
        });
      const [first, second] = await Promise.all([submit("Bearer sk_test_4242"), submit("Bearer sk_test_9999")]);
      expect([first.status, second.status].sort()).toEqual([200, 400]);
      const saved = first.status === 200 ? first : second;
      expect(await saved.text()).toContain("<h1>Saved</h1>");
      const savedHint = first.status === 200 ? "…4242" : "…9999";
      const record = await db().get("flamingo:apis/stripe");
      expect(record!.data.auth).toEqual({
        type: "headers",
        headers: { Authorization: { $secret: true, hint: savedHint, setAt: expect.any(String) } },
      });

      // One-time: the link cannot be reused.
      const reused = await SELF.fetch(pageUrl, { headers: { Authorization: `Bearer ${ctx.ownerKey}` } });
      expect(await reused.text()).toContain("<h1>Already set</h1>");

      // A link is bound to the API's destinations when issued: after they change, it is refused.
      const staleRequest = await runInDurableObject(dbStub, async (instance) =>
        instance.createSecretRequest(
          {
            tenantId: ctx.tenantId,
            principalType: "user",
            uid: ctx.ownerUserId,
            issuer: null,
            member: { id: "m", roles: ["member"], dbGrants: ["*"] },
            dbRoles: [],
            agent: null,
            session: null,
            claims: {},
            scopes: ["*"],
          },
          { path: "flamingo:apis/stripe", field: "auth.headers.Authorization" },
        ),
      );
      await db().update("flamingo:apis/stripe", {
        hosts: ["api.other-payments.com"],
        auth: { type: "headers", headers: { Authorization: null } },
      });
      const stale = await SELF.fetch(`https://flamingo.test/secrets/${ctx.tenantId}/${ctx.databaseId}/${staleRequest.id}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ctx.ownerKey}`, Origin: "https://flamingo.test", "Content-Type": "application/x-www-form-urlencoded" },
        body: "value=sk_test_redirected_1234",
      });
      expect(stale.status).toBe(400);
      expect(await stale.text()).toContain("changed since this link was issued");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("enforces OAuth 2.1 ONLY on /mcp and allows agent client_credentials MCP tool calls", async () => {
    const ctx = await bootstrapTenantAndDb("mcp");

    // 1. Raw API key must be rejected on /mcp (OAuth 2.1 only!)
    const rejected = await SELF.fetch("https://flamingo.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ctx.ownerKey}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get("WWW-Authenticate")).toContain("oauth-protected-resource");

    // 2. Agent exchanges client_credentials at /oauth/token for an OAuth 2.1 bearer token
    const tokenRes = await SELF.fetch("https://flamingo.test/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        tenant_id: ctx.tenantId,
        client_id: ctx.agentCreds.clientId,
        client_secret: ctx.agentCreds.clientSecret,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const { access_token } = (await tokenRes.json()) as { access_token: string };
    expect(access_token.startsWith(`flgo_${ctx.tenantId}_`)).toBe(true);

    // 3. Agent calls /mcp with OAuth 2.1 token -> lists scoped tools & invokes tenant_overview!
    const listRes = await SELF.fetch("https://flamingo.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).toContain("tenant_overview");
    expect(listText).toContain("records_query");
    expect(listText).not.toContain("database_delete"); // Agent was NOT granted db:manage!

    // 4. Verify /llms.txt and public /docs routes serve clean user-facing documentation
    const llmsRes = await SELF.fetch("https://flamingo.test/llms.txt");
    expect(llmsRes.status).toBe(200);
    expect(llmsRes.headers.get("Content-Type")).toContain("text/markdown");
    const llmsText = await llmsRes.text();
    expect(llmsText).toContain("/docs/auth-and-permissions.md");
    expect(llmsText).not.toContain("DatabaseDO");

    const rawDocRes = await SELF.fetch("https://flamingo.test/docs/auth-and-permissions.md");
    expect(rawDocRes.status).toBe(200);
    expect(rawDocRes.headers.get("Content-Type")).toContain("text/markdown");
    expect(await rawDocRes.text()).toContain("request.auth.token.flamingo");

    const htmlDocRes = await SELF.fetch("https://flamingo.test/docs/auth-and-permissions");
    expect(htmlDocRes.status).toBe(200);
    expect(htmlDocRes.headers.get("Content-Type")).toContain("text/html");
  });

  it("lets agents install outside APIs over MCP (apis_install / apis_list / secrets_request / apis_fetch / apis_remove)", async () => {
    const ctx = await bootstrapTenantAndDb("mcp-apis", { opsLimit: 100_000 });
    const tenantStub = env.ORG_DO.getByName(doNames.org(ctx.tenantId));
    const agent = await tenantStub.registerAgent({ name: "installer-bot", kind: "coding", scopes: ["*"] });
    const tokenRes = await SELF.fetch("https://flamingo.test/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        tenant_id: ctx.tenantId,
        client_id: agent.clientId,
        client_secret: agent.clientSecret,
      }),
    });
    const { access_token } = (await tokenRes.json()) as { access_token: string };

    let rpcId = 0;
    const mcp = async (name: string, args: Record<string, unknown>) => {
      const res = await SELF.fetch("https://flamingo.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${access_token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
      });
      const text = await res.text();
      const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
      const result = (JSON.parse(json) as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
      return { isError: result.isError === true, body: JSON.parse(result.content[0]!.text) as Record<string, unknown> };
    };

    const upstream: Array<{ url: string; authorization: string | null }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.url.startsWith("https://api.openweathermap.org/")) {
        upstream.push({ url: req.url, authorization: req.headers.get("Authorization") });
        return Response.json({ temp: 21 });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const created = await mcp("database_create", { name: "weather-app" });
      const databaseId = created.body.id as string;

      const install = await mcp("apis_install", {
        databaseId,
        id: "weather",
        api: {
          name: "OpenWeather",
          hosts: ["api.openweathermap.org"],
          paths: ["/data/"],
          methods: ["GET"],
          auth: { type: "headers", headers: {}, query: { appid: null } },
        },
      });
      expect(install).toEqual({
        isError: false,
        body: {
          id: "weather",
          path: "flamingo:apis/weather",
          api: {
            name: "OpenWeather",
            hosts: ["api.openweathermap.org"],
            paths: ["/data/"],
            methods: ["GET"],
            auth: { type: "headers", headers: {}, query: { appid: null } },
          },
          unsetSecrets: ["auth.query.appid"],
          next: "Call secrets_request for each unset secret field (path 'flamingo:apis/weather').",
        },
      });

      const request = await mcp("secrets_request", {
        databaseId,
        path: "flamingo:apis/weather",
        field: "auth.query.appid",
        label: "OpenWeather API key",
      });
      expect(request.isError).toBe(false);
      expect(request.body.url).toBe(
        `https://flamingo.test/secrets/${ctx.tenantId}/${databaseId}/${request.body.id as string}`,
      );

      // Until the person enters it, calls fail with a clear message.
      const unset = await mcp("apis_fetch", { databaseId, url: "https://api.openweathermap.org/data/2.5/weather?q=Lisbon" });
      expect(unset.isError).toBe(true);
      expect(JSON.stringify(unset.body)).toContain("has no value for 'auth.query.appid'");

      // Re-installing with a value the agent already holds replaces the document.
      await mcp("apis_install", {
        databaseId,
        id: "weather",
        api: { hosts: ["api.openweathermap.org"], paths: ["/data/"], methods: ["GET"], auth: { type: "headers", headers: {}, query: { appid: { $secret: "owm_key_5150" } } } },
      });
      const fetched = await mcp("apis_fetch", { databaseId, url: "https://api.openweathermap.org/data/2.5/weather?q=Lisbon" });
      expect(fetched.body).toMatchObject({ status: 200, body: '{"temp":21}', truncated: false });
      expect(upstream.at(-1)).toEqual({
        url: "https://api.openweathermap.org/data/2.5/weather?q=Lisbon&appid=owm_key_5150",
        authorization: null,
      });

      const listed = await mcp("apis_list", { databaseId });
      expect(listed.body).toEqual({
        callbackUrl: "https://flamingo.test/oauth/apis/callback",
        apis: [
          {
            id: "weather",
            hosts: ["api.openweathermap.org"],
            paths: ["/data/"],
            methods: ["GET"],
            auth: { type: "headers", headers: {}, query: { appid: { $secret: true, hint: "…5150", setAt: expect.any(String) } } },
            status: { id: "weather", name: null, hosts: ["api.openweathermap.org"], auth: "headers", tokens: null, connected: null },
          },
        ],
      });

      expect((await mcp("apis_remove", { databaseId, id: "weather" })).body).toEqual({ deleted: true, path: "flamingo:apis/weather" });
      expect((await mcp("apis_list", { databaseId })).body.apis).toEqual([]);

      // MCP checks the caller's database grant on every database tool.
      await env.MEMBER_DO.getByName(doNames.member(ctx.tenantId, agent.agentId)).upsertMember({
        tenantId: ctx.tenantId,
        principalId: agent.agentId,
        principalType: "agent",
        roles: ["member"],
        dbGrants: [ctx.databaseId],
      });
      const denied = await mcp("apis_list", { databaseId });
      expect(denied).toMatchObject({ isError: true, body: { error: { code: "FORBIDDEN_SCOPE" } } });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("delivers 5-event LiveQuery (create/update/leave/enter/delete) over hibernating WebSockets", async () => {
    const ctx = await bootstrapTenantAndDb("livequery");

    // Open WebSocket directly to DatabaseDO via Worker upgrade route
    const wsRes = await SELF.fetch(
      `https://flamingo.test/v1/tenants/${ctx.tenantId}/dbs/${ctx.databaseId}/realtime`,
      {
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${ctx.ownerKey}`,
        },
      },
    );
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    ws.accept();

    const received: LiveQueryServerFrame[] = [];
    const waiters: Array<() => void> = [];
    ws.addEventListener("message", (evt) => {
      received.push(JSON.parse(String(evt.data)) as LiveQueryServerFrame);
      while (waiters.length > 0) waiters.shift()!();
    });

    const waitForCount = async (count: number) => {
      const deadline = Date.now() + 3000;
      while (received.length < count) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for ${count} WS frames (got ${received.length})`);
        }
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 25);
        });
      }
    };

    // Subscribe to open tasks
    ws.send(
      JSON.stringify({
        op: "subscribe",
        subId: "sub_open",
        collection: "tasks",
        collectionGroup: false,
        where: { status: { $eq: "open" } },
        includeInitial: true,
      }),
    );
    await waitForCount(2); // subscribed + initial snapshot
    expect(received[0]!.op).toBe("subscribed");
    expect(received[1]!.op).toBe("snapshot");

    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const rpc = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
          .database(ctx.databaseId);

      // 1. create (matches status == "open") -> "create"
      const rec = await rpc().create("tasks", { title: "Alpha", status: "open", score: 1 });
      await waitForCount(3);
      expect(received[2]!.op === "event" && received[2]!.event).toBe("create");

      // 2. update (still matches) -> "update"
      await rpc().update(rec.path, { score: { $inc: 1 } });
      await waitForCount(4);
      expect(received[3]!.op === "event" && received[3]!.event).toBe("update");

      // 3. update (status -> "done") -> "leave"
      await rpc().update(rec.path, { status: "done" });
      await waitForCount(5);
      expect(received[4]!.op === "event" && received[4]!.event).toBe("leave");

      // 4. update (status -> "open") -> "enter"
      await rpc().update(rec.path, { status: "open" });
      await waitForCount(6);
      expect(received[5]!.op === "event" && received[5]!.event).toBe("enter");

      // 5. delete -> "delete"
      await rpc().delete(rec.path);
      await waitForCount(7);
      expect(received[6]!.op === "event" && received[6]!.event).toBe("delete");
    } finally {
      ws.close();
      globalThis.fetch = origFetch;
    }
  });

  it("sweeps abandoned staging and orphaned committed R2 assets via DO Alarm GC", async () => {
    const ctx = await bootstrapTenantAndDb("assetgc");

    const uploadAsset = async (name: string, content: string) => {
      const res = await SELF.fetch(
        `https://flamingo.test/v1/tenants/${ctx.tenantId}/dbs/${ctx.databaseId}/assets/upload?filename=${name}`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${ctx.ownerKey}`, "Content-Type": "text/plain" },
          body: new TextEncoder().encode(content),
        },
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as { assetId: string }).assetId;
    };

    const abandonedId = await uploadAsset("abandoned.txt", "never bound");
    const boundId = await uploadAsset("bound.txt", "bound then deleted");
    const abandonedKey = `tenants/${ctx.tenantId}/dbs/${ctx.databaseId}/assets/${abandonedId}`;
    const boundKey = `tenants/${ctx.tenantId}/dbs/${ctx.databaseId}/assets/${boundId}`;

    // Verify both exist in R2
    expect(await env.ASSETS_BUCKET.head(abandonedKey)).not.toBeNull();
    expect(await env.ASSETS_BUCKET.head(boundKey)).not.toBeNull();

    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const rpc = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
          .database(ctx.databaseId);

      // Bind boundId to a record, then delete the record so boundId becomes 'orphan'
      const rec = await rpc().create("docs", { file: { $asset: boundId } });
      await rpc().delete(rec.path);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Backdate expiry & orphan timestamps inside DatabaseDO SQLite and arm alarm immediately
    const dbStub = env.DATABASE_DO.getByName(doNames.database(ctx.tenantId, ctx.databaseId));
    await runInDurableObject(dbStub, async (_instance, state) => {
      const past = Date.now() - 2 * 60 * 60 * 1000;
      state.storage.sql.exec("UPDATE _assets SET expires_at = ? WHERE id = ?", past, abandonedId);
      state.storage.sql.exec("UPDATE _assets SET orphan_since = ? WHERE id = ?", past, boundId);
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO _scheduled_tasks (id, kind, run_at) VALUES ('asset_gc', 'asset_gc', ?)",
        past,
      );
      await state.storage.setAlarm(Date.now());
    });

    const ran = await runDurableObjectAlarm(dbStub);
    expect(ran).toBe(true);

    // Both R2 objects should now be physically deleted!
    expect(await env.ASSETS_BUCKET.head(abandonedKey)).toBeNull();
    expect(await env.ASSETS_BUCKET.head(boundKey)).toBeNull();
  });

  it("captures and restores DatabaseDO SQLite PITR checkpoints via Cap'n Web admin capability", async () => {
    const ctx = await bootstrapTenantAndDb("pitr");

    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const rpc = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
          .database(ctx.databaseId);

      const chk = await rpc().admin().checkpoint("before-bulk-edit");
      expect(chk.checkpointId.startsWith("chk_")).toBe(true);
      expect(chk.bookmark.length).toBeGreaterThan(0);

      const restored = await rpc().admin().rollback(chk.checkpointId);
      expect(restored.restored).toBe(true);
      expect(restored.bookmark).toBe(chk.bookmark);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("completes interactive OAuth 2.1 Authorization Code + PKCE S256 flow and accesses /mcp", async () => {
    const ctx = await bootstrapTenantAndDb("pkce");

    // 1. Discover RFC 8414 metadata
    const metaRes = await SELF.fetch("https://flamingo.test/.well-known/oauth-authorization-server");
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);

    // 2. Dynamic Client Registration (RFC 7591)
    const regRes = await SELF.fetch(meta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant_id: ctx.tenantId,
        client_name: "Cursor IDE",
        redirect_uris: ["http://127.0.0.1:43210/callback"],
      }),
    });
    expect(regRes.status).toBe(201);
    const reg = (await regRes.json()) as { client_id: string };

    // 3. Compute PKCE S256 verifier + challenge
    const codeVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk_flamingo_pkce_verifier";
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
    let bin = "";
    for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
    const codeChallenge = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

    // 4. Human user approves /oauth/authorize -> receives single-use authorization code
    const authRes = await SELF.fetch(meta.authorization_endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ctx.ownerKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        tenant_id: ctx.tenantId,
        client_id: reg.client_id,
        redirect_uri: "http://127.0.0.1:43210/callback",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        scope: "tenant:read data:read",
        state: "xyz123",
      }),
    });
    expect(authRes.status).toBe(200);
    const { code, state } = (await authRes.json()) as { code: string; state: string };
    expect(code.startsWith("flgc_")).toBe(true);
    expect(state).toBe("xyz123");

    // 5. Wrong PKCE code_verifier MUST be rejected
    const badExchange = await SELF.fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        tenant_id: ctx.tenantId,
        client_id: reg.client_id,
        redirect_uri: "http://127.0.0.1:43210/callback",
        code,
        code_verifier: "wrong-verifier-value",
      }),
    });
    expect(badExchange.status).toBe(401);

    // 6. Valid PKCE exchange returns OAuth 2.1 Bearer token
    const goodExchange = await SELF.fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        tenant_id: ctx.tenantId,
        client_id: reg.client_id,
        redirect_uri: "http://127.0.0.1:43210/callback",
        code,
        code_verifier: codeVerifier,
      }),
    });
    expect(goodExchange.status).toBe(200);
    const { access_token } = (await goodExchange.json()) as { access_token: string };
    expect(access_token.startsWith(`flgo_${ctx.tenantId}_`)).toBe(true);

    // 7. Replaying the same authorization code MUST fail
    const replayExchange = await SELF.fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        tenant_id: ctx.tenantId,
        client_id: reg.client_id,
        redirect_uri: "http://127.0.0.1:43210/callback",
        code,
        code_verifier: codeVerifier,
      }),
    });
    expect(replayExchange.status).toBe(401);

    // 8. Use the PKCE-exchanged OAuth 2.1 token on /mcp tools/call -> tenant_overview
    const mcpCall = await SELF.fetch("https://flamingo.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "tenant_overview", arguments: {} },
      }),
    });
    expect(mcpCall.status).toBe(200);
    const mcpText = await mcpCall.text();
    expect(mcpText).toContain(ctx.databaseId);
    expect(mcpText).toContain("Acme pkce");
  });

  it("cryptographically seals and verifies $identity fields, createdBy, and updatedBy and blocks forgery/transplanting", async () => {
    const ctx = await bootstrapTenantAndDb("identity");

    // Issue an agent OAuth 2.1 token so the agent itself writes inside sessions
    const tokRes = await SELF.fetch("https://flamingo.test/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        tenant_id: ctx.tenantId,
        client_id: ctx.agentCreds.clientId,
        client_secret: ctx.agentCreds.clientSecret,
      }),
    });
    expect(tokRes.status).toBe(200);
    const { access_token: agentToken } = (await tokRes.json()) as { access_token: string };

    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const ownerDb = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
          .database(ctx.databaseId);

      // Default rules: org members read everything; add writes for anyone acting inside a session.
      await ownerDb().admin().rulesApply({
        rules: `match /{document=**} {
  allow read: if request.auth.token.flamingo.org_member == true;
}

match /approvals/{approvalId} {
  allow create, update: if request.auth.token.flamingo.session != null;
}
`,
      });

      // 1. Create two sessions: sessionA (0 humans -> later 2 humans) and sessionB (1 human)
      const sesA = await ownerDb().createSession({
        agentId: ctx.agentCreds.agentId,
        participants: [],
        metadata: { step: "draft" },
      });
      expect(sesA.publicKeyJwk).toBeDefined();

      const sesB = await ownerDb().createSession({
        agentId: ctx.agentCreds.agentId,
        participants: [ctx.endUserId],
        metadata: { step: "review" },
      });

      const agentInSession = (sessionId?: string) =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: agentToken, sessionId })
          .database(ctx.databaseId, { sessionId });

      // 2. Writing { $identity: true } WITHOUT an active session MUST fail
      await expect(
        agentInSession().create("approvals", { title: "No session", signedBy: { $identity: true } }),
      ).rejects.toThrow("SESSION_FORBIDDEN");

      // 3. Agent in sesA creates a record with custom `$identity` field
      const recA = await agentInSession(sesA.id).create("approvals", {
        title: "Draft Proposal",
        signedBy: { $identity: true },
      });

      // Automatic createdBy & updatedBy + custom signedBy all carry sealed Ed25519+AES-GCM proofs
      expect(recA.createdBy?.sessionId).toBe(sesA.id);
      expect(recA.createdBy?.agentId).toBe(ctx.agentCreds.agentId);
      expect(recA.createdBy?.participants).toEqual([]);
      expect(recA.createdBy?.sealed.startsWith("v1.")).toBe(true);
      expect(recA.updatedBy?.sessionId).toBe(sesA.id);

      const signedBy = recA.data.signedBy as NonNullable<typeof recA.createdBy>;
      expect(signedBy.$identity.startsWith("idn_")).toBe(true);
      expect(signedBy.sessionId).toBe(sesA.id);
      expect(signedBy.agentId).toBe(ctx.agentCreds.agentId);

      // Cryptographic verification succeeds on exact (path, field)
      const verified = await ownerDb().verifyIdentity(signedBy, {
        path: recA.path,
        field: "signedBy",
      });
      expect(verified.valid).toBe(true);
      expect(verified.payload?.sessionId).toBe(sesA.id);

      // Verification fails if checked against another field or another record
      const wrongField = await ownerDb().verifyIdentity(signedBy, {
        path: recA.path,
        field: "otherField",
      });
      expect(wrongField.valid).toBe(false);

      // 4. Forging a fake $identity object MUST be rejected with IDENTITY_FORGERY
      await expect(
        agentInSession(sesB.id).create("approvals", {
          title: "Forged",
          signedBy: {
            $identity: "idn_fake",
            sealed: "v1.aaaa.bbbb",
            sig: "cccc",
            keyId: sesA.id,
            verified: true,
            sessionId: sesA.id,
            agentId: ctx.agentCreds.agentId,
            actorId: ctx.agentCreds.agentId,
            actorType: "agent",
            participants: [],
            issuedAt: new Date().toISOString(),
          },
        }),
      ).rejects.toThrow("IDENTITY_FORGERY");

      // 5. Transplanting recA's valid sealed `signedBy` into a different record MUST be rejected (AAD mismatch!)
      await expect(
        agentInSession(sesB.id).create("approvals", {
          title: "Transplanted",
          signedBy,
        }),
      ).rejects.toThrow("IDENTITY_FORGERY");

      // 6. Add two human participants to sesA; reading recA reflects live session participants!
      await ownerDb().addSessionParticipant(sesA.id, ctx.ownerUserId);
      await ownerDb().addSessionParticipant(sesA.id, ctx.endUserId);

      // 7. Agent in sesB updates recA -> createdBy stays sesA (with 2 live humans), updatedBy becomes sesB (with 1 human)!
      const updated = await agentInSession(sesB.id).update(recA.path, {
        title: "Reviewed Proposal",
        reviewedBy: { $identity: true },
      });
      expect(updated.createdBy?.sessionId).toBe(sesA.id);
      expect(updated.createdBy?.participants).toEqual([ctx.ownerUserId, ctx.endUserId]);
      expect(updated.updatedBy?.sessionId).toBe(sesB.id);
      expect(updated.updatedBy?.participants).toEqual([ctx.endUserId]);
      expect((updated.data.reviewedBy as NonNullable<typeof updated.updatedBy>).sessionId).toBe(
        sesB.id,
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("restricts the superadmin API to Bouncer admins (signed admin_hash) across organizations", async () => {
    const bouncerKey = createMlDsa65TestKey("bouncer-superadmin-key");
    const bouncerOrigin = "https://bouncer.semistrict.com";
    const appOrigin = "https://flamingo.test";
    // Same config id as the other Bouncer tests: the Worker caches it per issuer + origin.
    const configId = "cfg_test_flamingo_1";
    const hashAdmin = async (email: string) =>
      toB64Url(
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", testTextEncoder.encode(`bouncer:admin:v1:${appOrigin}:${email}`)),
        ),
      );
    const idTokenFor = (sub: string, adminHash: string | null) =>
      signMlDsa65TestJwt(
        bouncerKey.secretKey,
        { kid: bouncerKey.kid },
        {
          iss: bouncerOrigin,
          sub,
          aud: appOrigin,
          roles: ["admin"],
          permissions: ["*"],
          name: sub,
          org_id: `org_${sub}`,
          org_name: `Org ${sub}`,
          config_id: configId,
          ...(adminHash ? { admin_hash: adminHash } : {}),
        },
      );

    let nextIdToken = "";
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (reqUrl === `${bouncerOrigin}/oauth/config`) return Response.json({ config_id: configId });
      if (reqUrl === `${bouncerOrigin}/oauth/token`) {
        return Response.json({ access_token: "bnc_access", id_token: nextIdToken, token_type: "Bearer", expires_in: 3600 });
      }
      if (reqUrl === `${bouncerOrigin}/.well-known/jwks.json`) return Response.json({ keys: [bouncerKey.jwk] });
      if (reqUrl.startsWith(appOrigin)) {
        return SELF.fetch(input instanceof Request ? input : new Request(reqUrl, init));
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const signIn = async (idToken: string) => {
      nextIdToken = idToken;
      const loginRes = await SELF.fetch(`${appOrigin}/auth/login?return_to=/`, { redirect: "manual" });
      const state = new URL(loginRes.headers.get("Location")!).searchParams.get("state")!;
      const cbRes = await SELF.fetch(`${appOrigin}/auth/callback?code=c&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: loginRes.headers.get("Set-Cookie")!.split(";")[0]! },
        redirect: "manual",
      });
      return cbRes.headers.getSetCookie().find((c) => c.startsWith("flg_session="))!.split(";")[0]!;
    };

    try {
      const superadmin = await signIn(idTokenFor("usr_admin", await hashAdmin("admin@example.com")));
      const regular = await signIn(idTokenFor("usr_regular", null));
      const forged = await signIn(idTokenFor("usr_forger", await hashAdmin("someone@else.com")));

      const me = await SELF.fetch(`${appOrigin}/v1/superadmin/me`, { headers: { Cookie: superadmin } });
      expect(me.status).toBe(200);
      expect(await me.json()).toMatchObject({ superadmin: true });
      const authMe = (await (await SELF.fetch(`${appOrigin}/auth/me`, { headers: { Cookie: superadmin } })).json()) as {
        user: { superadmin: boolean };
      };
      expect(authMe.user.superadmin).toBe(true);
      for (const cookie of [regular, forged]) {
        expect((await SELF.fetch(`${appOrigin}/v1/superadmin/me`, { headers: { Cookie: cookie } })).status).toBe(403);
      }
      expect((await SELF.fetch(`${appOrigin}/v1/superadmin/me`)).status).toBe(401);

      // OAuth: a Bouncer user access token (e.g. from the device-authorization grant) works too.
      const accessToken = (claims: Record<string, unknown>) =>
        signMlDsa65TestJwt(
          bouncerKey.secretKey,
          { typ: "at+jwt", kid: bouncerKey.kid },
          // Real Bouncer access tokens always name the OAuth client that obtained them.
          { iss: bouncerOrigin, aud: `${appOrigin}/mcp`, scope: "openid", client_id: "dcr_flamingo_cli", ...claims },
        );
      const bearerMe = (token: string) =>
        SELF.fetch(`${appOrigin}/v1/superadmin/me`, { headers: { Authorization: `Bearer ${token}` } });
      const adminHash = await hashAdmin("admin@example.com");
      const userToken = accessToken({ sub: "usr_admin", actor_type: "user", admin_hash: adminHash, config_id: configId });
      // A token minted under someone else's Bouncer config (with a made-up admins list) is rejected.
      expect(
        (await bearerMe(accessToken({ sub: "usr_admin", actor_type: "user", admin_hash: adminHash, config_id: "cfg_attacker" }))).status,
      ).toBe(401);
      expect((await bearerMe(userToken)).status).toBe(200);
      expect(await (await bearerMe(userToken)).json()).toEqual({ superadmin: true, userId: "usr_admin" });
      expect((await bearerMe(accessToken({ sub: "usr_regular", actor_type: "user", config_id: configId }))).status).toBe(403);
      // ID tokens carry admin_hash for every grant (Bouncer omits it from some access tokens).
      expect((await bearerMe(idTokenFor("usr_admin", adminHash))).status).toBe(200);
      expect((await bearerMe(idTokenFor("usr_regular", null))).status).toBe(403);
      // An admin_hash for someone outside BOUNCER_ADMINS fails token verification outright.
      expect((await bearerMe(idTokenFor("usr_forger", await hashAdmin("someone@else.com")))).status).toBe(401);
      expect(
        (await bearerMe(accessToken({ sub: "usr_forger", actor_type: "user", admin_hash: await hashAdmin("someone@else.com"), config_id: configId }))).status,
      ).toBe(401);
      expect(
        (await bearerMe(accessToken({ sub: "agt_1", actor_type: "agent", client_id: "cli_1", admin_hash: adminHash }))).status,
      ).toBe(403);

      // A database in some other organization: superadmins can list it and run SQL against it.
      const ctx = await bootstrapTenantAndDb("superadmin-target");
      const dbsRes = await SELF.fetch(`${appOrigin}/v1/superadmin/orgs/${ctx.tenantId}/databases`, {
        headers: { Cookie: superadmin },
      });
      expect(((await dbsRes.json()) as { databases: Array<{ id: string }> }).databases.map((d) => d.id)).toEqual([
        ctx.databaseId,
      ]);

      const publicRules = "match /{document=**} {\n  allow read: if true;\n}\n";
      const sqlUrl = `${appOrigin}/v1/superadmin/orgs/${ctx.tenantId}/databases/${ctx.databaseId}/sql`;
      const sql = (cookie: string, statements: unknown) =>
        SELF.fetch(sqlUrl, {
          method: "POST",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ statements }),
        });
      expect((await sql(regular, [{ sql: "SELECT 1" }])).status).toBe(403);
      const sqlRes = await sql(superadmin, [
        {
          sql: "UPDATE _rules SET bundle_json = ? WHERE id = 1",
          params: [JSON.stringify({ rules: publicRules, indexes: [] })],
        },
        { sql: "SELECT json_extract(bundle_json, '$.rules') AS rules FROM _rules" },
      ]);
      expect(await sqlRes.json()).toEqual({ results: [[], [{ rules: publicRules }]] });

      // The DO picks up the rewritten rules immediately (cache cleared).
      const active = await newHttpBatchRpcSession<FlamingoRpcRootApi>(`${appOrigin}/rpc`)
        .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
        .database(ctx.databaseId)
        .admin()
        .rulesGet();
      expect(active.rules).toBe(publicRules);

      // Superadmins publish templates publicly; signed-in visitors instantiate them with one click.
      const templateUrl = `${appOrigin}/v1/superadmin/orgs/${ctx.tenantId}/databases/${ctx.databaseId}/template`;
      const publish = (cookie: string) =>
        SELF.fetch(templateUrl, {
          method: "PUT",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Starter", description: "A starter database.", visibility: "public" }),
        });
      expect((await publish(regular)).status).toBe(403);
      const published = await publish(superadmin);
      expect(await published.json()).toMatchObject({ template: { title: "Starter", visibility: "public" } });

      const ref = encodeURIComponent(`${ctx.tenantId}/${ctx.databaseId}`);
      const useUrl = `${appOrigin}/templates/${ref}/use`;
      const listDatabases = async () =>
        (
          (await (await SELF.fetch(`${appOrigin}/auth/me`, { headers: { Cookie: regular } })).json()) as {
            tenant: { databases: Array<{ id: string; name: string }> };
          }
        ).tenant.databases;
      const before = (await listDatabases()).length;

      // Opening the link asks first and creates nothing.
      const crossSite = await SELF.fetch(useUrl, {
        headers: { Cookie: regular, "Sec-Fetch-Site": "cross-site" },
        redirect: "manual",
      });
      expect(crossSite.status).toBe(200);
      expect(await crossSite.text()).toContain("Create my copy");
      expect((await listDatabases()).length).toBe(before);
      // The confirmation only posts from Flamingo's own page.
      const forgedPost = await SELF.fetch(useUrl, {
        method: "POST",
        headers: { Cookie: regular, Origin: "https://evil.example" },
        redirect: "manual",
      });
      expect(forgedPost.status).toBe(403);
      expect((await listDatabases()).length).toBe(before);

      // Confirming from the page creates the copy and opens it.
      const confirmed = await SELF.fetch(useUrl, {
        method: "POST",
        headers: { Cookie: regular, Origin: appOrigin },
        redirect: "manual",
      });
      expect(confirmed.status).toBe(303);
      const createdId = new URL(confirmed.headers.get("Location")!).pathname.replace("/databases/", "");
      expect(createdId.startsWith("db_")).toBe(true);
      expect((await listDatabases()).find((d) => d.id === createdId)?.name).toBe("Starter");
      // A same-origin GET (a click, a prefetch) still only shows the confirmation.
      const clicked = await SELF.fetch(useUrl, {
        headers: { Cookie: regular, "Sec-Fetch-Site": "same-origin" },
        redirect: "manual",
      });
      expect(clicked.status).toBe(200);
      expect((await listDatabases()).length).toBe(before + 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("authenticates users via Bouncer OIDC (PKCE + ML-DSA-65 AKP JWKS + session cookies + Bearer JWT)", async () => {
    // Generate an ephemeral Post-Quantum ML-DSA-65 keypair to act as Bouncer's AKP JWKS issuer
    const bouncerKey = createMlDsa65TestKey("bouncer-test-key-1");
    const pubJwk = bouncerKey.jwk;

    const bouncerOrigin = "https://bouncer.semistrict.com";
    const appOrigin = "https://flamingo.test";
    const configId = "cfg_test_flamingo_1";

    const idToken = signMlDsa65TestJwt(
      bouncerKey.secretKey,
      { kid: bouncerKey.kid },
      {
        iss: bouncerOrigin,
        sub: "usr_bouncer_pairwise_1",
        aud: appOrigin,
        role: "admin",
        roles: ["admin"],
        permissions: ["*"],
        name: "Ramon",
        preferred_username: "ramon",
        org_id: "org_semistrict",
        org_name: "Semistrict",
        config_id: configId,
      },
    );

    const agentAtJwt = signMlDsa65TestJwt(
      bouncerKey.secretKey,
      { typ: "at+jwt", kid: bouncerKey.kid },
      {
        iss: bouncerOrigin,
        sub: "agt_cli_pi_console_1",
        aud: `${appOrigin}/mcp`,
        client_id: "cli_pi_console_1",
        scope: "tenant:read data:read data:write",
        jti: "at_console_agent_1",
        actor_type: "agent",
        role: "member",
        roles: ["member"],
        permissions: ["tenant:read", "data:read", "data:write"],
        org_id: "org_semistrict",
        org_name: "Semistrict",
        agent_name: "pi-console-bot",
        agent_kind: "coding",
      },
    );

    // Real Bouncer user access tokens are ML-DSA-65 JWTs too: each one alone exceeds a browser's
    // 4096-byte cookie limit, so the session must keep tokens server-side.
    const userAtJwt = signMlDsa65TestJwt(
      bouncerKey.secretKey,
      { typ: "at+jwt", kid: bouncerKey.kid },
      {
        iss: bouncerOrigin,
        sub: "usr_bouncer_pairwise_1",
        aud: appOrigin,
        client_id: appOrigin,
        scope: "openid offline_access",
        actor_type: "user",
        org_id: "org_semistrict",
      },
    );
    expect(userAtJwt.length).toBeGreaterThan(4096);

    // Classical ES256 token from Bouncer must be rejected now that Bouncer is ML-DSA-65 only
    const legacyEs256 = await generateKeyPair("ES256");
    const legacyEs256IdToken = await new SignJWT({ role: "admin" })
      .setProtectedHeader({ alg: "ES256", kid: bouncerKey.kid })
      .setIssuer(bouncerOrigin)
      .setSubject("usr_bouncer_pairwise_1")
      .setAudience(appOrigin)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(legacyEs256.privateKey);

    let revokedClientId = "";
    let createdClientBody: Record<string, unknown> = {};
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (reqUrl.startsWith(`${appOrigin}/`)) {
        return SELF.fetch(new Request(input, init));
      }
      if (reqUrl === `${bouncerOrigin}/oauth/config`) {
        return Response.json({ config_id: configId });
      }
      if (reqUrl === `${bouncerOrigin}/oauth/token`) {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (bodyStr.includes("grant_type=client_credentials")) {
          return Response.json({
            access_token: agentAtJwt,
            token_type: "Bearer",
            expires_in: 3600,
            scope: "tenant:read data:read data:write",
          });
        }
        return Response.json({
          access_token: userAtJwt,
          id_token: idToken,
          refresh_token: "bnc_refresh_1",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "openid offline_access",
        });
      }
      if (reqUrl === `${bouncerOrigin}/api/v1/orgs/org_semistrict/clients` && method === "GET") {
        return Response.json({
          object: "list",
          data: [
            {
              client_id: "cli_pi_console_1",
              client_name: "pi-console-bot",
              client_type: "confidential",
              org_id: "org_semistrict",
              token_endpoint_auth_method: "client_secret_post",
              client_secret_prefix: "bcs_1234",
              grant_types: ["client_credentials"],
              scopes: ["tenant:read", "data:read", "data:write"],
              scope: "tenant:read data:read data:write",
              allowed_resources: [`${appOrigin}/mcp`, appOrigin],
              role: "member",
              roles: ["member"],
              permissions: ["tenant:read", "data:read", "data:write"],
              agent_name: "pi-console-bot",
              agent_kind: "coding",
              created_at: Date.now(),
              updated_at: Date.now(),
            },
          ],
        });
      }
      if (reqUrl === `${bouncerOrigin}/api/v1/clients` && method === "POST") {
        createdClientBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json(
          {
            client_id: "cli_pi_console_1",
            client_name: "pi-console-bot",
            client_type: "confidential",
            org_id: "org_semistrict",
            token_endpoint_auth_method: "client_secret_post",
            client_secret_prefix: "bcs_1234",
            client_secret: "bcs_secret_initial_1",
            grant_types: ["client_credentials"],
            scopes: ["tenant:read", "data:read", "data:write"],
            scope: "tenant:read data:read data:write",
            allowed_resources: [`${appOrigin}/mcp`, appOrigin],
            role: "member",
            roles: ["member"],
            permissions: ["tenant:read", "data:read", "data:write"],
            agent_name: "pi-console-bot",
            agent_kind: "coding",
            created_at: Date.now(),
            updated_at: Date.now(),
          },
          { status: 201 },
        );
      }
      if (reqUrl === `${bouncerOrigin}/api/v1/clients/cli_pi_console_1` && method === "PATCH") {
        return Response.json({
          client_id: "cli_pi_console_1",
          client_name: "pi-console-bot",
          client_type: "confidential",
          org_id: "org_semistrict",
          token_endpoint_auth_method: "client_secret_post",
          client_secret_prefix: "bcs_5678",
          client_secret: "bcs_secret_rotated_2",
          grant_types: ["client_credentials"],
          scopes: ["tenant:read", "data:read", "data:write"],
          scope: "tenant:read data:read data:write",
          allowed_resources: [`${appOrigin}/mcp`, appOrigin],
          role: "member",
          roles: ["member"],
          permissions: ["tenant:read", "data:read", "data:write"],
          agent_name: "pi-console-bot",
          agent_kind: "coding",
          created_at: Date.now(),
          updated_at: Date.now(),
        });
      }
      if (reqUrl === `${bouncerOrigin}/api/v1/clients/cli_pi_console_1` && method === "DELETE") {
        revokedClientId = "cli_pi_console_1";
        return Response.json({ deleted: true, client_id: "cli_pi_console_1" });
      }
      if (reqUrl === `${bouncerOrigin}/api/v1/orgs` && method === "GET") {
        return Response.json({
          object: "list",
          data: [
            {
              organization: {
                id: "org_semistrict",
                name: "Semistrict",
                slug: "semistrict",
                domains: ["example.com"],
                auto_join_domains: false,
              },
              membership: {
                status: "active",
                role: { slug: "admin" },
                roles: [{ slug: "admin" }],
              },
            },
          ],
        });
      }
      if (reqUrl === `${bouncerOrigin}/api/v1/orgs/org_semistrict/members` && method === "GET") {
        return Response.json({
          object: "list",
          data: [
            {
              id: "mem_1",
              user_sub: "usr_bouncer_pairwise_1",
              status: "active",
              role: { slug: "admin" },
              roles: [{ slug: "admin" }],
              created_at: Date.now(),
            },
          ],
        });
      }
      if (reqUrl === `${bouncerOrigin}/api/v1/orgs/org_semistrict/invitations` && method === "GET") {
        return Response.json({ object: "list", data: [] });
      }
      if (reqUrl === `${bouncerOrigin}/api/v1/orgs/org_semistrict/invitations` && method === "POST") {
        return Response.json(
          {
            id: "inv_test_1",
            invited_hint: "co***@example.com",
            role_slug: "member",
            role_slugs: ["member"],
            state: "pending",
            accept_invitation_url: `${bouncerOrigin}/invite?token=tok_abc`,
            expires_at: Date.now() + 86400_000,
            created_at: Date.now(),
          },
          { status: 201 },
        );
      }
      if (reqUrl === `${bouncerOrigin}/.well-known/jwks.json`) {
        return Response.json({ keys: [pubJwk] });
      }
      if (reqUrl === `${bouncerOrigin}/oauth/revoke`) {
        return Response.json({ revoked: true });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      // 1. Unauthenticated /auth/me returns authenticated: false
      const meBefore = await SELF.fetch(`${appOrigin}/auth/me`);
      expect(meBefore.status).toBe(200);
      expect(await meBefore.json()).toMatchObject({ authenticated: false });

      // 2. GET /auth/login registers Bouncer config, sets flg_oauth_tx cookie, redirects to Bouncer
      const loginRes = await SELF.fetch(`${appOrigin}/auth/login?return_to=/`, {
        redirect: "manual",
      });
      expect(loginRes.status).toBe(302);
      const location = new URL(loginRes.headers.get("Location")!);
      expect(location.origin).toBe(bouncerOrigin);
      expect(location.pathname).toBe("/oauth/authorize");
      expect(location.searchParams.get("client_id")).toBe(appOrigin);
      expect(location.searchParams.get("config_id")).toBe(configId);
      expect(location.searchParams.get("code_challenge_method")).toBe("S256");
      const state = location.searchParams.get("state")!;
      const txCookieHeader = loginRes.headers.get("Set-Cookie")!.split(";")[0]!;

      // 3. GET /auth/callback exchanges code, verifies ML-DSA-65 id_token, provisions UserDO/TenantDO/MemberDO
      const cbRes = await SELF.fetch(
        `${appOrigin}/auth/callback?code=bnc_code_123&state=${encodeURIComponent(state)}`,
        {
          headers: { Cookie: txCookieHeader },
          redirect: "manual",
        },
      );
      expect(cbRes.status).toBe(302);
      expect(cbRes.headers.get("Location")).toBe("/");
      const setCookies = cbRes.headers.getSetCookie();
      const sessionSetCookie = setCookies.find((c) => c.startsWith("flg_session="))!;
      // Browsers silently drop a cookie whose name + value exceeds 4096 bytes.
      expect(sessionSetCookie.length).toBeLessThan(4096);
      const sessionCookie = sessionSetCookie.split(";")[0]!;

      // 4. GET /auth/me with flg_session cookie returns synced Bouncer user + Semistrict org tenant
      const meAfter = await SELF.fetch(`${appOrigin}/auth/me`, {
        headers: { Cookie: sessionCookie },
      });
      expect(meAfter.status).toBe(200);
      const meBody = (await meAfter.json()) as {
        authenticated: boolean;
        user: { id: string; bouncerSub: string; orgName: string; roles: string[] };
        tenant: { tenantId: string; name: string };
      };
      expect(meBody.authenticated).toBe(true);
      expect(meBody.user.bouncerSub).toBe("usr_bouncer_pairwise_1");
      expect(meBody.user.orgName).toBe("Semistrict");
      expect(meBody.tenant.name).toBe("Semistrict");

      // 5. Console POST /api/console/databases creates a DB owned by the Bouncer user
      const createDbRes = await SELF.fetch(`${appOrigin}/api/console/databases`, {
        method: "POST",
        headers: {
          Cookie: sessionCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "bouncer-db" }),
      });
      expect(createDbRes.status).toBe(201);
      const createdDb = (await createDbRes.json()) as { id: string; name: string };
      expect(createdDb.id.startsWith("db_")).toBe(true);

      // 6. Direct Bearer Bouncer ML-DSA-65 ID token works on /auth/me and Cap'n Web /rpc!
      const bearerMe = await SELF.fetch(`${appOrigin}/auth/me`, {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      expect(bearerMe.status).toBe(200);
      const bearerBody = (await bearerMe.json()) as {
        authenticated: boolean;
        authMethod: string;
        tenant: { tenantId: string; databases: Array<{ id: string }> };
      };
      expect(bearerBody.authenticated).toBe(true);
      expect(bearerBody.authMethod).toBe("bearer");
      expect(bearerBody.tenant.tenantId).toBe(meBody.tenant.tenantId);
      expect(bearerBody.tenant.databases.some((d) => d.id === createdDb.id)).toBe(true);

      // 6b. Legacy classical ES256 token from Bouncer is strictly rejected
      const legacyMe = await SELF.fetch(`${appOrigin}/auth/me`, {
        headers: { Authorization: `Bearer ${legacyEs256IdToken}` },
      });
      expect(legacyMe.status).toBe(401);

      // 7. Console POST /api/console/agents creates a Bouncer static client and immediately mints an ML-DSA-65 at+jwt bearer token!
      const createAgentRes = await SELF.fetch(`${appOrigin}/api/console/agents`, {
        method: "POST",
        headers: {
          Cookie: sessionCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "pi-console-bot", kind: "coding", scopes: ["*"] }),
      });
      expect(createAgentRes.status).toBe(201);
      const createdAgent = (await createAgentRes.json()) as {
        clientId: string;
        clientSecret: string;
        accessToken: string;
        tokenEndpoint: string;
      };
      expect(createdAgent.clientId).toBe("cli_pi_console_1");
      expect(createdAgent.clientSecret).toBe("bcs_secret_initial_1");
      expect(createdAgent.accessToken).toBe(agentAtJwt);
      expect(createdAgent.tokenEndpoint).toBe(`${bouncerOrigin}/oauth/token`);
      expect(createdClientBody).toMatchObject({
        client_name: "pi-console-bot",
        client_type: "confidential",
        org_id: "org_semistrict",
        grant_types: ["client_credentials"],
        allowed_resources: [`${appOrigin}/mcp`, appOrigin],
        agent_kind: "coding",
      });

      // 7b. Immediately use that minted Bouncer bearer token on /mcp!
      const mcpRes = await SELF.fetch(`${appOrigin}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${createdAgent.accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: "tenant_overview", arguments: {} },
        }),
      });
      expect(mcpRes.status).toBe(200);
      expect(await mcpRes.text()).toContain("bouncer-db");

      // 7c. Rotate secret & mint fresh bearer token via Console endpoint
      const rotateRes = await SELF.fetch(
        `${appOrigin}/api/console/agents/cli_pi_console_1/token`,
        {
          method: "POST",
          headers: { Cookie: sessionCookie, "Content-Type": "application/json" },
          body: JSON.stringify({ rotate: true }),
        },
      );
      expect(rotateRes.status).toBe(200);
      const rotated = (await rotateRes.json()) as { rotated: boolean; clientSecret: string; accessToken: string };
      expect(rotated.rotated).toBe(true);
      expect(rotated.clientSecret).toBe("bcs_secret_rotated_2");
      expect(rotated.accessToken).toBe(agentAtJwt);

      // 7d. Landing page renders Console HTML with Bouncer OAuth clients & Mint Token button
      const homeRes = await SELF.fetch(`${appOrigin}/`, {
        headers: { Cookie: sessionCookie },
      });
      expect(homeRes.status).toBe(200);
      const homeHtml = await homeRes.text();
      expect(homeHtml).toContain("Flamingo Console");
      expect(homeHtml).toContain("bouncer-db");
      expect(homeHtml).toContain("cli_pi_console_1");
      expect(homeHtml).toContain("Mint Token");

      // 7d-2. Database Inspector SSR route renders database metadata & developer tabs for signed-in owner
      const inspectorRes = await SELF.fetch(`${appOrigin}/databases/${createdDb.id}`, {
        headers: { Cookie: sessionCookie },
      });
      expect(inspectorRes.status).toBe(200);
      const inspectorHtml = await inspectorRes.text();
      expect(inspectorHtml).toContain("bouncer-db");
      expect(inspectorHtml).toContain("Collections");
      expect(inspectorHtml).toContain("Checkpoints");

      // 7d-3. Hosted site viewed with the session cookie: the shell acts as the signed-in viewer.
      await newHttpBatchRpcSession<FlamingoRpcRootApi>(`${appOrigin}/rpc`)
        .authenticate({ tenantId: meBody.tenant.tenantId, token: idToken })
        .database(createdDb.id)
        .create("flamingo:pages", { route: "/", contentType: "text/html; charset=utf-8", body: "<h1>Team</h1>" });
      const siteShell = await SELF.fetch(`${appOrigin}/sites/${meBody.tenant.tenantId}/${createdDb.id}/`, {
        headers: { Cookie: sessionCookie, Accept: "text/html" },
      });
      expect(siteShell.status).toBe(200);
      const shellConfig = JSON.parse(
        /<script type="application\/json" id="flamingo-shell-config">(.*?)<\/script>/.exec(await siteShell.text())![1]!,
      ) as { viewer: { uid: string; name: string; principalType: string } };
      expect(shellConfig.viewer).toEqual({ uid: meBody.user.id, name: "Ramon", principalType: "user" });

      // The shell reaches the database through `site()` with the cookie (same-origin only).
      const siteRpc = (headers: Record<string, string>) =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>(new Request(`${appOrigin}/rpc`, { headers: { Cookie: sessionCookie, ...headers } }))
          .site({ tenantId: meBody.tenant.tenantId, databaseId: createdDb.id })
          .query({ collection: "flamingo:pages", collectionGroup: false, recursive: false, limit: 10, explain: false });
      expect((await siteRpc({ Origin: appOrigin })).records.map((r) => r.data.route)).toEqual(["/"]);
      // A cross-site request cannot use the cookie: it is anonymous, and the default rules deny it.
      await expect(siteRpc({ Origin: "https://evil.example" })).rejects.toThrow("RULE_DENIED");

      // Unauthenticated inspector request prompts for Bouncer login without leaking DB data
      const unauthInspectorRes = await SELF.fetch(`${appOrigin}/databases/${createdDb.id}`);
      expect(unauthInspectorRes.status).toBe(200);
      const unauthInspectorHtml = await unauthInspectorRes.text();
      expect(unauthInspectorHtml).toContain("Sign in to inspect database");
      expect(unauthInspectorHtml).not.toContain("bouncer-db");

      // 7e. Invite a coworker via Bouncer Org API from Console
      const invRes = await SELF.fetch(`${appOrigin}/api/console/orgs/invitations`, {
        method: "POST",
        headers: { Cookie: sessionCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ email: "coworker@example.com", role: "member" }),
      });
      expect(invRes.status).toBe(201);
      const invBody = (await invRes.json()) as { id: string; accept_invitation_url: string };
      expect(invBody.id).toBe("inv_test_1");
      expect(invBody.accept_invitation_url).toContain("/invite?token=");

      // 7f. Revoke agent in Bouncer
      const delAgentRes = await SELF.fetch(`${appOrigin}/api/console/agents/cli_pi_console_1`, {
        method: "DELETE",
        headers: { Cookie: sessionCookie },
      });
      expect(delAgentRes.status).toBe(200);
      expect(revokedClientId).toBe("cli_pi_console_1");

      // 8. Logout clears session cookie and ends the server-side session
      const logoutRes = await SELF.fetch(`${appOrigin}/auth/logout`, {
        method: "POST",
        headers: { Cookie: sessionCookie },
      });
      expect(logoutRes.status).toBe(200);
      expect(logoutRes.headers.get("Set-Cookie")).toContain("Max-Age=0");
      const meAfterLogout = await SELF.fetch(`${appOrigin}/auth/me`, {
        headers: { Cookie: sessionCookie },
      });
      expect(await meAfterLogout.json()).toMatchObject({ authenticated: false });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("keeps Bouncer browser sessions server-side across token refresh and organization switches", async () => {
    const bouncerKey = createMlDsa65TestKey("bouncer-session-key");
    const bouncerOrigin = "https://bouncer.semistrict.com";
    const appOrigin = "https://flamingo.test";
    // Same config id as the other Bouncer tests: the Worker caches it per issuer + origin.
    const configId = "cfg_test_flamingo_1";
    const nowSec = () => Math.floor(Date.now() / 1000);
    const idToken = (sub: string, orgId: string, orgName: string, exp: number) =>
      signMlDsa65TestJwt(
        bouncerKey.secretKey,
        { kid: bouncerKey.kid },
        { iss: bouncerOrigin, sub, aud: appOrigin, org_id: orgId, org_name: orgName, config_id: configId, exp },
      );
    const accessToken = (sub: string) =>
      signMlDsa65TestJwt(
        bouncerKey.secretKey,
        { typ: "at+jwt", kid: bouncerKey.kid },
        { iss: bouncerOrigin, sub, aud: appOrigin, client_id: appOrigin, actor_type: "user" },
      );

    let nextTokens: Record<string, string> = {};
    const grants: URLSearchParams[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (reqUrl === `${bouncerOrigin}/oauth/config`) return Response.json({ config_id: configId });
      if (reqUrl === `${bouncerOrigin}/oauth/token`) {
        grants.push(new URLSearchParams(String(init?.body)));
        return Response.json({ ...nextTokens, token_type: "Bearer", expires_in: 3600 });
      }
      if (reqUrl === `${bouncerOrigin}/.well-known/jwks.json`) return Response.json({ keys: [bouncerKey.jwk] });
      return origFetch(input, init);
    }) as typeof fetch;

    const me = async (cookie: string) => {
      const res = await SELF.fetch(`${appOrigin}/auth/me`, { headers: { Cookie: cookie } });
      return {
        setCookie: res.headers.get("Set-Cookie"),
        body: (await res.json()) as { authenticated: boolean; user?: { bouncerSub: string; orgName: string } },
      };
    };

    try {
      // Sign in with an ID token that expires within the refresh window (60s).
      nextTokens = {
        id_token: idToken("usr_session_a", "org_a", "Org A", nowSec() + 30),
        access_token: accessToken("usr_session_a"),
        refresh_token: "rt_1",
      };
      const loginRes = await SELF.fetch(`${appOrigin}/auth/login?return_to=/`, { redirect: "manual" });
      const state = new URL(loginRes.headers.get("Location")!).searchParams.get("state")!;
      const cbRes = await SELF.fetch(`${appOrigin}/auth/callback?code=c&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: loginRes.headers.get("Set-Cookie")!.split(";")[0]! },
        redirect: "manual",
      });
      const cookie = cbRes.headers.getSetCookie().find((c) => c.startsWith("flg_session="))!.split(";")[0]!;

      // The next read refreshes through Bouncer and updates the stored session in place.
      nextTokens = {
        id_token: idToken("usr_session_a", "org_a", "Org A", nowSec() + 3600),
        access_token: accessToken("usr_session_a"),
        refresh_token: "rt_2",
      };
      const refreshed = await me(cookie);
      expect(refreshed.body).toMatchObject({ authenticated: true, user: { bouncerSub: "usr_session_a", orgName: "Org A" } });
      expect(refreshed.setCookie).toMatch(/^flg_session=.*Max-Age=2592000/);
      expect(Object.fromEntries(grants.at(-1)!)).toMatchObject({
        grant_type: "refresh_token",
        refresh_token: "rt_1",
        organization_id: "org_a",
      });

      // The original cookie still points at the (now fresh) session: no second refresh.
      const grantCount = grants.length;
      expect((await me(cookie)).body).toMatchObject({ authenticated: true });
      expect(grants.length).toBe(grantCount);

      // Switching organization uses the rotated refresh token; a different pairwise sub moves the
      // session to that user's UserDO, so only the newly issued cookie works.
      nextTokens = {
        id_token: idToken("usr_session_b", "org_b", "Org B", nowSec() + 3600),
        access_token: accessToken("usr_session_b"),
        refresh_token: "rt_3",
      };
      const switchRes = await SELF.fetch(`${appOrigin}/api/console/orgs/switch`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ orgId: "org_b" }),
      });
      expect(await switchRes.json()).toMatchObject({ switched: true, orgId: "org_b", orgName: "Org B" });
      expect(Object.fromEntries(grants.at(-1)!)).toMatchObject({
        grant_type: "refresh_token",
        refresh_token: "rt_2",
        organization_id: "org_b",
      });
      const switchedCookie = switchRes.headers.get("Set-Cookie")!.split(";")[0]!;
      expect((await me(switchedCookie)).body).toMatchObject({
        authenticated: true,
        user: { bouncerSub: "usr_session_b", orgName: "Org B" },
      });
      expect((await me(cookie)).body).toMatchObject({ authenticated: false });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("supports $dbRef cross-database references with metadata enrichment, querying, and graceful dangling refs on DB delete", async () => {
    const ctx = await bootstrapTenantAndDb("dbref");
    const tenantStub = env.ORG_DO.getByName(doNames.org(ctx.tenantId));

    // Create a second database inside the same tenant
    const db2 = await tenantStub.createDatabase({
      name: "analytics-db",
      ownerId: ctx.ownerUserId,
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const ownerTenant = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc").authenticate({
          tenantId: ctx.tenantId,
          token: ctx.ownerKey,
        });

      // 1. Write record referencing db2 (whole DB + specific record path) -> auto-enriched with tenantId, name, linkedAt
      const created = await ownerTenant()
        .database(ctx.databaseId)
        .create("workspaces", {
          title: "Main Workspace",
          analyticsDb: { $dbRef: db2.id },
          featuredReport: { $dbRef: db2.id, path: "reports/q4" },
        });

      const refVal = created.data.analyticsDb as {
        $dbRef: string;
        tenantId: string;
        name: string;
        linkedAt: string;
      };
      expect(refVal.$dbRef).toBe(db2.id);
      expect(refVal.tenantId).toBe(ctx.tenantId);
      expect(refVal.name).toBe("analytics-db");
      expect(typeof refVal.linkedAt).toBe("string");

      const pathRefVal = created.data.featuredReport as {
        $dbRef: string;
        path: string;
        name: string;
      };
      expect(pathRefVal.$dbRef).toBe(db2.id);
      expect(pathRefVal.path).toBe("reports/q4");
      expect(pathRefVal.name).toBe("analytics-db");

      // 2. Query by $dbRef using indexed $eq filter
      const queried = await ownerTenant()
        .database(ctx.databaseId)
        .query({
          collection: "workspaces",
          collectionGroup: false,
          where: { analyticsDb: { $eq: db2.id } },
          limit: 10,
          explain: true,
        });
      expect(queried.records.length).toBe(1);
      expect(queried.records[0]!.id).toBe(created.id);
      expect(queried.explain?.indexUsed).toContain("analyticsDb");

      // 3. Unknown target DB -> rejected with NOT_FOUND; cross-tenant target -> rejected with TENANT_MISMATCH
      await expect(
        ownerTenant()
          .database(ctx.databaseId)
          .create("workspaces", { title: "Bad", analyticsDb: { $dbRef: "db_does_not_exist" } }),
      ).rejects.toThrow("NOT_FOUND");
      await expect(
        ownerTenant()
          .database(ctx.databaseId)
          .create("workspaces", {
            title: "CrossTenant",
            analyticsDb: { $dbRef: db2.id, tenantId: "tnt_other" },
          }),
      ).rejects.toThrow("TENANT_MISMATCH");

      // 4. Deleting db2 succeeds immediately (no delete blocking); reference stays dangling
      const delRes = await ownerTenant().deleteDatabase({
        databaseId: db2.id,
        confirmDatabaseId: db2.id,
      });
      expect(delRes.deleted).toBe(true);

      // 5. Updating an unrelated field on the record with a dangling $dbRef still succeeds gracefully
      const updated = await ownerTenant()
        .database(ctx.databaseId)
        .update(created.path, { title: "Renamed Workspace" });
      expect(updated.data.title).toBe("Renamed Workspace");
      expect((updated.data.analyticsDb as { $dbRef: string }).$dbRef).toBe(db2.id);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("verifies Bouncer OAuth 2.1 ML-DSA-65 at+jwt access tokens (user & agent) on /mcp and serves authoritative RFC 9728 & Bouncer-PQ metadata", async () => {
    const mcpKey = createMlDsa65TestKey("bouncer-mcp-key-1");
    const pubJwk = mcpKey.jwk;

    const bouncerOrigin = "https://bouncer.semistrict.com";
    const appOrigin = "https://flamingo.test";
    const resource = `${appOrigin}/mcp`;

    const userAccessToken = signMlDsa65TestJwt(
      mcpKey.secretKey,
      { typ: "at+jwt", kid: mcpKey.kid },
      {
        iss: bouncerOrigin,
        sub: "usr_ada_pairwise",
        aud: resource,
        client_id: "dcr_claude_code",
        scope: "openid offline_access",
        jti: "at_user_1",
        actor_type: "user",
        // User tokens are bound to Flamingo's own Bouncer config (shared test config id).
        config_id: "cfg_test_flamingo_1",
        role: "admin",
        roles: ["admin"],
        permissions: ["tenant:read", "db:manage", "data:read", "data:write"],
        org_id: "org_bouncer_mcp",
        org_name: "Bouncer MCP Org",
        name: "Ada Lovelace",
        preferred_username: "ada",
      },
    );

    const agentAccessToken = signMlDsa65TestJwt(
      mcpKey.secretKey,
      { typ: "at+jwt", kid: mcpKey.kid },
      {
        iss: bouncerOrigin,
        sub: "agt_cli_pi_durable",
        aud: resource,
        client_id: "cli_pi_durable",
        scope: "tenant:read data:read",
        jti: "at_agent_1",
        actor_type: "agent",
        role: "member",
        roles: ["member"],
        permissions: ["tenant:read", "data:read"],
        org_id: "org_bouncer_mcp",
        org_name: "Bouncer MCP Org",
        agent_name: "Pi Durable",
        agent_kind: "runtime",
      },
    );

    const idTokenNotAccess = signMlDsa65TestJwt(
      mcpKey.secretKey,
      { typ: "JWT", kid: mcpKey.kid },
      {
        iss: bouncerOrigin,
        sub: "usr_ada_pairwise",
        aud: resource,
        role: "admin",
      },
    );

    const wrongAudienceToken = signMlDsa65TestJwt(
      mcpKey.secretKey,
      { typ: "at+jwt", kid: mcpKey.kid },
      {
        iss: bouncerOrigin,
        sub: "usr_ada_pairwise",
        aud: "https://other.semistrict.com/mcp",
        actor_type: "user",
      },
    );

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (reqUrl === `${bouncerOrigin}/.well-known/jwks.json`) {
        return Response.json({ keys: [pubJwk] });
      }
      if (reqUrl === `${bouncerOrigin}/oauth/config`) {
        return Response.json({ config_id: "cfg_test_flamingo_1" });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      // 1. Unauthenticated /mcp returns 401 with RFC 9728 path-scoped WWW-Authenticate
      const unauth = await SELF.fetch(resource, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("WWW-Authenticate")).toContain(
        `resource_metadata="${appOrigin}/.well-known/oauth-protected-resource/mcp"`,
      );

      // 2. RFC 9728 metadata delegates to Bouncer and includes authoritative `bouncer.orgs: true`
      const prmRes = await SELF.fetch(`${appOrigin}/.well-known/oauth-protected-resource/mcp`);
      expect(prmRes.status).toBe(200);
      const prm = (await prmRes.json()) as {
        resource: string;
        authorization_servers: string[];
        bouncer: { orgs: boolean; origin: string; access_token_format: string };
      };
      expect(prm.resource).toBe(resource);
      expect(prm.authorization_servers).toEqual([bouncerOrigin]);
      expect(prm.bouncer.orgs).toBe(true);
      expect(prm.bouncer.origin).toBe(appOrigin);
      // Bouncer mints at+jwt (not opaque) access tokens for /mcp, which Flamingo verifies offline.
      expect(prm.bouncer.access_token_format).toBe("jwt");

      // 3. Reject id_token (typ: "JWT") and wrong audience on /mcp
      const badTyp = await SELF.fetch(resource, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${idTokenNotAccess}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(badTyp.status).toBe(401);

      const badAud = await SELF.fetch(resource, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${wrongAudienceToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(badAud.status).toBe(401);

      // 4. Interactive Bouncer user at+jwt creates a database over /mcp
      const createRes = await SELF.fetch(resource, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userAccessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "database_create", arguments: { name: "bouncer-mcp-db" } },
        }),
      });
      expect(createRes.status).toBe(200);
      const createBody = await createRes.text();
      expect(createBody).toContain("bouncer-mcp-db");

      // 5. Bouncer client_credentials agent at+jwt in the same org reads tenant_overview and sees the DB!
      const agentRes = await SELF.fetch(resource, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentAccessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "tenant_overview", arguments: {} },
        }),
      });
      expect(agentRes.status).toBe(200);
      const agentBody = await agentRes.text();
      expect(agentBody).toContain("Bouncer MCP Org");
      expect(agentBody).toContain("bouncer-mcp-db");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("broadcasts live presence across multiple users and tabs over hibernating WebSockets", async () => {
    const ctx = await bootstrapTenantAndDb("presence");

    const openPresenceWs = async (token: string) => {
      const res = await SELF.fetch(
        `https://flamingo.test/v1/tenants/${ctx.tenantId}/dbs/${ctx.databaseId}/realtime`,
        {
          headers: {
            Upgrade: "websocket",
            Authorization: `Bearer ${token}`,
          },
        },
      );
      expect(res.status).toBe(101);
      const ws = res.webSocket!;
      ws.accept();
      const frames: LiveQueryServerFrame[] = [];
      const waiters: Array<() => void> = [];
      ws.addEventListener("message", (evt) => {
        frames.push(JSON.parse(String(evt.data)) as LiveQueryServerFrame);
        while (waiters.length > 0) waiters.shift()!();
      });
      const waitForPresence = async (predicate: (f: Extract<LiveQueryServerFrame, { op: "presence" }>) => boolean) => {
        const deadline = Date.now() + 3000;
        while (true) {
          for (let i = frames.length - 1; i >= 0; i--) {
            const f = frames[i]!;
            if (f.op === "presence" && predicate(f)) return f;
          }
          if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for matching presence frame (got ${JSON.stringify(frames)})`);
          }
          await new Promise<void>((resolve) => {
            waiters.push(resolve);
            setTimeout(resolve, 25);
          });
        }
      };
      return { ws, frames, waitForPresence };
    };

    const s1 = await openPresenceWs(ctx.ownerKey);
    s1.ws.send(JSON.stringify({ op: "presence", page: "/", name: "Alice Rivera" }));
    const p1 = await s1.waitForPresence((f) => f.viewers.length === 1);
    expect(p1.selfId).toBe(ctx.ownerUserId);
    expect(p1.viewers[0]!.name).toBe("Alice Rivera");
    expect(p1.viewers[0]!.initials).toBe("AR");
    expect(p1.viewers[0]!.tabs).toBe(1);

    // Second user joins -> both sockets receive 2 viewers
    const s2 = await openPresenceWs(ctx.endUserKey);
    s2.ws.send(JSON.stringify({ op: "presence", page: "/", name: "Bob Chen" }));
    const [p1Both, p2Both] = await Promise.all([
      s1.waitForPresence((f) => f.viewers.length === 2),
      s2.waitForPresence((f) => f.viewers.length === 2),
    ]);
    expect(p1Both.selfId).toBe(ctx.ownerUserId);
    expect(p2Both.selfId).toBe(ctx.endUserId);
    expect(p1Both.viewers.map((v) => v.name)).toEqual(["Alice Rivera", "Bob Chen"]);

    // Second tab for Bob -> deduplicated with tabs: 2
    const s2Tab = await openPresenceWs(ctx.endUserKey);
    s2Tab.ws.send(JSON.stringify({ op: "presence", page: "/", name: "Bob Chen" }));
    const p1TwoTabs = await s1.waitForPresence(
      (f) => f.viewers.find((v) => v.id === ctx.endUserId)?.tabs === 2,
    );
    expect(p1TwoTabs.viewers.length).toBe(2);

    // Bob closes both tabs -> Alice sees only herself remaining
    s2Tab.ws.close(1000, "tab closed");
    await s1.waitForPresence(
      (f) => f.viewers.find((v) => v.id === ctx.endUserId)?.tabs === 1,
    );
    s2.ws.close(1000, "bob left");
    const p1Alone = await s1.waitForPresence((f) => f.viewers.length === 1);
    expect(p1Alone.viewers[0]!.id).toBe(ctx.ownerUserId);

    s1.ws.close(1000, "done");
  });

  it("supports atomic partial find/replace edits and text search on R2-backed $asset values", async () => {
    const ctx = await bootstrapTenantAndDb("asset-edit");

    // 1. Upload a JS asset (<1 MiB) and bind it to flamingo:pages/pg_app
    const uploadRes = await SELF.fetch(
      `https://flamingo.test/v1/tenants/${ctx.tenantId}/dbs/${ctx.databaseId}/assets/upload?filename=app.js`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ctx.ownerKey}`,
          "Content-Type": "application/javascript; charset=utf-8",
        },
        body: "const heading = 'Hello World';\nconsole.log(heading);\n",
      },
    );
    expect(uploadRes.status).toBe(201);
    const { assetId: origAssetId } = (await uploadRes.json()) as { assetId: string };

    // Also upload a binary PNG asset to verify binary partial-edit rejection
    const pngRes = await SELF.fetch(
      `https://flamingo.test/v1/tenants/${ctx.tenantId}/dbs/${ctx.databaseId}/assets/upload?filename=logo.png`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ctx.ownerKey}`,
          "Content-Type": "image/png",
        },
        body: new Uint8Array([137, 80, 78, 71]),
      },
    );
    expect(pngRes.status).toBe(201);
    const { assetId: pngAssetId } = (await pngRes.json()) as { assetId: string };

    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const rpc = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
          .database(ctx.databaseId);

      await rpc().create(
        "flamingo:pages",
        { route: "/app.js", contentType: "application/javascript; charset=utf-8", asset: { $asset: origAssetId } },
        { id: "pg_app" },
      );
      await rpc().create("media", { image: { $asset: pngAssetId } }, { id: "img_1" });

      // 2. Search/read text asset via Cap'n Web RPC
      const readRes = await rpc().readAssetText({
        path: "flamingo:pages/pg_app",
        field: "asset",
        query: "Hello",
      });
      expect(readRes.assetId).toBe(origAssetId);
      expect(readRes.filename).toBe("app.js");
      expect(readRes.matches?.[0]?.line).toBe(1);
      expect(readRes.content).toContain("Hello World");

      // 3. Apply partial find/replace edit atomically
      const editRes = await rpc().editAsset({
        path: "flamingo:pages/pg_app",
        field: "asset",
        edits: [{ target: "Hello World", replacement: "Hello Flamingo" }],
        ifVersion: 1,
      });
      expect(editRes.previousAssetId).toBe(origAssetId);
      expect(editRes.assetId).not.toBe(origAssetId);
      expect(editRes.replacements).toBe(1);
      expect(editRes.record.version).toBe(2);

      // 4. Hosted /sites/.../app.js immediately serves the edited JS to org members!
      const liveJs = await SELF.fetch(
        `https://flamingo.test/sites/${ctx.tenantId}/${ctx.databaseId}/app.js`,
        { headers: { Authorization: `Bearer ${ctx.ownerKey}` } },
      );
      expect(liveJs.status).toBe(200);
      expect(await liveJs.text()).toBe("const heading = 'Hello Flamingo';\nconsole.log(heading);\n");

      // 5. Missing target fails cleanly without modifying record version
      await expect(
        rpc().editAsset({
          path: "flamingo:pages/pg_app",
          field: "asset",
          edits: [{ target: "non-existent-token", replacement: "x" }],
        }),
      ).rejects.toThrow(/not found/);

      // 6. Binary asset rejects partial edits cleanly
      await expect(
        rpc().editAsset({
          path: "media/img_1",
          field: "image",
          edits: [{ target: "PNG", replacement: "JPG" }],
        }),
      ).rejects.toThrow(/binary/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("supports recursive subtree LiveQuery subscriptions, afterSeq catch-up, and SUBSCRIPTION_OVERFLOW rate-limit protection", async () => {
    const ctx = await bootstrapTenantAndDb("tree-sub");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    const rpc = () =>
      newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
        .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
        .database(ctx.databaseId);

    try {
      // Seed an initial board document
      await rpc().create("boards", { title: "Engineering" }, { id: "brd_1" });

      // Open WebSocket and subscribe recursively to boards/brd_1
      const wsRes = await SELF.fetch(
        `https://flamingo.test/v1/orgs/${ctx.tenantId}/dbs/${ctx.databaseId}/realtime`,
        {
          headers: {
            Upgrade: "websocket",
            Authorization: `Bearer ${ctx.ownerKey}`,
          },
        },
      );
      expect(wsRes.status).toBe(101);
      const ws = wsRes.webSocket!;
      ws.accept();

      const frames: LiveQueryServerFrame[] = [];
      ws.addEventListener("message", (evt) => {
        frames.push(JSON.parse(String(evt.data)) as LiveQueryServerFrame);
      });

      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "tree_1",
          collection: "boards/brd_1",
          recursive: true,
          includeInitial: true,
          maxEventsPerSecond: 100,
        }),
      );

      await vi.waitFor(() => {
        expect(frames.some((f) => f.op === "snapshot" && f.subId === "tree_1")).toBe(true);
      });
      const snap = frames.find((f) => f.op === "snapshot" && f.subId === "tree_1") as Extract<
        LiveQueryServerFrame,
        { op: "snapshot" }
      >;
      expect(snap.records.map((r) => r.path)).toEqual(["boards/brd_1"]);

      // Mutate: (1) board itself, (2) nested thread, (3) deeply nested reply, (4) unrelated board brd_2
      await rpc().update("boards/brd_1", { title: "Engineering v2" });
      await rpc().create("boards/brd_1/threads", { title: "Fix race", state: "open" }, { id: "t_1" });
      await rpc().create(
        "boards/brd_1/threads/t_1/replies",
        { body: "Investigating now" },
        { id: "r_1" },
      );
      await rpc().create("boards/brd_2/threads", { title: "Other board" }, { id: "t_other" });

      await vi.waitFor(() => {
        const treeEvents = frames.filter((f) => f.op === "event" && f.subId === "tree_1");
        expect(treeEvents.length).toBe(3);
      });
      const treeEventPaths = frames
        .filter((f): f is Extract<LiveQueryServerFrame, { op: "event" }> => f.op === "event" && f.subId === "tree_1")
        .map((f) => f.record.path);
      expect(treeEventPaths).toEqual([
        "boards/brd_1",
        "boards/brd_1/threads/t_1",
        "boards/brd_1/threads/t_1/replies/r_1",
      ]);

      // Now test rate-limit overflow with a tight cap (maxEventsPerSecond: 2) on a 7-record batch!
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "tight_1",
          collection: "boards/brd_1/threads",
          recursive: true,
          includeInitial: false,
          maxEventsPerSecond: 2,
        }),
      );
      await vi.waitFor(() => {
        expect(frames.some((f) => f.op === "subscribed" && f.subId === "tight_1")).toBe(true);
      });

      await rpc().batch(
        Array.from({ length: 7 }, (_, idx) => ({
          op: "create" as const,
          collection: "boards/brd_1/threads",
          id: `burst_${idx}`,
          data: { title: `Burst task ${idx}`, state: "open" },
        })),
      );

      // Each batch operation is delivered as it commits; every skipped update is reported.
      const tightOverflows = () =>
        frames.filter((f) => f.op === "overflow" && f.subId === "tight_1") as Array<
          Extract<LiveQueryServerFrame, { op: "overflow" }>
        >;
      await vi.waitFor(() => {
        expect(tightOverflows().reduce((n, f) => n + f.skipped, 0)).toBe(5);
      });
      const tightEvents = frames.filter((f) => f.op === "event" && f.subId === "tight_1");
      expect(tightEvents.length).toBe(2);
      for (const overflow of tightOverflows()) {
        expect([overflow.code, overflow.reason, overflow.resyncRequired]).toEqual(["SUBSCRIPTION_OVERFLOW", "rate_limit", true]);
      }

      // Test recursive queryTree via RPC directly
      const treeQuery = await rpc().query({
        collection: "boards/brd_1",
        collectionGroup: false,
        recursive: true,
        limit: 50,
        explain: true,
      });
      expect(treeQuery.records.length).toBeGreaterThanOrEqual(10);
      expect(treeQuery.records.some((r) => r.path === "boards/brd_1/threads/t_1/replies/r_1")).toBe(
        true,
      );
      expect(treeQuery.records.some((r) => r.path.startsWith("boards/brd_2"))).toBe(false);

      ws.close();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("supports opt-in FTS5 full-text search and Float32 vector similarity search with automatic backfill and Security Rules enforcement", async () => {
    const ctx = await bootstrapTenantAndDb("search-vec");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    const ownerRpc = () =>
      newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
        .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
        .database(ctx.databaseId);
    const userRpc = () =>
      newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
        .authenticate({ tenantId: ctx.tenantId, token: ctx.endUserKey })
        .database(ctx.databaseId);

    try {
      // 1. Insert records BEFORE opting into fullTextFields / vectorFields (tests automatic backfill!)
      await ownerRpc().create(
        "articles",
        {
          title: "OAuth Token Refresh Race",
          body: "How to eliminate concurrent token refresh collisions in distributed workers.",
          category: "auth",
          visibility: "public",
          embedding: [1, 0, 0, 0],
        },
        { id: "a_oauth" },
      );
      await ownerRpc().create(
        "articles",
        {
          title: "LiveQuery Backpressure",
          body: "Handling bursty realtime subscriptions with explicit overflow frames.",
          category: "realtime",
          visibility: "public",
          embedding: [0, 1, 0, 0],
        },
        { id: "a_realtime" },
      );
      await ownerRpc().create(
        "articles",
        {
          title: "Private OAuth Secret",
          body: "Confidential token refresh playbook only for the owner.",
          category: "auth",
          visibility: "private",
          owner: ctx.ownerUserId,
          embedding: [0.98, 0.2, 0, 0],
        },
        { id: "a_secret" },
      );

      // 2. Opt in to fullTextFields & vectorFields via rulesApply -> automatically backfills existing records!
      await ownerRpc()
        .admin()
        .rulesApply({
          rules: `match /articles/{id} {
  allow read: if request.auth.token.flamingo.org_member == true
    && (resource.data.visibility == 'public' || resource.data.owner == request.auth.uid);
  allow write: if request.auth.token.flamingo.org_member == true;
}`,
          fullTextFields: [{ match: "articles/{id}", fields: ["title", "body"] }],
          vectorFields: [{ match: "articles/{id}", fields: { embedding: { dimensions: 4, metric: "cosine" } } }],
        });

      // Rules are not filters: a search that also matches a_secret (its body mentions "token refresh") is rejected for the end-user
      // (Promise.resolve: capnweb RpcPromises are callable proxies, which `expect().rejects` would invoke)
      await expect(
        Promise.resolve(userRpc().query({
          collection: "articles",
          collectionGroup: false,
          recursive: false,
          search: { query: `"token refresh"` },
          limit: 10,
          explain: false,
        })),
      ).rejects.toThrow("RULE_DENIED");

      // 3. Full-text search (phrase + prefix) as end-user, constrained to public articles -> a_oauth
      const ftsRes = await userRpc().query({
        collection: "articles",
        collectionGroup: false,
        recursive: false,
        where: { visibility: { $eq: "public" } },
        search: { query: `"token refresh" oaut*` },
        limit: 10,
        explain: true,
      });
      expect(ftsRes.explain?.indexUsed).toBe("fts5_bm25");
      expect(ftsRes.records.map((r) => r.id)).toEqual(["a_oauth"]);
      expect(typeof ftsRes.records[0]!.score).toBe("number");

      // Owner sees BOTH a_oauth and a_secret on the same FTS query
      const ownerFts = await ownerRpc().query({
        collection: "articles",
        collectionGroup: false,
        recursive: false,
        search: { query: `"token refresh"` },
        limit: 10,
        explain: false,
      });
      expect(ownerFts.records.map((r) => r.id).sort()).toEqual(["a_oauth", "a_secret"]);

      // 4. Vector similarity search (cosine) -> ranked highest similarity first (owner bypasses rules)
      const vecRes = await ownerRpc().query({
        collection: "articles",
        collectionGroup: false,
        recursive: false,
        vector: { field: "embedding", values: [1, 0, 0, 0], minScore: 0.5 },
        limit: 10,
        explain: true,
      });
      expect(vecRes.explain?.indexUsed).toBe("idx_vec(embedding)");
      expect(vecRes.records.map((r) => r.id)).toEqual(["a_oauth", "a_secret"]);
      expect(vecRes.records[0]!.score).toBeCloseTo(1, 4);
      expect(vecRes.records[1]!.score).toBeGreaterThan(0.9);

      // End-user vector search must be constrained to documents the rules let them read
      await expect(
        Promise.resolve(userRpc().query({
          collection: "articles",
          collectionGroup: false,
          recursive: false,
          vector: { field: "embedding", values: [1, 0, 0, 0], minScore: 0.5 },
          limit: 10,
          explain: false,
        })),
      ).rejects.toThrow("RULE_DENIED");
      const userVecRes = await userRpc().query({
        collection: "articles",
        collectionGroup: false,
        recursive: false,
        where: { visibility: { $eq: "public" } },
        vector: { field: "embedding", values: [1, 0, 0, 0], minScore: 0.5 },
        limit: 10,
        explain: false,
      });
      expect(userVecRes.records.map((r) => r.id)).toEqual(["a_oauth"]);

      // Dimension mismatch on write or query fails cleanly with INVALID_QUERY
      await expect(
        ownerRpc().create("articles", { title: "Bad vec", embedding: [1, 2] }),
      ).rejects.toThrow(/expected 4 dimensions/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("replays missed events with afterSeq catch-up and emits backlog_expired SUBSCRIPTION_OVERFLOW when compacted", async () => {
    const ctx = await bootstrapTenantAndDb("after-seq");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    const rpc = () =>
      newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
        .authenticate({ tenantId: ctx.tenantId, token: ctx.ownerKey })
        .database(ctx.databaseId);

    try {
      // Create 5 sequential records inside a board tree (seqs 1..5)
      for (let i = 1; i <= 5; i++) {
        await rpc().create("boards/brd_1/threads", { title: `Task ${i}`, idx: i }, { id: `t_${i}` });
      }

      const wsRes = await SELF.fetch(
        `https://flamingo.test/v1/orgs/${ctx.tenantId}/dbs/${ctx.databaseId}/realtime`,
        {
          headers: {
            Upgrade: "websocket",
            Authorization: `Bearer ${ctx.ownerKey}`,
          },
        },
      );
      expect(wsRes.status).toBe(101);
      const ws = wsRes.webSocket!;
      ws.accept();

      const frames: LiveQueryServerFrame[] = [];
      ws.addEventListener("message", (evt) => {
        frames.push(JSON.parse(String(evt.data)) as LiveQueryServerFrame);
      });

      // 1. Reconnect afterSeq: 3 -> replays exactly t_4 and t_5 in order!
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "catchup_ok",
          collection: "boards/brd_1",
          recursive: true,
          afterSeq: 3,
          includeInitial: false,
        }),
      );
      await vi.waitFor(() => {
        expect(frames.filter((f) => f.op === "event" && f.subId === "catchup_ok").length).toBe(2);
      });
      const replayedIds = frames
        .filter((f): f is Extract<LiveQueryServerFrame, { op: "event" }> => f.op === "event" && f.subId === "catchup_ok")
        .map((f) => f.record.id);
      expect(replayedIds).toEqual(["t_4", "t_5"]);

      // 2. Reconnect afterSeq: 1 with maxEventsPerSecond: 2 (4 missed events -> 2 delivered + 2 skipped rate_limit overflow!)
      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "catchup_cap",
          collection: "boards/brd_1",
          recursive: true,
          afterSeq: 1,
          includeInitial: false,
          maxEventsPerSecond: 2,
        }),
      );
      await vi.waitFor(() => {
        expect(frames.some((f) => f.op === "overflow" && f.subId === "catchup_cap")).toBe(true);
      });
      const capEvents = frames.filter((f) => f.op === "event" && f.subId === "catchup_cap");
      const capOverflow = frames.find((f) => f.op === "overflow" && f.subId === "catchup_cap") as Extract<
        LiveQueryServerFrame,
        { op: "overflow" }
      >;
      expect(capEvents.length).toBe(2);
      expect(capOverflow.code).toBe("SUBSCRIPTION_OVERFLOW");
      expect(capOverflow.reason).toBe("rate_limit");
      expect(capOverflow.skipped).toBe(2);

      // 3. Compact _change_log past seq 3, then reconnect with afterSeq: 1 -> backlog_expired overflow!
      const dbStub = env.DATABASE_DO.getByName(doNames.database(ctx.tenantId, ctx.databaseId));
      await runInDurableObject(dbStub, async (_instance, state) => {
        state.storage.sql.exec("DELETE FROM _change_log WHERE seq <= 3");
      });

      ws.send(
        JSON.stringify({
          op: "subscribe",
          subId: "catchup_expired",
          collection: "boards/brd_1",
          recursive: true,
          afterSeq: 1,
          includeInitial: false,
        }),
      );
      await vi.waitFor(() => {
        expect(frames.some((f) => f.op === "overflow" && f.subId === "catchup_expired")).toBe(true);
      });
      const expOverflow = frames.find((f) => f.op === "overflow" && f.subId === "catchup_expired") as Extract<
        LiveQueryServerFrame,
        { op: "overflow" }
      >;
      expect(expOverflow.code).toBe("SUBSCRIPTION_OVERFLOW");
      expect(expOverflow.reason).toBe("backlog_expired");
      expect(expOverflow.skipped).toBe(4);
      expect(expOverflow.resyncRequired).toBe(true);

      ws.close();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("serves /.well-known/bouncer.json and signs verifiable Post-Quantum ML-DSA-65 Bouncer-PQ origin assertions", async () => {
    const appOrigin = "https://flamingo.test";
    // Bouncer fetches this unauthenticated and follows no redirects.
    const wkRes = await SELF.fetch(`${appOrigin}/.well-known/bouncer.json`, { redirect: "manual" });
    expect(wkRes.status).toBe(200);
    expect(wkRes.headers.get("Content-Type")).toBe("application/json");
    expect(wkRes.headers.get("Cache-Control")).toBe("public, max-age=300");
    const wk = (await wkRes.json()) as Record<string, unknown> & {
      origin: string;
      orgs: boolean;
      keys: BouncerPqPublicKeyEntry[];
    };
    expect(wk.origin).toBe(appOrigin);
    expect(wk.orgs).toBe(true);
    // The key derived from vitest.config.ts's test BOUNCER_ORIGIN_SEED.
    expect(wk.keys.map(({ kid, alg, use }) => ({ kid, alg, use }))).toEqual([
      { kid: "pq_06HlHs9JG3nK", alg: "ML-DSA-65", use: "sig" },
    ]);
    // Admins are never published.
    expect(Object.keys(wk).filter((k) => k.includes("admin"))).toEqual([]);

    // With BOUNCER_ORIGIN_SEED configured, /.well-known/bouncer.json publishes the ML-DSA-65 key
    // and origin verification sends a request-bound Bouncer-PQ ML-DSA-65 assertion signed by it.
    const seed = new Uint8Array(32);
    crypto.getRandomValues(seed);
    const pqEnv = {
      ...env,
      BOUNCER_ORIGIN_SEED: `bqs_${toB64Url(seed)}`,
      BOUNCER_REQUIRE_PQ_APP_AUTH: "true",
    };

    const pqDoc = (await buildWellKnownBouncerJson(pqEnv, appOrigin)) as {
      origin: string;
      require_pq_app_auth: boolean;
      request_name: boolean;
      request_username: boolean;
      keys: BouncerPqPublicKeyEntry[];
    };
    expect(pqDoc.origin).toBe(appOrigin);
    expect(pqDoc.require_pq_app_auth).toBe(true);
    expect(pqDoc.request_name).toBe(true);
    expect(pqDoc.request_username).toBe(true);
    expect(pqDoc.keys.length).toBe(1);
    const pubEntry = pqDoc.keys[0]!;
    expect(pubEntry.alg).toBe("ML-DSA-65");
    expect(pubEntry.use).toBe("sig");
    expect(pubEntry.kid.startsWith("pq_")).toBe(true);

    // RFC 9728 metadata carries the same origin key, so Bouncer can discover it there too.
    const pqPrm = (await buildProtectedResourceMetadata(pqEnv, appOrigin)) as {
      resource: string;
      bouncer: { origin: string; require_pq_app_auth: boolean; keys: BouncerPqPublicKeyEntry[] };
    };
    expect(pqPrm.resource).toBe(`${appOrigin}/mcp`);
    expect(pqPrm.bouncer.origin).toBe(appOrigin);
    expect(pqPrm.bouncer.require_pq_app_auth).toBe(true);
    expect(pqPrm.bouncer.keys).toEqual([pubEntry]);

    const targetUrl = "https://bouncer.semistrict.com/api/v1/origin/verify";
    let verifyRequest: { authorization: string; body: string } | null = null;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (reqUrl === targetUrl && init?.method === "POST") {
        verifyRequest = {
          authorization: new Headers(init.headers).get("Authorization") ?? "",
          body: String(init.body),
        };
        return Response.json({ verified: true, origin: appOrigin, kid: pubEntry.kid });
      }
      return origFetch(input, init);
    }) as typeof fetch;
    try {
      const bouncer = getBouncerClient(pqEnv, appOrigin);
      await bouncer.verifyOrigin({ name: "Flamingo" });
    } finally {
      globalThis.fetch = origFetch;
    }

    const sent = verifyRequest as { authorization: string; body: string } | null;
    expect(sent?.body).toBe(JSON.stringify({ name: "Flamingo" }));
    expect(sent?.authorization.startsWith(`${PQ_AUTH_SCHEME} `)).toBe(true);
    const assertion = await verifyAppAuthToken(
      sent!.authorization.slice(PQ_AUTH_SCHEME.length + 1),
      pubEntry.public_key,
      {
        expectedOrigin: appOrigin,
        expectedIssuer: "https://bouncer.semistrict.com",
        expectedMethod: "POST",
        expectedUrl: targetUrl,
        expectedBody: sent!.body,
      },
    );
    expect(assertion.kid).toBe(pubEntry.kid);
    expect(assertion.htu).toBe(targetUrl);
    expect(assertion.jti.startsWith("pqa_")).toBe(true);
  });
});
