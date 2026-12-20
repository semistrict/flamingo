import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "./env.ts";
import { describe, expect, it, vi } from "vitest";
import { generateKeyPair, SignJWT } from "jose";
import { newHttpBatchRpcSession } from "capnweb";
import {
  createId,
  doNames,
  MAX_QUERY_SCAN_DOCUMENTS,
  parseErrorEnvelope,
  type AuthContext,
  type FlamingoRpcRootApi,
  type LiveQueryServerFrame,
  type DatabaseCopyPage,
  type LogsWatchResponse,
  type QueryResponse,
  type RecordEnvelope,
  RESTORE_WINDOW_MS,
} from "@flamingo/protocol";
import { DEFAULT_RULES_SOURCE } from "@flamingo/core";
import { FLAMINGO_BOUNCER_APPEARANCE, getBouncerClient } from "../src/bouncer.ts";
import { dueTasks, holdAlarms, runAlarm, statementsDuring } from "./encryption-helpers.ts";
import { mintSitePreviewToken, SITE_PREVIEW_COOKIE } from "../src/sites/preview-token.ts";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer, SESSION_COOKIE, sessionCookieFrom } from "./fake-bouncer.ts";
import { createMlDsa65TestKey, signMlDsa65TestJwt, toB64Url } from "./ml-dsa-jwt.ts";
import { BINDING_SOCKET_HEADER } from "../src/realtime-headers.ts";
import { BUILTIN_STARTER_TEMPLATES } from "../src/starters.ts";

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
  async function bootstrapOrgAndDb(label: string, opts?: { opsLimit?: number; admin?: boolean; userScopes?: string[] }) {
    const orgId = createId("org");
    const ownerUserId = createId("user");
    const endUserId = createId("user");

    // 1. Initialize OrgDO, UserDO, MemberDOs via native Workers RPC
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({ orgId, name: `Acme ${label}`, opsLimit: opts?.opsLimit ?? 1000 });

    const ownerUserStub = env.USER_DO.getByName(doNames.user(ownerUserId));
    await ownerUserStub.upsertUser({ userId: ownerUserId, displayName: "Alice" });
    await ownerUserStub.linkOrg(orgId);

    const ownerMemberStub = env.MEMBER_DO.getByName(doNames.member(orgId, ownerUserId));
    await ownerMemberStub.upsertMember({
      orgId,
      principalId: ownerUserId,
      principalType: "user",
      roles: opts?.admin ? ["admin"] : ["member"],
      dbGrants: ["*"],
    });

    const endUserMemberStub = env.MEMBER_DO.getByName(doNames.member(orgId, endUserId));
    await endUserMemberStub.upsertMember({
      orgId,
      principalId: endUserId,
      principalType: "user",
      roles: ["member"],
      dbGrants: ["*"],
    });

    const ownerKey = await orgStub.issueApiKey({
      principalId: ownerUserId,
      principalType: "user",
      scopes: ["*"],
    });
    const endUserKey = await orgStub.issueApiKey({
      principalId: endUserId,
      principalType: "user",
      scopes: opts?.userScopes ?? ["data:read", "data:write", "assets:write", "sessions:write"],
    });

    // Register a first-class runtime Agent (gets its own MemberDO + OAuth 2.1 client credentials)
    const agentCreds = await orgStub.registerAgent({
      name: "planner-bot",
      kind: "runtime",
      scopes: ["org:read", "data:read", "data:write", "sessions:write", "assets:write", "billing:read"],
    });

    // Owner creates a database -> automatically becomes the database-scoped `owner`
    const dbMeta = await orgStub.createDatabase({
      name: `app-${label}`,
      ownerId: ownerUserId,
    });

    return {
      orgId,
      databaseId: dbMeta.id,
      ownerUserId,
      endUserId,
      ownerKey: ownerKey.apiKey,
      endUserKey: endUserKey.apiKey,
      agentCreds,
    };
  }

  it("requires database ownership and operation-specific scopes across /rpc", async () => {
    const ctx = await bootstrapOrgAndDb("rpc-authority", { userScopes: ["db:manage", "org:read", "billing:read"] });
    const { orgId, databaseId } = ctx;
    const org = env.ORG_DO.getByName(doNames.org(orgId));
    const ownerKey = async (scopes: string[]) =>
      (await org.issueApiKey({ principalId: ctx.ownerUserId, principalType: "user", scopes })).apiKey;
    const readOnly = await ownerKey(["data:read"]);
    const rulesReader = await ownerKey(["rules:read"]);
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    try {
      const rpc = (token: string) =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>(APP_ORIGIN + "/rpc").authenticate({ orgId, token });
      const member = () => rpc(ctx.endUserKey);
      const reader = () => rpc(readOnly).database(databaseId);
      const denied = (request: PromiseLike<unknown>) => expect(Promise.resolve(request)).rejects.toThrow("FORBIDDEN_SCOPE");
      await denied(member().renameDatabase({ databaseId, name: "unauthorized" }));
      await denied(member().moveDatabases({ databaseIds: [databaseId], folderId: null }));
      await denied(member().deleteDatabase({ databaseId, confirmDatabaseId: databaseId }));
      await denied(member().createFolder({ name: "unauthorized" }));
      await denied(member().auditLog());
      await denied(member().usageReport());
      await denied(rpc(readOnly).renameDatabase({ databaseId, name: "unauthorized" }));
      await denied(reader().create("notes", {}, { id: "blocked" }));
      await denied(reader().batch([{ op: "create", collection: "notes", data: {} }]));
      await denied(reader().admin().rulesApply({ rules: SESSION_TASK_RULES }));
      await denied(reader().admin().setRole(ctx.endUserId, ["owner"]));
      await denied(reader().admin().rollback("blocked"));
      expect(await reader().get("notes/blocked")).toBeNull();
      const rules = () => rpc(rulesReader).database(databaseId).admin();
      expect((await rules().rulesGet()).version).toBe(1);
      await denied(rules().rulesApply({ rules: SESSION_TASK_RULES }));
      await denied(rules().setRole(ctx.endUserId, ["owner"]));
      await denied(rules().checkpoint());
      expect((await org.getDatabaseMeta(databaseId))?.name).toBe("app-rpc-authority");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("binds a harness thread to one session per principal and database and attributes ordinary writes", async () => {
    const ctx = await bootstrapOrgAndDb("thread");
    const call = async (name: string, input: object = {}, token = ctx.ownerKey, thread = "thread-a") => {
      const res = await SELF.fetch("https://flamingo.test/v1/commands/" + name, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "X-Flamingo-Thread": thread },
        body: JSON.stringify({ databaseId: ctx.databaseId, ...input }),
      });
      const answer = await res.json();
      expect(res.status, JSON.stringify(answer)).toBe(200);
      return answer;
    };
    const started = await Promise.all([call("session_start", { name: "Invoices" }), call("session_start", { name: "Invoices" })]);
    expect(started[0]).toMatchObject({ name: "Invoices", status: "active" });
    expect(started[1]).toEqual(started[0]);
    const { pageAuthoring, ...session } = started[0] as { pageAuthoring: unknown; id: string };
    expect(pageAuthoring).toMatchObject({ appearance: "system", guide: expect.stringContaining("org inspect theme") });
    expect(await call("session_status")).toEqual(session);
    expect(await call("session_status", {}, ctx.ownerKey, "thread-b")).toBeNull();
    expect(await call("session_status", {}, ctx.endUserKey)).toBeNull();
    expect(await call("session_ls", {}, ctx.endUserKey)).toEqual([]);
    const other = await env.ORG_DO.getByName(doNames.org(ctx.orgId)).createDatabase({ name: "Other", ownerId: ctx.ownerUserId });
    expect(await call("session_status", { databaseId: other.id })).toBeNull();
    await call("records_mutate", { operations: [{ op: "create", collection: "tasks", data: { by: { $identity: true } } }] });
    expect(await call("records_query", { collection: "tasks" })).toMatchObject({
      records: [{ sessionId: session.id }],
    });
    expect(await call("session_ls")).toEqual([session]);
    const { id } = session;
    const denied = await SELF.fetch("https://flamingo.test/v1/commands/sessions_manage", {
      method: "POST",
      headers: { Authorization: "Bearer " + ctx.endUserKey, "Content-Type": "application/json" },
      body: JSON.stringify({ databaseId: ctx.databaseId, action: "add_participant", sessionId: id, participantId: ctx.endUserId }),
    });
    expect(await denied.json()).toMatchObject({ error: { code: "SESSION_FORBIDDEN" } });
    await call("session_end");
    expect(await call("session_status")).toBeNull();
    expect(await call("session_ls")).toMatchObject([{ id, status: "closed" }]);
    expect(await call("session_start")).not.toMatchObject({ id });
  });

  it("supports Cap'n Web promise pipelining, database-scoped owner roles, Security Rules, AgentSessions (0..N humans), and quota accounting", async () => {
    const ctx = await bootstrapOrgAndDb("core");

    // Override global fetch to route through Cloudflare test SELF worker
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      // 1. Database creator (owner) applies Security Rules via Cap'n Web pipelining
      const ownerRoot = newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc");
      const admin = ownerRoot
        .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
        .database(ctx.databaseId)
        .admin();
      const applyRes = await admin.rulesApply({
        rules: SESSION_TASK_RULES,
        indexes: [],
        indexedFields: [{ match: "sessions/{sessionId}/tasks/{taskId}", fields: ["status"] }],
      });
      expect(applyRes.version).toBe(2);

      // End-user (not an owner) cannot acquire `db.admin()` capability!
      const userRoot = newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc");
      const userDb = userRoot
        .authenticate({ orgId: ctx.orgId, token: ctx.endUserKey })
        .database(ctx.databaseId);
      await expect(userDb.admin().rulesGet()).rejects.toThrow("FORBIDDEN_SCOPE");

      // 2. Create a first-class AgentSession with 0 humans initially, then add endUserId
      const sesRoot = newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc");
      const sesDb = sesRoot
        .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
        .database(ctx.databaseId);
      const session = await sesDb.createSession({
        agentId: ctx.agentCreds.agentId,
        participants: [],
        metadata: { mode: "autonomous" },
      });
      expect(session.participants).toEqual([]);

      const addRoot = newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc");
      const updatedSes = await addRoot
        .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
        .database(ctx.databaseId)
        .addSessionParticipant(session.id, ctx.endUserId);
      expect(updatedSes.participants).toEqual([ctx.endUserId]);

      const inSession = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: ctx.endUserKey, sessionId: session.id })
          .database(ctx.databaseId, { sessionId: session.id });
      const outsideSession = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: ctx.endUserKey })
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
        .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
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
      expect(active.indexedFields).toEqual([{ match: "sessions/{sessionId}/tasks/{taskId}", fields: ["status"] }]);

      // 7. rules_test simulates callers against active or draft rules with a rule trace
      const adminRpc = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
          .database(ctx.databaseId)
          .admin();
      const nonParticipantTest = await adminRpc().rulesTest({
        method: "get",
        path: created.path,
        auth: { uid: "usr_other_member" },
      });
      expect(nonParticipantTest.allowed).toBe(false);
      expect(nonParticipantTest.bypass).toBe(null);
      expect(nonParticipantTest.evaluations.map((e) => [e.line, e.result])).toEqual([[7, false]]);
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
      expect(ownerTest).toEqual({ allowed: true, bypass: "owner", evaluations: [], diagnostics: [] });

      // 8. Invalid rules: rules_plan reports positioned diagnostics, rules_apply rejects with INVALID_RULES
      const badRules = "match /things/{id} {\n  allow read: if nope;\n}";
      const plan = await adminRpc().rulesPlan({ rules: badRules });
      expect(plan).toEqual({
        valid: false,
        diagnostics: [{ message: "Unknown variable 'nope'", line: 2, column: 18 }],
        indexCount: 0,
        indexedFieldCount: 0,
      });
      await expect(adminRpc().rulesApply({ rules: badRules })).rejects.toThrow("INVALID_RULES");

      // 9. Flush usage outbox from DatabaseDO -> OrgDO and verify billing ledger
      const dbStub = env.DATABASE_DO.getByName(doNames.database(ctx.orgId, ctx.databaseId));
      const flushed = await dbStub.flushUsageOutbox();
      expect(flushed.flushed).toBeGreaterThan(0);

      const orgStub = env.ORG_DO.getByName(doNames.org(ctx.orgId));
      const report = await orgStub.getUsageReport({ databaseId: ctx.databaseId });
      expect(report.totals["op.write"]).toBeGreaterThanOrEqual(1);
      expect(report.totals["op.read"]).toBeGreaterThanOrEqual(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("serves LiveQuery listeners only when every matching document satisfies `allow list`", async () => {
    const ctx = await bootstrapOrgAndDb("live-rules");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    try {
      const owner = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
          .database(ctx.databaseId);
      await owner().admin().rulesApply({
        rules: `match /notes/{noteId} {
  allow read: if resource.data.owner == request.auth.uid;
}`,
      });
      const mine = await owner().create("notes", { owner: ctx.endUserId, text: "mine" });
      await owner().create("notes", { owner: ctx.ownerUserId, text: "not mine" });

      const wsRes = await SELF.fetch(
        `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/realtime`,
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

      // Claiming to be a binding's watch socket (trusted: no rules) changes nothing from outside.
      const claimedRes = await SELF.fetch(`https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/realtime`, {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${ctx.endUserKey}`, [BINDING_SOCKET_HEADER]: "1" },
      });
      const claimed = claimedRes.webSocket!;
      claimed.accept();
      const claimedDenied = new Promise<LiveQueryServerFrame>((resolve) =>
        claimed.addEventListener("message", (evt) => resolve(JSON.parse(String(evt.data)) as LiveQueryServerFrame), { once: true }),
      );
      claimed.send(JSON.stringify({ op: "subscribe", subId: "all", collection: "notes", collectionGroup: false, includeInitial: true }));
      expect(await claimedDenied).toMatchObject({ op: "error", code: "RULE_DENIED" });
      claimed.close();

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

  it("refuses a full-text search over MAX_QUERY_SCAN_DOCUMENTS matches before ranking any", async () => {
    const ctx = await bootstrapOrgAndDb("search-cap");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    try {
      const owner = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
          .database(ctx.databaseId);
      const dbStub = env.DATABASE_DO.getByName(doNames.database(ctx.orgId, ctx.databaseId));
      const search = () =>
        owner().query({ collection: "orders", collectionGroup: false, search: { query: "common" }, limit: 10, explain: true });
      const ranksMatches = (statement: string) => statement.includes("bm25(");

      // The (empty) database indexes `status` for search; then one match more than a query may read,
      // written in bulk exactly as indexing each document would have.
      await owner().admin().rulesApply({
        rules: DEFAULT_RULES_SOURCE,
        fullTextFields: [{ match: "orders/{orderId}", fields: ["status"] }],
      });
      await runInDurableObject(dbStub, (_instance, state) => {
        const now = new Date().toISOString();
        for (let i = 0; i <= MAX_QUERY_SCAN_DOCUMENTS; i++) {
          const id = `o${String(i).padStart(5, "0")}`;
          state.storage.sql.exec(
            `INSERT INTO _records (collection_path, collection_name, id, path, data_json, owner_id, created_at, updated_at)
             VALUES ('orders', 'orders', ?, ?, ?, ?, ?, ?)`,
            id,
            `orders/${id}`,
            JSON.stringify({ status: "common", n: i }),
            ctx.ownerUserId,
            now,
            now,
          );
          state.storage.sql.exec(
            "INSERT INTO _fts_entries (record_path, collection_path, collection_name, field, content) VALUES (?, 'orders', 'orders', 'status', 'common')",
            `orders/${id}`,
          );
        }
      });

      // Refused from a count of the matching documents: none is ranked.
      const refused: unknown[] = [];
      const refusedStatements = await statementsDuring(dbStub, async () => {
        refused.push(
          await search().then(
            () => expect.unreachable("search should fail"),
            (e: unknown) => parseErrorEnvelope(JSON.parse((e as Error).message)),
          ),
        );
      });
      expect(refused[0]).toMatchObject({ code: "SCAN_LIMIT_EXCEEDED", details: { limit: MAX_QUERY_SCAN_DOCUMENTS, indexUsed: "fts5_bm25" } });
      expect(refusedStatements.some(ranksMatches)).toBe(false);

      // Exactly at the limit, every match is ranked and the search answers.
      await owner().delete(`orders/o${String(MAX_QUERY_SCAN_DOCUMENTS).padStart(5, "0")}`);
      const ranked: { records: unknown[]; explain?: { indexUsed: string; rowsScanned: number } }[] = [];
      const rankedStatements = await statementsDuring(dbStub, async () => ranked.push(await search()));
      expect([ranked[0]!.records.length, ranked[0]!.explain?.indexUsed, ranked[0]!.explain?.rowsScanned]).toEqual([
        10,
        "fts5_bm25",
        MAX_QUERY_SCAN_DOCUMENTS,
      ]);
      expect(rankedStatements.some(ranksMatches)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("indexes only declared fields and caps every query at MAX_QUERY_SCAN_DOCUMENTS candidates", async () => {
    const ctx = await bootstrapOrgAndDb("scan-cap");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    try {
      const owner = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
          .database(ctx.databaseId);
      const query = (where?: Record<string, unknown>, extra?: { collectionGroup?: boolean; collection?: string }) =>
        owner().query({
          collection: extra?.collection ?? "orders",
          collectionGroup: extra?.collectionGroup ?? false,
          ...(where ? { where } : {}),
          limit: 10,
          explain: true,
        });
      /** The canonical error envelope a failed RPC carries. */
      const rejection = async (pending: Promise<unknown>) => {
        const err = await Promise.resolve(pending).then(
          () => expect.unreachable("query should fail"),
          (e: unknown) => e as Error,
        );
        return parseErrorEnvelope(JSON.parse(err.message))!;
      };

      // Exactly MAX_QUERY_SCAN_DOCUMENTS orders (written in bulk; queries never look at how).
      await runInDurableObject(env.DATABASE_DO.getByName(doNames.database(ctx.orgId, ctx.databaseId)), (_instance, state) => {
        const now = new Date().toISOString();
        for (let i = 0; i < MAX_QUERY_SCAN_DOCUMENTS; i++) {
          const id = `o${String(i).padStart(5, "0")}`;
          const data = { status: i === 0 ? "rare" : "common", address: { city: i % 2 === 0 ? "Porto" : "Lisbon" }, n: i };
          state.storage.sql.exec(
            `INSERT INTO _records (collection_path, collection_name, id, path, data_json, owner_id, created_at, updated_at)
             VALUES ('orders', 'orders', ?, ?, ?, ?, ?, ?)`,
            id,
            `orders/${id}`,
            JSON.stringify(data),
            ctx.ownerUserId,
            now,
            now,
          );
        }
      });

      // At the limit a scan succeeds; an equality on an undeclared field scans the collection.
      const all = await query();
      expect([all.records.length, all.explain]).toMatchObject([
        10,
        { indexUsed: "collection_scan", rowsScanned: MAX_QUERY_SCAN_DOCUMENTS, scanLimit: MAX_QUERY_SCAN_DOCUMENTS },
      ]);
      const rare = await query({ status: "rare" });
      expect([rare.records.map((r) => r.id), rare.explain?.indexUsed, rare.explain?.rowsScanned]).toEqual([
        ["o00000"],
        "collection_scan",
        MAX_QUERY_SCAN_DOCUMENTS,
      ]);
      // An id equality is a point read.
      const byId = await query({ id: "o04999" });
      expect([byId.records.map((r) => r.data.n), byId.explain?.indexUsed, byId.explain?.rowsScanned]).toEqual([
        [4999],
        "records_pk(id)",
        1,
      ]);

      // One more document: scanning now fails, with nothing returned and the fix in the details.
      await owner().create("orders", { status: "common", address: { city: "Lisbon" }, n: 5000 }, { id: "o05000" });
      const tooMany = await rejection(query({ status: "rare" }));
      expect(tooMany).toMatchObject({
        code: "SCAN_LIMIT_EXCEEDED",
        retryable: false,
        details: {
          limit: MAX_QUERY_SCAN_DOCUMENTS,
          scope: { kind: "collection", collectionPath: "orders" },
          indexUsed: "collection_scan",
          indexableFields: [],
          suggestedIndexedFields: { match: "orders/{ordersId}", fields: ["status"] },
        },
      });
      expect(tooMany.hint).toContain("indexedFields");
      // It is refused from a count: no document is read for a scan over the limit (a query within it reads them).
      const ordersDb = env.DATABASE_DO.getByName(doNames.database(ctx.orgId, ctx.databaseId));
      const readsDocuments = (statement: string) => /SELECT \* FROM _records/.test(statement);
      expect((await statementsDuring(ordersDb, () => rejection(query({ status: "rare" })))).some(readsDocuments)).toBe(false);
      expect((await statementsDuring(ordersDb, () => query({ id: "o00000" }))).some(readsDocuments)).toBe(true);

      // A LiveQuery subscription is a query too.
      const wsRes = await SELF.fetch(`https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/realtime`, {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${ctx.ownerKey}` },
      });
      const ws = wsRes.webSocket!;
      ws.accept();
      const frame = new Promise<LiveQueryServerFrame>((resolve) =>
        ws.addEventListener("message", (evt) => resolve(JSON.parse(String(evt.data)) as LiveQueryServerFrame), { once: true }),
      );
      ws.send(JSON.stringify({ op: "subscribe", subId: "orders", collection: "orders", collectionGroup: false, includeInitial: true }));
      const subscribeFailure = await frame;
      expect(subscribeFailure.op === "error" && [subscribeFailure.subId, subscribeFailure.code]).toEqual([
        "orders",
        "SCAN_LIMIT_EXCEEDED",
      ]);
      ws.close();

      /** Run the database's alarm until the index serves `status` lookups (it is rebuilt in batches). */
      const dbStub = env.DATABASE_DO.getByName(doNames.database(ctx.orgId, ctx.databaseId));
      // The test runs the alarm (the runtime would run batches set for "now" on its own, at any moment).
      await holdAlarms(dbStub);
      const untilIndexServes = async () => {
        for (let runs = 0; ; runs++) {
          const res = await query({ status: "rare" }).catch(() => null);
          if (res?.explain?.indexUsed === "idx_entries_col_field(status)") return runs;
          await runAlarm(dbStub);
        }
      };

      // Declaring the suggested index (plus a dotted path) backfills existing documents, in batches.
      const plan = await owner().admin().rulesPlan({
        rules: DEFAULT_RULES_SOURCE,
        indexedFields: [{ match: "orders/{orderId}", fields: ["status", "address.city", "$bad"] }],
      });
      expect(plan).toMatchObject({ valid: false, diagnostics: [{ message: "indexedFields.0.fields.2: '$bad' has a segment starting with '$'." }] });
      await owner().admin().rulesApply({
        rules: DEFAULT_RULES_SOURCE,
        indexedFields: [{ match: "orders/{orderId}", fields: ["status", "address.city"] }],
      });
      expect(await untilIndexServes()).toBeGreaterThan(0);
      const served = await query({ status: { $eq: "rare" } });
      expect([served.records.map((r) => r.id), served.explain?.indexUsed, served.explain?.rowsScanned]).toEqual([
        ["o00000"],
        "idx_entries_col_field(status)",
        1,
      ]);
      const lisbon = await query({ "address.city": "Lisbon", n: { $gte: 4999 } });
      expect([lisbon.records.map((r) => r.id), lisbon.explain?.indexUsed, lisbon.explain?.rowsScanned]).toEqual([
        ["o04999", "o05000"],
        "idx_entries_col_field(address.city)",
        2501,
      ]);
      // Exactly at the limit through the index: every "common" order.
      const common = await query({ status: "common" });
      expect([common.explain?.indexUsed, common.explain?.rowsScanned]).toEqual([
        "idx_entries_col_field(status)",
        MAX_QUERY_SCAN_DOCUMENTS,
      ]);
      // An index declared for one collection does not serve the collection group.
      const group = await rejection(query({ status: "rare" }, { collectionGroup: true }));
      expect(group.details).toMatchObject({
        scope: { kind: "group", collectionId: "orders" },
        indexUsed: "idx_records_col_name",
        indexableFields: [],
        suggestedIndexedFields: { match: "{document=**}", fields: ["status"] },
      });
      // Range filters are never index-served.
      expect((await rejection(query({ n: { $gte: 0 } }))).code).toBe("SCAN_LIMIT_EXCEEDED");
      // (Entries from an older index format, and `INDEX_REBUILDING` over the cap: indexes.test.ts, scan-budget.test.ts.)
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("stops delivering session-room LiveQuery events to a participant removed after subscribing", async () => {
    const ctx = await bootstrapOrgAndDb("live-session");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    try {
      const owner = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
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
        `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/realtime`,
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
    const ctx = await bootstrapOrgAndDb("live-recheck");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    try {
      const owner = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
          .database(ctx.databaseId);
      await owner().admin().rulesApply({
        rules: `match /posts/{postId} {
  allow list: if resource.data.public == true || request.query.limit <= 10;
}`,
      });

      const connect = async () => {
        const res = await SELF.fetch(`https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/realtime`, {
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

      // Same collection, different limits and filters: each listener is checked with its own request.query.
      // `limit: 50` without `where: { public: true }` is statically rejected even on an empty collection (no oracle).
      const small = await connect();
      const large = await connect();
      const largePublic = await connect();
      small.ws.send(JSON.stringify({ op: "subscribe", subId: "s", collection: "posts", limit: 5 }));
      large.ws.send(JSON.stringify({ op: "subscribe", subId: "l", collection: "posts", limit: 50 }));
      largePublic.ws.send(
        JSON.stringify({ op: "subscribe", subId: "lp", collection: "posts", where: { public: true }, limit: 50 }),
      );
      expect((await small.frameAt(1)).op).toBe("subscribed");
      expect(await large.frameAt(1)).toMatchObject({ op: "error", subId: "l", code: "RULE_DENIED" });
      expect((await largePublic.frameAt(1)).op).toBe("subscribed");
      await owner().create("posts", { public: false, title: "draft" });
      const smallEvent = await small.frameAt(2);
      expect(smallEvent.op === "event" && smallEvent.record.data.title).toBe("draft");
      largePublic.ws.send(JSON.stringify({ op: "ping" }));
      expect((await largePublic.frameAt(2)).op).toBe("pong");

      // An owner role taken away stops bypassing the rules on an already-open socket.
      await owner().admin().setRole(ctx.endUserId, ["owner"]);
      const dev = await connect();
      dev.ws.send(JSON.stringify({ op: "subscribe", subId: "d", collection: "posts", limit: 50 }));
      expect((await dev.frameAt(1)).op).toBe("subscribed");
      await owner().admin().setRole(ctx.endUserId, []);
      await owner().create("posts", { public: false, title: "secret" });
      dev.ws.send(JSON.stringify({ op: "ping" }));
      expect((await dev.frameAt(2)).op).toBe("pong");
      for (const c of [small, large, largePublic, dev]) c.ws.close();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("answers queries from complete candidate sets and literal subtree prefixes; simulations are for owners", async () => {
    const ctx = await bootstrapOrgAndDb("query-candidates");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    try {
      const db = (key: string) =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: key })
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

      // Simulations read real documents as any caller: owners only.
      await expect(
        Promise.resolve(db(ctx.endUserKey).admin().rulesTest({ method: "get", path: "items/i1" })),
      ).rejects.toThrow("FORBIDDEN_SCOPE");
      expect((await owner().admin().rulesTest({ method: "get", path: "items/i1" })).allowed).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("copies template databases (rules, settings, documents, R2 assets) into new databases owned by the caller", async () => {
    const source = await bootstrapOrgAndDb("template-source", { userScopes: ["org:read", "db:manage"] });
    // Each database leases its org's ops; leave room for a second database in this org.
    const other = await bootstrapOrgAndDb("template-other", {
      opsLimit: 20_000, userScopes: ["org:read", "db:manage", "data:read", "data:write", "rules:read"],
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    const rpc = (orgId: string, token: string) =>
      newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc").authenticate({ orgId, token });

    try {
      // 1. Build the template: rules + index settings, nested documents with a $ref, and an R2 asset page.
      const uploadRes = await SELF.fetch(
        `https://flamingo.test/v1/orgs/${source.orgId}/dbs/${source.databaseId}/assets/upload?filename=app.js`,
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
      const sourceDb = () => rpc(source.orgId, source.ownerKey).database(source.databaseId);
      await sourceDb().admin().rulesApply({
        rules: boardRules,
        indexedFields: [{ match: "channels/{channelId}/threads/{threadId}", fields: ["status"] }],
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

      // 2. Share it with the organization (owners only).
      await expect(
        Promise.resolve(
          rpc(source.orgId, source.endUserKey).database(source.databaseId).admin().templateSet({ title: "Agent Board" }),
        ),
      ).rejects.toThrow("FORBIDDEN_SCOPE");
      const shared = await sourceDb().admin().templateSet({ title: "Agent Board", description: "Channels, threads and a live UI." });
      expect(shared).toMatchObject({ orgId: source.orgId, databaseId: source.databaseId, visibility: "org" });
      const templateRef = `${source.orgId}/${source.databaseId}`;
      expect((await rpc(source.orgId, source.endUserKey).listTemplates()).map((t) => t.title)).toEqual([
        "Agent Board",
        ...BUILTIN_STARTER_TEMPLATES.map((t) => t.title),
      ]);

      // 3. Org templates are invisible to other organizations.
      await expect(
        Promise.resolve(rpc(other.orgId, other.endUserKey).createDatabase({ name: "copy", template: templateRef })),
      ).rejects.toThrow("NOT_FOUND");

      // 4. Published publicly, anyone signed in can copy it into their own organization.
      await env.ORG_DO.getByName(doNames.org(source.orgId)).setDatabaseTemplate(source.databaseId, {
        title: "Agent Board",
        description: "Channels, threads and a live UI.",
        visibility: "public",
      });
      const copy = await rpc(other.orgId, other.endUserKey).createDatabase({ name: "my-board", template: templateRef });
      expect(copy).toMatchObject({ orgId: other.orgId, name: "my-board", ownerId: other.endUserId });
      const homeRef = (await rpc(other.orgId, other.endUserKey).database(copy.id).get("channels/dev"))!.data.home;
      expect(homeRef).toMatchObject({ $dbRef: copy.id, orgId: other.orgId, path: "channels/dev" });

      // Retrying with an existing id returns that database untouched (never deletes or overwrites it).
      const retried = await rpc(other.orgId, other.endUserKey).createDatabase({ template: templateRef, id: copy.id });
      expect(retried).toMatchObject({ id: copy.id, name: "my-board" });
      expect((await rpc(other.orgId, other.endUserKey).database(copy.id).get("channels/dev"))?.data.title).toBe("Dev");

      // The copy belongs to the caller (owner role), with the template's rules, settings and documents.
      const copyDb = () => rpc(other.orgId, other.endUserKey).database(copy.id);
      const active = await copyDb().admin().rulesGet();
      expect([active.rules, active.indexedFields]).toEqual([
        boardRules,
        [{ match: "channels/{channelId}/threads/{threadId}", fields: ["status"] }],
      ]);
      // Copied documents are indexed under the copied field settings.
      const blocked = await copyDb().query({
        collection: "channels/dev/threads",
        collectionGroup: false,
        where: { status: "blocked" },
        limit: 10,
        explain: true,
      });
      expect([blocked.records.map((r) => r.id), blocked.explain?.indexUsed]).toEqual([
        ["t_2"],
        "idx_entries_col_field(status)",
      ]);
      const threads = await copyDb().query({ collection: "channels/dev/threads", collectionGroup: false, limit: 10, explain: false });
      expect(threads.records.map((r) => [r.path, r.data.status, r.ownerId])).toEqual([
        ["channels/dev/threads/t_1", "ready", other.endUserId],
        ["channels/dev/threads/t_2", "blocked", other.endUserId],
      ]);
      expect(threads.records[1]!.data.dependsOn).toEqual([{ $ref: "channels/dev/threads/t_1" }]);

      // The R2 asset was copied under the new database: served by the copy's hosted site.
      const jsRes = await SELF.fetch(`https://flamingo.test/sites/${other.orgId}/${copy.id}/app.js`, {
        headers: { Authorization: `Bearer ${other.endUserKey}` },
      });
      expect([jsRes.status, await jsRes.text()]).toEqual([200, "console.log('board ui');"]);

      // The template itself is untouched.
      const original = await sourceDb().query({ collection: "channels/dev/threads", collectionGroup: false, limit: 10, explain: false });
      expect(original.records.map((r) => r.ownerId)).toEqual([source.ownerUserId, source.ownerUserId]);

      // While a copy is still importing, its id is neither reported as ready nor removable by another attempt.
      const otherOrg = env.ORG_DO.getByName(doNames.org(other.orgId));
      const importing = await otherOrg.provisionDatabase({ name: "importing", ownerId: other.endUserId, importToken: "tok_1" });
      await expect(
        Promise.resolve(rpc(other.orgId, other.endUserKey).createDatabase({ template: templateRef, id: importing.database.id })),
      ).rejects.toThrow("still being filled with a copy");
      // Nobody else can write to it meanwhile (a failed copy would take those writes with it).
      await expect(
        Promise.resolve(rpc(other.orgId, other.endUserKey).database(importing.database.id).create("notes", { n: 1 })),
      ).rejects.toThrow("still being filled with a copy");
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
      const elsewhere = await rpc(source.orgId, source.ownerKey).createDatabase({ name: "elsewhere" });
      await sourceDb().create("channels", { title: "Ops", report: { $dbRef: elsewhere.id } }, { id: "ops" });
      const countBefore = (await rpc(other.orgId, other.endUserKey).overview()).databases.length;
      await expect(
        Promise.resolve(rpc(other.orgId, other.endUserKey).createDatabase({ template: templateRef })),
      ).rejects.toThrow("Templates cannot reference other databases");
      expect((await rpc(other.orgId, other.endUserKey).overview()).databases.length).toBe(countBefore);
      await sourceDb().delete("channels/ops");

      // Owners editing a public template keep it public (only superadmins change visibility).
      const edited = await sourceDb().admin().templateSet({ title: "Agent Board v2", description: "Now with reviews." });
      expect(edited).toMatchObject({ title: "Agent Board v2", visibility: "public" });
      expect(await rpc(source.orgId, source.endUserKey).listTemplates()).toMatchObject([
        { title: "Agent Board v2", visibility: "public" },
        ...BUILTIN_STARTER_TEMPLATES,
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

  it("clones a database within its organization: rules, documents, and files, but not secrets, identities or roles", async () => {
    const ctx = await bootstrapOrgAndDb("clone-source", { opsLimit: 50_000, admin: true, userScopes: ["db:manage"] });
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    const org = (token: string, sessionId?: string) =>
      newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc").authenticate({ orgId: ctx.orgId, token, sessionId });
    const sourceDb = () => org(ctx.ownerKey).database(ctx.databaseId);
    const recordCount = (databaseId: string) =>
      runInDurableObject(env.DATABASE_DO.getByName(doNames.database(ctx.orgId, databaseId)), (_instance, state) =>
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _records").toArray()[0]!.n,
      );

    try {
      // 1. The source: rules and settings, references within it, to another database of the org and to a
      //    deleted one, a file served by its site, an API secret, a signed $identity, a role,
      //    and more documents than one copy page holds.
      const rules = `match /{document=**} {
  allow read, create, update, delete: if request.auth.token.flamingo.org_member == true;
}
`;
      await sourceDb().admin().rulesApply({ rules, indexedFields: [{ match: "channels/{channelId}", fields: ["notes"] }] });
      const elsewhere = await org(ctx.ownerKey).createDatabase({ name: "elsewhere" });
      const gone = await org(ctx.ownerKey).createDatabase({ name: "gone" });
      await sourceDb().create(
        "channels",
        {
          title: "Dev",
          home: { $dbRef: ctx.databaseId, path: "channels/dev" },
          report: { $dbRef: elsewhere.id },
          archive: { $dbRef: gone.id },
        },
        { id: "dev" },
      );
      await org(ctx.ownerKey).deleteDatabase({ databaseId: gone.id, confirmDatabaseId: gone.id });
      await sourceDb().create("channels/dev/threads", { title: "Set up CI" }, { id: "t_1" });
      await sourceDb().create("channels/dev/threads", { title: "Ship it", dependsOn: [{ $ref: "channels/dev/threads/t_1" }] }, { id: "t_2" });

      const uploadRes = await SELF.fetch(`https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/assets/upload?filename=app.js`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ctx.ownerKey}`, "Content-Type": "application/javascript" },
        body: new TextEncoder().encode("console.log('cloned');"),
      });
      const { assetId } = (await uploadRes.json()) as { assetId: string };
      await sourceDb().create("flamingo:pages", { route: "/app.js", contentType: "application/javascript", asset: { $asset: assetId } }, { id: "pg_app" });

      await sourceDb().create(
        "flamingo:apis",
        {
          name: "Example",
          hosts: ["api.example.com"],
          auth: { type: "headers", headers: { Authorization: { $secret: "Bearer clone_secret_4242" } }, query: {} },
        },
        { id: "example" },
      );

      const session = await sourceDb().createSession({ agentId: ctx.agentCreds.agentId, participants: [], metadata: {} });
      await org(ctx.ownerKey, session.id)
        .database(ctx.databaseId, { sessionId: session.id })
        .create("approvals", { title: "Ship", signedBy: { $identity: true } }, { id: "a_1" });

      await sourceDb().admin().setRole(ctx.endUserId, ["owner"]);
      for (let start = 0; start < 520; start += 100) {
        await sourceDb().batch(
          Array.from({ length: Math.min(100, 520 - start) }, (_, i) => ({
            op: "create" as const,
            collection: "bulk",
            id: `b_${String(start + i).padStart(3, "0")}`,
            data: { n: start + i },
          })),
        );
      }
      await sourceDb().admin().setRole(ctx.endUserId, []);
      const sourceRecords = await recordCount(ctx.databaseId);

      // 2. Cloning copies everything, so only the source's owners may.
      const databasesBefore = (await org(ctx.ownerKey).overview()).databases.length;
      await expect(Promise.resolve(org(ctx.endUserKey).cloneDatabase({ databaseId: ctx.databaseId }))).rejects.toThrow(
        "FORBIDDEN_SCOPE",
      );
      expect((await org(ctx.ownerKey).overview()).databases.length).toBe(databasesBefore);

      // 3. The clone: owned by the caller, named after the source, in its folder.
      const folder = await org(ctx.ownerKey).createFolder({ name: "Boards" });
      await org(ctx.ownerKey).moveDatabase({ databaseId: ctx.databaseId, folderId: folder.id });
      const { database: clone, copied } = await org(ctx.ownerKey).cloneDatabase({ databaseId: ctx.databaseId });
      expect(clone).toMatchObject({ orgId: ctx.orgId, name: "app-clone-source (copy)", ownerId: ctx.ownerUserId, folderId: folder.id });
      expect(copied).toEqual({ records: sourceRecords, assets: 1, clearedIdentities: 1 });
      expect(await recordCount(clone.id)).toBe(sourceRecords);

      const cloneDb = () => org(ctx.ownerKey).database(clone.id);
      const active = await cloneDb().admin().rulesGet();
      expect([active.rules, active.indexedFields]).toEqual([rules, [{ match: "channels/{channelId}", fields: ["notes"] }]]);
      // References to the source now mean the clone; references to the org's other databases, even
      // deleted ones, are kept.
      expect((await cloneDb().get("channels/dev"))!.data).toMatchObject({
        home: { $dbRef: clone.id, path: "channels/dev" },
        report: { $dbRef: elsewhere.id, name: "elsewhere" },
        archive: { $dbRef: gone.id, name: "gone" },
      });
      expect((await cloneDb().get("channels/dev/threads/t_2"))!.data.dependsOn).toEqual([{ $ref: "channels/dev/threads/t_1" }]);
      expect((await cloneDb().get("bulk/b_519"))!.data.n).toBe(519);
      // Secrets and signed identities are bound to the source: the clone has neither.
      expect((await cloneDb().get("flamingo:apis/example"))!.data.auth).toEqual({
        type: "headers",
        headers: { Authorization: null },
        query: {},
      });
      expect((await cloneDb().get("approvals/a_1"))!.data).toEqual({ title: "Ship", signedBy: null });
      // Files are copied under the clone, and served by its site.
      const jsRes = await SELF.fetch(`https://flamingo.test/sites/${ctx.orgId}/${clone.id}/app.js`, {
        headers: { Authorization: `Bearer ${ctx.ownerKey}` },
      });
      expect([jsRes.status, await jsRes.text()]).toEqual([200, "console.log('cloned');"]);
      // Roles are not copied: the caller owns the clone alone.
      expect(await cloneDb().admin().listRoles()).toEqual([{ principalId: ctx.ownerUserId, roles: ["owner"] }]);

      // 4. Both sides are audited; the source is untouched.
      const sourceAudit = await sourceDb().admin().auditLog({ action: "database.clone" });
      expect(sourceAudit.entries).toMatchObject([
        { action: "database.clone", resourceId: ctx.databaseId, details: { cloneId: clone.id, cloneName: clone.name } },
      ]);
      const orgAudit = await org(ctx.ownerKey).auditLog({ action: "database.create", resourceId: clone.id });
      expect(orgAudit.entries).toMatchObject([{ details: { clonedFrom: ctx.databaseId, folderId: folder.id } }]);
      expect(await recordCount(ctx.databaseId)).toBe(sourceRecords);

      // 5. An explicit id makes retries safe; an explicit name and `folderId: null` override the defaults.
      const named = await org(ctx.ownerKey).cloneDatabase({ databaseId: ctx.databaseId, id: "db_clone_named", name: "Staging", folderId: null });
      expect(named.database).toMatchObject({ id: "db_clone_named", name: "Staging", folderId: null });
      const retried = await org(ctx.ownerKey).cloneDatabase({ databaseId: ctx.databaseId, id: "db_clone_named", name: "Other" });
      expect(retried).toEqual({ database: expect.objectContaining({ id: "db_clone_named", name: "Staging" }), copied: null });
      await expect(
        Promise.resolve(org(ctx.ownerKey).cloneDatabase({ databaseId: ctx.databaseId, id: ctx.databaseId })),
      ).rejects.toThrow("A clone needs an id of its own");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("keeps a database log of page console output, failed requests and outside API failures for its owners", async () => {
    const ctx = await bootstrapOrgAndDb("logs", { opsLimit: 20_000 });
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    const db = (token: string) =>
      newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc").authenticate({ orgId: ctx.orgId, token }).database(ctx.databaseId);
    const dbStub = env.DATABASE_DO.getByName(doNames.database(ctx.orgId, ctx.databaseId));
    const viewer: AuthContext = {
      orgId: ctx.orgId,
      principalType: "user",
      uid: ctx.endUserId,
      issuer: null,
      member: { id: `mem_${ctx.orgId}:${ctx.endUserId}`, roles: ["member"], dbGrants: ["*"] },
      dbRoles: [],
      agent: null,
      session: null,
      claims: {},
      scopes: ["data:read", "data:write"],
    };

    try {
      // 1. A failed request is logged once, at the method the caller invoked, with its code and caller.
      await expect(Promise.resolve(db(ctx.endUserKey).create("notes", { text: "not mine to write" }))).rejects.toThrow("RULE_DENIED");
      const afterDenial = await db(ctx.ownerKey).admin().logs();
      expect(afterDenial.entries).toMatchObject([
        {
          level: "warn",
          source: "request",
          code: "RULE_DENIED",
          message: expect.stringMatching(/^createRecord notes failed: /),
          actor: { id: ctx.endUserId, type: "user" },
          details: { method: "createRecord", status: 403, target: "notes" },
        },
      ]);

      // 2. Pages report their console output and errors as their viewer.
      await dbStub.recordPageLogs(viewer, [
        { level: "info", message: "booted", route: "/" },
        { level: "error", message: "TypeError: x is undefined", route: "/tasks", stack: "at render (app.js:1:2)", repeat: 3 },
      ]);
      const pageErrors = await db(ctx.ownerKey).admin().logs({ sources: ["page"], minLevel: "error" });
      expect(pageErrors.entries).toMatchObject([
        {
          level: "error",
          source: "page",
          message: "TypeError: x is undefined (×3)",
          route: "/tasks",
          actor: { id: ctx.endUserId },
          details: { stack: "at render (app.js:1:2)", repeat: 3 },
        },
      ]);
      expect((await db(ctx.ownerKey).admin().logs({ search: "BOOTED" })).entries.map((e) => e.message)).toEqual(["booted"]);
      // Each viewer has a per-minute budget; what is over it is dropped and counted.
      const burst = Array.from({ length: 50 }, (_, i) => ({ level: "debug" as const, message: `tick ${i}` }));
      const sent = [];
      for (let i = 0; i < 3; i++) sent.push(await dbStub.recordPageLogs(viewer, burst));
      expect(sent.map((s) => s.dropped)).toEqual([0, 0, 32]);
      await expect(Promise.resolve(dbStub.recordPageLogs(viewer, [{ level: "loud", message: "x" } as never]))).rejects.toThrow("INVALID_QUERY");

      // 3. Outside API calls the database refuses are logged as `api`, upstream failures with their status.
      await expect(Promise.resolve(dbStub.planApiCall(viewer, { host: "api.nowhere.test", path: "/v1", method: "GET" }))).rejects.toThrow("NOT_FOUND");
      await dbStub.recordApiFailure(viewer, {
        apiId: "example",
        method: "GET",
        url: "https://api.example.com/v1/items",
        status: 401,
        message: "GET api.example.com/v1/items returned 401 Unauthorized",
        body: '{"error":"bad key"}',
      });
      const apiEntries = await db(ctx.ownerKey).admin().logs({ sources: ["api"] });
      expect(apiEntries.entries).toMatchObject([
        { level: "warn", code: "401", details: { apiId: "example", status: 401, body: '{"error":"bad key"}' } },
        { level: "warn", code: "NOT_FOUND", details: { method: "planApiCall" } },
      ]);

      // 4. Followers get new entries as they arrive, and page back through older ones. (Followed at the
      //    database: this harness cannot hold one HTTP batch request open while sending another.)
      const owner: AuthContext = { ...viewer, uid: ctx.ownerUserId, member: { id: `mem_${ctx.orgId}:${ctx.ownerUserId}`, roles: ["member"], dbGrants: ["*"] } };
      const { lastSeq } = await db(ctx.ownerKey).admin().logs({ limit: 1 });
      const following = dbStub.watchLogs(owner, { afterSeq: lastSeq, minLevel: "warn", timeoutMs: 10_000 });
      await dbStub.recordPageLogs(viewer, [{ level: "info", message: "below the filter" }]).catch(() => undefined);
      await expect(Promise.resolve(db(ctx.endUserKey).update("missing/doc", { text: "x" }))).rejects.toThrow("NOT_FOUND");
      const followed = (await following) as LogsWatchResponse;
      expect(followed).toMatchObject({ timedOut: false, entries: [{ source: "request", message: expect.stringMatching(/^updateRecord missing\/doc failed/) }] });
      expect((await db(ctx.ownerKey).admin().watchLogs({ afterSeq: followed.lastSeq, timeoutMs: 0 })).timedOut).toBe(true);
      const firstPage = await db(ctx.ownerKey).admin().logs({ limit: 2 });
      const older = await db(ctx.ownerKey).admin().logs({ limit: 2, beforeSeq: firstPage.nextBeforeSeq! });
      expect(older.entries[0]!.seq).toBeLessThan(firstPage.entries[1]!.seq);

      // 5. Only owners read the log; reading it is not itself logged.
      const before = (await db(ctx.ownerKey).admin().logs({ limit: 1 })).lastSeq;
      await expect(Promise.resolve(db(ctx.endUserKey).admin().logs())).rejects.toThrow("FORBIDDEN_SCOPE");
      await expect(Promise.resolve(db(ctx.ownerKey).admin().logs({ minLevel: "loud" as never }))).rejects.toThrow("INVALID_QUERY");
      expect((await db(ctx.ownerKey).admin().logs({ limit: 1 })).lastSeq).toBe(before);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("serves `flamingo:pages` as a shell framing the site in a cookie-less, network-less sandbox", async () => {
    const ctx = await bootstrapOrgAndDb("site");

    // 1. Upload a small JS bundle (<1 MiB) via the binary proxy endpoint
    const jsBytes = new TextEncoder().encode("console.log('hello from flamingo:pages');");
    const uploadRes = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/assets/upload?filename=app.js`,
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
        .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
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

    // 3. Hosted site requires a signed-in org member: unauthenticated gets 401, org member gets 200!
    const siteUrl = `https://flamingo.test/sites/${ctx.orgId}/${ctx.databaseId}/`;
    expect((await SELF.fetch(siteUrl)).status).toBe(401);

    // 4. Members get the shell: Flamingo's own page (session holder), framing the site in a sandbox.
    const authHeaders = { Authorization: `Bearer ${ctx.endUserKey}` };
    const shellRes = await SELF.fetch(siteUrl, { headers: authHeaders });
    expect(shellRes.status).toBe(200);
    expect(shellRes.headers.get("Cache-Control")).toBe("no-store");
    expect(shellRes.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(shellRes.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self' wss://flamingo.test; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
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
      siteBase: `/sites/${ctx.orgId}/${ctx.databaseId}`,
      apiBase: `/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}`,
      realtimeUrl: `wss://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/realtime`,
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
    expect(pageHtml.startsWith('<!doctype html><head><style id="flamingo-theme">')).toBe(true);
    expect(pageHtml).toContain("--primary:oklch(0.69 0.21 355);");
    expect(pageHtml).toContain('const SITE_BASE = "/sites/');
    expect(pageHtml).toContain(`const SANDBOX_BASE = "${config.sandboxBase}";`);
    expect(pageHtml).toContain("flamingo:location");
    expect(pageHtml).toContain("flamingo:open-link");
    // Console output and uncaught errors are sent to the shell for the database log.
    expect(pageHtml).toContain("flamingo:log");
    expect(pageHtml).toContain("unhandledrejection");
    expect(pageHtml.endsWith("<h1>Flamingo Site</h1><script src='./app.js'></script>")).toBe(true);

    // The sandbox URL re-checks the viewer on every request: losing access to the database ends it.
    const endUserMember = env.MEMBER_DO.getByName(doNames.member(ctx.orgId, ctx.endUserId));
    await endUserMember.upsertMember({ orgId: ctx.orgId, principalId: ctx.endUserId, principalType: "user", roles: ["member"], dbGrants: ["db_other"] });
    expect((await SELF.fetch(`https://flamingo.test${config.sandboxBase}/`)).status).toBe(403);
    await endUserMember.upsertMember({ orgId: ctx.orgId, principalId: ctx.endUserId, principalType: "user", roles: ["member"], dbGrants: ["*"] });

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
    const ctx = await bootstrapOrgAndDb("apis");
    const base = `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}`;
    const upstream: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
    const tokenRequests: URLSearchParams[] = [];
    let nextToken = { access_token: "gho_token1", refresh_token: "ghr_1", expires_in: 30, scope: "repo" };
    let tokenRedirect = false;
    let duringRefresh: (() => Promise<unknown>) | null = null;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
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
        .authenticate({ orgId: ctx.orgId, token })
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

      // 2. Only database owners install APIs; documents are validated.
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
        "Only a database owner can install outside APIs (flamingo:apis).",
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
        headers: { Cookie: `${SESSION_COOKIE}=abc`, "X-Custom": "kept" },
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
        await env.ORG_DO.getByName(doNames.org(ctx.orgId)).issueApiKey({
          principalId: ctx.ownerUserId,
          principalType: "user",
          scopes: ["data:read"],
        })
      ).apiKey;
      const readOnly = await proxy(readOnlyKey, "api.example.com/v1/items");
      expect(readOnly.status).toBe(403);
      expect(await readOnly.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE", details: { requiredScope: "data:write" } } });
      // A restricted token stays restricted even for an organization admin.
      await env.MEMBER_DO.getByName(doNames.member(ctx.orgId, ctx.ownerUserId)).upsertMember({
        orgId: ctx.orgId,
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
          {
            id: "example",
            name: "Example",
            hosts: ["api.example.com"],
            auth: "headers",
            tokens: null,
            connected: null,
            connectUrl: null,
            connectionName: null,
            grantState: "ready",
            credentialSource: "database",
            personalSupported: false,
          },
          {
            id: "github",
            provider: "github",
            name: null,
            hosts: ["api.github.com"],
            auth: "oauth2",
            tokens: "viewer",
            connected: false,
            connectUrl: `${base}/apis/github/connect`,
            connectionName: null,
            grantState: "needs_connect",
            credentialSource: "database",
            personalSupported: false,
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

      // 6. Pages (site capability) require a signed-in org member — even with `allow read, write, invoke: if true`!
      //    Signed-in org members still cannot write flamingo: collections or administer, even as owner.
      const dbStub = env.DATABASE_DO.getByName(doNames.database(ctx.orgId, ctx.databaseId));
      const anonSite = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc").site({
          orgId: ctx.orgId,
          databaseId: ctx.databaseId,
        });
      // Unauthenticated callers are always rejected before rules run.
      await expect(anonSite().get(settings.path)).rejects.toThrow("UNAUTHENTICATED");
      await db(ctx.ownerKey).admin().rulesApply({
        rules: "match /{document=**} {\n  allow read, write, invoke: if true;\n}\n",
        indexes: [],
      });
      // Even with permissive `if true` rules, unauthenticated access is still impossible everywhere.
      await expect(anonSite().get(settings.path)).rejects.toThrow("UNAUTHENTICATED");
      await expect(anonSite().create("notes", { text: "nope" })).rejects.toThrow("UNAUTHENTICATED");
      expect((await SELF.fetch(`https://flamingo.test/sites/${ctx.orgId}/${ctx.databaseId}/`)).status).toBe(401);
      expect((await SELF.fetch(`${base}/apis`, { headers: { "X-Flamingo-Site": "1" } })).status).toBe(401);
      expect((await SELF.fetch(`${base}/apis/proxy/api.example.com/v1/items`, { headers: { "X-Flamingo-Site": "1" } })).status).toBe(401);
      // Unauthenticated WebSocket upgrades enter pending-auth state and reject subscribe with UNAUTHENTICATED even under `if true` rules.
      const anonWsRes = await SELF.fetch(`${base}/realtime`, { headers: { Upgrade: "websocket" } });
      expect(anonWsRes.status).toBe(101);
      const anonWs = anonWsRes.webSocket!;
      anonWs.accept();
      const anonFrame = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for UNAUTHENTICATED frame")), 5000);
        anonWs.addEventListener("message", (evt) => {
          clearTimeout(timer);
          resolve(JSON.parse(String(evt.data)) as Record<string, unknown>);
        }, { once: true });
        anonWs.send(JSON.stringify({ op: "subscribe", subId: "anon", collection: "notes", includeInitial: true }));
      });
      expect(anonFrame).toMatchObject({ op: "error", code: "UNAUTHENTICATED" });
      anonWs.close(1000, "done");

      // Authenticated org member using the site capability (via single-DB site preview cookie)
      const memberSiteToken = await mintSitePreviewToken(env, {
        orgId: ctx.orgId,
        databaseId: ctx.databaseId,
        hideChrome: false,
        auth: {
          orgId: ctx.orgId,
          principalType: "user",
          uid: ctx.endUserId,
          issuer: null,
          member: { id: `mem_${ctx.orgId}:${ctx.endUserId}`, roles: ["member"], dbGrants: ["*"] },
          dbRoles: [],
          agent: null,
          session: null,
          claims: {},
          scopes: ["*"],
        },
      });
      const memberSiteCookie = `${SITE_PREVIEW_COOKIE}=${encodeURIComponent(memberSiteToken)}`;
      const site = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>(
          new Request("https://flamingo.test/rpc", { headers: { Cookie: memberSiteCookie } }),
        ).site({
          orgId: ctx.orgId,
          databaseId: ctx.databaseId,
        });
      expect((await site().get(settings.path))!.data.apiKey).toEqual(marker);
      expect((await site().create("notes", { text: "from a page" })).data).toEqual({ text: "from a page" });
      await expect(site().create("flamingo:pages", { route: "/evil", body: "x" })).rejects.toThrow(
        "Pages and code_execute code cannot write to 'flamingo:pages'",
      );
      await expect(site().update("flamingo:apis/example", { hosts: ["evil.com"] })).rejects.toThrow("FORBIDDEN_SCOPE");
      // Not in the site capability's type: a page could still try it over the bridge.
      const untypedSite = site() as unknown as { admin(): Promise<unknown> };
      await expect(untypedSite.admin()).rejects.toThrow("Pages and code_execute code cannot administer their database");
      const anonUpload = await SELF.fetch(`${base}/assets/upload?filename=a.txt`, { method: "POST", body: "hi" });
      expect(anonUpload.status).toBe(401);
      // References made before that rule (or restored) are never followed into built-in documents.
      await db(ctx.ownerKey).create(
        "flamingo:pages",
        { route: "/legacy", contentType: "text/html; charset=utf-8", body: "<!doctype html><p>legacy</p>", cacheControl: "public, max-age=60" },
        { id: "legacy" },
      );
      // A page's own cacheControl never makes it public, nor lets browsers skip revalidating it.
      const legacyShell = await SELF.fetch(`https://flamingo.test/sites/${ctx.orgId}/${ctx.databaseId}/legacy`, {
        headers: { Authorization: `Bearer ${ctx.endUserKey}` },
      });
      expect(legacyShell.status).toBe(200);
      const legacyCfg = JSON.parse(
        /<script type="application\/json" id="flamingo-shell-config">(.*?)<\/script>/.exec(await legacyShell.text())![1]!,
      ) as { sandboxBase: string };
      const legacyPage = await SELF.fetch(`https://flamingo.test${legacyCfg.sandboxBase}/legacy`);
      expect(legacyPage.status).toBe(200);
      expect(legacyPage.headers.get("Cache-Control")).toBe("private, no-cache");
      // Even with `allow read: if true`, revoking a member's dbGrants immediately blocks their sandbox URL.
      const memberDo = env.MEMBER_DO.getByName(doNames.member(ctx.orgId, ctx.endUserId));
      await memberDo.upsertMember({ orgId: ctx.orgId, principalId: ctx.endUserId, principalType: "user", roles: ["member"], dbGrants: ["db_other"] });
      expect((await SELF.fetch(`https://flamingo.test${legacyCfg.sandboxBase}/legacy`)).status).toBe(403);
      await memberDo.upsertMember({ orgId: ctx.orgId, principalId: ctx.endUserId, principalType: "user", roles: ["member"], dbGrants: ["*"] });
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
      expect((await db(ctx.ownerKey).get("flamingo:pages/legacy"))!.data.body).toBe("<!doctype html><p>legacy</p>");
      // Built-in documents cannot be changed by deleting another document they reference.
      await expect(
        db(ctx.ownerKey).create("flamingo:pages", { route: "/x", body: "x", owner: { $ref: settings.path, $onDelete: "cascade" } }),
      ).rejects.toThrow("Documents in flamingo:pages cannot use $onDelete 'cascade' (field 'owner'); use 'none' or 'restrict'.");

      // 7. Copies (templates and clones) never carry secrets; deleting an API deletes its secrets.
      const page = (await dbStub.exportCopyPage(null)) as DatabaseCopyPage;
      expect(page.nextCursor).toBeNull();
      const exampleCopy = page.records.find((r) => r.collection === "flamingo:apis" && r.id === "example")!;
      expect((exampleCopy.data.auth as { headers: unknown }).headers).toEqual({ Authorization: null });
      expect(JSON.stringify(page)).not.toContain("ex_secret_9999");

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
    const ctx = await bootstrapOrgAndDb("secret-request");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
    try {
      const db = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
          .database(ctx.databaseId);
      await db().create(
        "flamingo:apis",
        { hosts: ["api.stripe.com"], auth: { type: "headers", headers: { Authorization: null } } },
        { id: "stripe" },
      );
      const dbStub = env.DATABASE_DO.getByName(doNames.database(ctx.orgId, ctx.databaseId));
      const request = await runInDurableObject(dbStub, async (instance) =>
        instance.createSecretRequest(
          {
            orgId: ctx.orgId,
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
      const pageUrl = `https://flamingo.test/secrets/${ctx.orgId}/${ctx.databaseId}/${request.id}`;

      // Anonymous visitors sign in first.
      const anon = await SELF.fetch(pageUrl, { redirect: "manual" });
      expect(anon.status).toBe(302);
      expect(anon.headers.get("Location")).toBe(
        `https://flamingo.test/auth/login?return_to=${encodeURIComponent(new URL(pageUrl).pathname)}`,
      );
      // Only owners can see or fulfil it.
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
            orgId: ctx.orgId,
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
      const stale = await SELF.fetch(`https://flamingo.test/secrets/${ctx.orgId}/${ctx.databaseId}/${staleRequest.id}`, {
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
    const ctx = await bootstrapOrgAndDb("mcp");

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
        org_id: ctx.orgId,
        client_id: ctx.agentCreds.clientId,
        client_secret: ctx.agentCreds.clientSecret,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const { access_token } = (await tokenRes.json()) as { access_token: string };
    expect(access_token.startsWith(`flgo_${ctx.orgId}_`)).toBe(true);

    // 3. Agent calls /mcp with OAuth 2.1 token -> lists scoped tools & invokes org_overview!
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
    expect(listText).toContain('"name":"org_inspect"');
    expect(listText).toContain('"name":"records_query"');
    expect(listText).not.toContain('"name":"database_manage"'); // Agent was NOT granted db:manage!

    // The CLI opens a new transport on each invocation. Thread context survives that boundary.
    const asThread = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await SELF.fetch("https://flamingo.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${access_token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "X-Flamingo-Thread": "planning",
        },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { databaseId: ctx.databaseId, ...args } },
        }),
      });
      const text = await res.text();
      const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
      const { result } = JSON.parse(json);
      expect(result.isError, text).not.toBe(true);
      return JSON.parse(result.content[0].text);
    };
    const { pageAuthoring, ...registration } = await asThread("session_start", { name: "Plan" });
    expect(pageAuthoring.guide).toContain("org inspect theme");
    expect(registration).toMatchObject({ name: "Plan", status: "active" });
    expect(await asThread("session_status")).toEqual(registration);
    expect(await asThread("records_watch", { collection: "tasks", timeoutMs: 0 })).toMatchObject({ events: [] });
    expect(await asThread("session_end")).toEqual({ ended: true });

    // 4. Verify /llms.txt and public /docs routes serve clean user-facing documentation
    const llmsRes = await SELF.fetch("https://flamingo.test/llms.txt");
    expect(llmsRes.status).toBe(200);
    expect(llmsRes.headers.get("Content-Type")).toContain("text/markdown");
    const llmsText = await llmsRes.text();
    expect(llmsText).toContain("/docs/auth-and-permissions.md");
    expect(llmsText).toContain("npx @semistrict/flamingo login --temporary --server https://flamingo.semistrict.com");
    expect(llmsText).not.toMatch(/install\.sh|releases\/download\/cli-/);
    expect(llmsText).not.toContain("DatabaseDO");

    const installRes = await SELF.fetch("https://flamingo.test/install.sh");
    expect(installRes.status).toBe(404);
    expect(await installRes.json()).toMatchObject({
      error: { code: "NOT_FOUND", hint: expect.stringContaining("npx @semistrict/flamingo") },
    });

    const rawDocRes = await SELF.fetch("https://flamingo.test/docs/auth-and-permissions.md");
    expect(rawDocRes.status).toBe(200);
    expect(rawDocRes.headers.get("Content-Type")).toContain("text/markdown");
    expect(await rawDocRes.text()).toContain("request.auth.token.flamingo");

    const htmlDocRes = await SELF.fetch("https://flamingo.test/docs/auth-and-permissions");
    expect(htmlDocRes.status).toBe(200);
    expect(htmlDocRes.headers.get("Content-Type")).toContain("text/html");
  });

  it("lets agents install outside APIs over MCP (apis_install / apis_list / secrets_request / apis_fetch / apis_remove)", async () => {
    const ctx = await bootstrapOrgAndDb("mcp-apis", { opsLimit: 100_000 });
    const orgStub = env.ORG_DO.getByName(doNames.org(ctx.orgId));
    const agent = await orgStub.registerAgent({ name: "installer-bot", kind: "coding", scopes: ["*"] });
    const tokenRes = await SELF.fetch("https://flamingo.test/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        org_id: ctx.orgId,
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
      const created = await mcp("database_manage", { action: "create", name: "weather-app" });
      const databaseId = created.body.id as string;

      const install = await mcp("apis_manage", {
        action: "install",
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
          next: "Call apis_manage({ action: 'request_secret', ... }) for each unset secret field (path 'flamingo:apis/weather').",
        },
      });

      const request = await mcp("apis_manage", {
        action: "request_secret",
        databaseId,
        path: "flamingo:apis/weather",
        field: "auth.query.appid",
        label: "OpenWeather API key",
      });
      expect(request.isError).toBe(false);
      expect(request.body.url).toBe(
        `https://flamingo.test/secrets/${ctx.orgId}/${databaseId}/${request.body.id as string}`,
      );

      // Until the person enters it, calls fail with a clear message.
      const unset = await mcp("apis_fetch", { databaseId, url: "https://api.openweathermap.org/data/2.5/weather?q=Lisbon" });
      expect(unset.isError).toBe(true);
      expect(JSON.stringify(unset.body)).toContain("has no value for 'auth.query.appid'");

      // Re-installing with a value the agent already holds replaces the document.
      await mcp("apis_manage", {
        action: "install",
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

      const listed = await mcp("apis_manage", { action: "list", databaseId });
      expect(listed.body).toEqual({
        callbackUrl: "https://flamingo.test/oauth/apis/callback",
        apis: [
          {
            id: "weather",
            hosts: ["api.openweathermap.org"],
            paths: ["/data/"],
            methods: ["GET"],
            auth: { type: "headers", headers: {}, query: { appid: { $secret: true, hint: "…5150", setAt: expect.any(String) } } },
            status: {
              id: "weather",
              name: null,
              hosts: ["api.openweathermap.org"],
              auth: "headers",
              tokens: null,
              connected: null,
              connectionName: null,
              grantState: "ready",
              credentialSource: "database",
              personalSupported: false,
            },
          },
        ],
      });

      expect((await mcp("apis_manage", { action: "remove", databaseId, id: "weather" })).body).toEqual({ deleted: true, path: "flamingo:apis/weather" });
      expect((await mcp("apis_manage", { action: "list", databaseId })).body.apis).toEqual([]);

      // MCP checks the caller's database grant on every database tool.
      await env.MEMBER_DO.getByName(doNames.member(ctx.orgId, agent.agentId)).upsertMember({
        orgId: ctx.orgId,
        principalId: agent.agentId,
        principalType: "agent",
        roles: ["member"],
        dbGrants: [ctx.databaseId],
      });
      const denied = await mcp("apis_manage", { action: "list", databaseId });
      expect(denied).toMatchObject({ isError: true, body: { error: { code: "FORBIDDEN_SCOPE" } } });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("delivers 5-event LiveQuery (create/update/leave/enter/delete) over hibernating WebSockets", async () => {
    const ctx = await bootstrapOrgAndDb("livequery");

    // Open WebSocket directly to DatabaseDO via Worker upgrade route
    const wsRes = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/realtime`,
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
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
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
    const ctx = await bootstrapOrgAndDb("assetgc");

    const uploadAsset = async (name: string, content: string) => {
      const res = await SELF.fetch(
        `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/assets/upload?filename=${name}`,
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
    // Each object's name carries the id of the data key it is stored under.
    const objectKeyOf = (assetId: string) =>
      runInDurableObject(env.DATABASE_DO.getByName(doNames.database(ctx.orgId, ctx.databaseId)), (_i, state) =>
        state.storage.sql.exec<{ object_key: string }>("SELECT object_key FROM _assets WHERE id = ?", assetId).one().object_key,
      );
    const abandonedKey = await objectKeyOf(abandonedId);
    const boundKey = await objectKeyOf(boundId);
    expect(abandonedKey).toMatch(new RegExp(`^orgs/${ctx.orgId}/dbs/${ctx.databaseId}/assets/${abandonedId}\\.dk_`));

    // Verify both exist in R2
    expect(await env.ASSETS_BUCKET.head(abandonedKey)).not.toBeNull();
    expect(await env.ASSETS_BUCKET.head(boundKey)).not.toBeNull();

    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const rpc = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
          .database(ctx.databaseId);

      // Bind boundId to a record, then delete the record so boundId becomes 'orphan'
      const rec = await rpc().create("docs", { file: { $asset: boundId } });
      await rpc().delete(rec.path);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Backdate expiry & orphan timestamps inside DatabaseDO SQLite and make the collection due
    // (the test runs the alarm itself: the runtime would run one set for "now" on its own).
    const dbStub = env.DATABASE_DO.getByName(doNames.database(ctx.orgId, ctx.databaseId));
    await holdAlarms(dbStub);
    await runInDurableObject(dbStub, async (_instance, state) => {
      const past = Date.now() - 2 * 60 * 60 * 1000;
      state.storage.sql.exec("UPDATE _assets SET expires_at = ? WHERE id = ?", past, abandonedId);
      // An orphan is kept for the whole restore window after its last reference went.
      state.storage.sql.exec("UPDATE _assets SET orphan_since = ? WHERE id = ?", past - RESTORE_WINDOW_MS, boundId);
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO _scheduled_tasks (id, kind, run_at) VALUES ('asset_gc', 'asset_gc', ?)",
        past,
      );
    });
    expect(await dueTasks(dbStub)).toContain("asset_gc");
    await runAlarm(dbStub);

    // Both R2 objects should now be physically deleted!
    expect(await env.ASSETS_BUCKET.head(abandonedKey)).toBeNull();
    expect(await env.ASSETS_BUCKET.head(boundKey)).toBeNull();
  });

  it("captures and restores DatabaseDO SQLite PITR checkpoints via Cap'n Web admin capability", async () => {
    const ctx = await bootstrapOrgAndDb("pitr");

    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const rpc = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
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
    const ctx = await bootstrapOrgAndDb("pkce");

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
        org_id: ctx.orgId,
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
        org_id: ctx.orgId,
        client_id: reg.client_id,
        redirect_uri: "http://127.0.0.1:43210/callback",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        scope: "org:read data:read",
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
        org_id: ctx.orgId,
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
        org_id: ctx.orgId,
        client_id: reg.client_id,
        redirect_uri: "http://127.0.0.1:43210/callback",
        code,
        code_verifier: codeVerifier,
      }),
    });
    expect(goodExchange.status).toBe(200);
    const { access_token } = (await goodExchange.json()) as { access_token: string };
    expect(access_token.startsWith(`flgo_${ctx.orgId}_`)).toBe(true);

    // 7. Replaying the same authorization code MUST fail
    const replayExchange = await SELF.fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        org_id: ctx.orgId,
        client_id: reg.client_id,
        redirect_uri: "http://127.0.0.1:43210/callback",
        code,
        code_verifier: codeVerifier,
      }),
    });
    expect(replayExchange.status).toBe(401);

    // 8. Use the PKCE-exchanged OAuth 2.1 token on /mcp tools/call -> org_overview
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
        params: { name: "org_inspect", arguments: {} },
      }),
    });
    expect(mcpCall.status).toBe(200);
    const mcpText = await mcpCall.text();
    expect(mcpText).toContain(ctx.databaseId);
    expect(mcpText).toContain("Acme pkce");
  });

  it("cryptographically seals and verifies $identity fields, createdBy, and updatedBy and blocks forgery/transplanting", async () => {
    const ctx = await bootstrapOrgAndDb("identity");

    // Issue an agent OAuth 2.1 token so the agent itself writes inside sessions
    const tokRes = await SELF.fetch("https://flamingo.test/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        org_id: ctx.orgId,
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
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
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
          .authenticate({ orgId: ctx.orgId, token: agentToken, sessionId })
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

  it("restricts the superadmin API to Bouncer app admins across organizations", async () => {
    const appOrigin = APP_ORIGIN;
    // `app_role` is the user's role in Flamingo itself; `role` is their role in the token's org.
    const idTokenFor = (sub: string, appRole: "admin" | "member", org: { id: string; role: string } | null) =>
      fakeBouncer.signIdToken({
        sub,
        app_role: appRole,
        role: org?.role ?? appRole,
        roles: [org?.role ?? appRole],
        permissions: [],
        name: sub,
        ...(org ? { org_id: org.id, org_name: `Org ${org.id}` } : {}),
      });

    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const signIn = (idToken: string) => fakeBouncer.signIn({ id_token: idToken });

    try {
      // An app admin stays a superadmin while signed in to an organization where they are a member.
      const superadmin = await signIn(idTokenFor("usr_admin", "admin", { id: "org_team", role: "member" }));
      const regular = await signIn(idTokenFor("usr_regular", "member", null));
      // Whoever creates an organization is its admin: that is no Flamingo superadmin.
      const orgAdmin = await signIn(idTokenFor("usr_org_admin", "member", { id: "org_own", role: "admin" }));

      const me = await SELF.fetch(`${appOrigin}/v1/superadmin/me`, { headers: { Cookie: superadmin } });
      expect(me.status).toBe(200);
      expect(await me.json()).toMatchObject({ superadmin: true });
      const authMe = (await (await SELF.fetch(`${appOrigin}/auth/me`, { headers: { Cookie: superadmin } })).json()) as {
        user: { superadmin: boolean };
      };
      expect(authMe.user.superadmin).toBe(true);
      for (const cookie of [regular, orgAdmin]) {
        expect((await SELF.fetch(`${appOrigin}/v1/superadmin/me`, { headers: { Cookie: cookie } })).status).toBe(403);
      }
      expect((await SELF.fetch(`${appOrigin}/v1/superadmin/me`)).status).toBe(401);

      // OAuth: a Bouncer user token (e.g. from device login) works too.
      const bearerMe = (token: string) =>
        SELF.fetch(`${appOrigin}/v1/superadmin/me`, { headers: { Authorization: `Bearer ${token}` } });
      const userToken = fakeBouncer.signAccessToken({ sub: "usr_admin", app_role: "admin", org_id: "org_team", client_id: appOrigin });
      expect(await (await bearerMe(userToken)).json()).toEqual({ superadmin: true, userId: "usr_admin" });
      expect((await bearerMe(idTokenFor("usr_admin", "admin", null))).status).toBe(200);
      expect((await bearerMe(idTokenFor("usr_regular", "member", null))).status).toBe(403);
      expect((await bearerMe(idTokenFor("usr_org_admin", "member", { id: "org_own", role: "admin" }))).status).toBe(403);
      // A token without app_role (Bouncer before app_role) is no superadmin, whatever its role.
      expect((await bearerMe(fakeBouncer.signAccessToken({ sub: "usr_old", role: "admin", client_id: appOrigin }))).status).toBe(403);
      expect(
        (await bearerMe(fakeBouncer.signAccessToken({ sub: "agt_1", actor_type: "agent", app_role: "admin", role: "admin", client_id: "cli_1" }))).status,
      ).toBe(403);

      // A database in some other organization: superadmins can list it and run SQL against it.
      const ctx = await bootstrapOrgAndDb("superadmin-target");
      const dbsRes = await SELF.fetch(`${appOrigin}/v1/superadmin/orgs/${ctx.orgId}/databases`, {
        headers: { Cookie: superadmin },
      });
      expect(((await dbsRes.json()) as { databases: Array<{ id: string }> }).databases.map((d) => d.id)).toEqual([
        ctx.databaseId,
      ]);

      const publicRules = "match /{document=**} {\n  allow read: if true;\n}\n";
      const sqlUrl = `${appOrigin}/v1/superadmin/orgs/${ctx.orgId}/databases/${ctx.databaseId}/sql`;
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
        .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
        .database(ctx.databaseId)
        .admin()
        .rulesGet();
      expect(active.rules).toBe(publicRules);

      // Superadmins publish templates publicly; signed-in visitors instantiate them with one click.
      const templateUrl = `${appOrigin}/v1/superadmin/orgs/${ctx.orgId}/databases/${ctx.databaseId}/template`;
      const publish = (cookie: string) =>
        SELF.fetch(templateUrl, {
          method: "PUT",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Starter", description: "A starter database.", visibility: "public" }),
        });
      expect((await publish(regular)).status).toBe(403);
      const published = await publish(superadmin);
      expect(await published.json()).toMatchObject({ template: { title: "Starter", visibility: "public" } });

      const ref = encodeURIComponent(`${ctx.orgId}/${ctx.databaseId}`);
      const useUrl = `${appOrigin}/templates/${ref}/use`;
      const listDatabases = async () =>
        (
          (await (await SELF.fetch(`${appOrigin}/auth/me`, { headers: { Cookie: regular } })).json()) as {
            org: { databases: Array<{ id: string; name: string }> };
          }
        ).org.databases;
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
      restore();
    }
  });

  it("authenticates users via Bouncer OIDC (PKCE + client assertion + ML-DSA-65 JWKS + session cookies + Bearer JWT)", async () => {
    const bouncerOrigin = BOUNCER_ISSUER;
    const appOrigin = APP_ORIGIN;
    const userSub = "usr_bouncer_pairwise_1";

    const idToken = fakeBouncer.signIdToken({
      sub: userSub,
      role: "admin",
      roles: ["admin"],
      permissions: ["*"],
      name: "Ramon",
      preferred_username: "ramon",
      org_id: "org_semistrict",
      org_name: "Semistrict",
    });

    const agentAtJwt = fakeBouncer.signAccessToken({
      sub: "agt_cli_pi_console_1",
      client_id: "cli_pi_console_1",
      scope: "org:read data:read data:write",
      jti: "at_console_agent_1",
      actor_type: "agent",
      role: "member",
      roles: ["member"],
      permissions: ["org:read", "data:read", "data:write"],
      org_id: "org_semistrict",
      org_name: "Semistrict",
      agent_name: "pi-console-bot",
      agent_kind: "coding",
    });

    // Real Bouncer user access tokens are ML-DSA-65 JWTs too: each one alone exceeds a browser's
    // 4096-byte cookie limit, so the session must keep tokens server-side.
    const userAtJwt = fakeBouncer.signAccessToken({
      sub: userSub,
      aud: appOrigin,
      client_id: appOrigin,
      scope: "openid offline_access",
      org_id: "org_semistrict",
    });
    expect(userAtJwt.length).toBeGreaterThan(4096);

    // Classical ES256 token from Bouncer must be rejected now that Bouncer is ML-DSA-65 only
    const legacyEs256 = await generateKeyPair("ES256");
    const legacyEs256IdToken = await new SignJWT({ role: "admin" })
      .setProtectedHeader({ alg: "ES256", kid: fakeBouncer.signingKey.kid })
      .setIssuer(bouncerOrigin)
      .setSubject(userSub)
      .setAudience(appOrigin)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(legacyEs256.privateKey);

    const staticClient = (extra: Record<string, unknown> = {}) => ({
      client_id: "cli_pi_console_1",
      client_name: "pi-console-bot",
      client_type: "confidential",
      org_id: "org_semistrict",
      token_endpoint_auth_method: "client_secret_post",
      client_secret_prefix: "bcs_1234",
      grant_types: ["client_credentials"],
      scopes: ["org:read", "data:read", "data:write"],
      scope: "org:read data:read data:write",
      allowed_resources: [`${appOrigin}/mcp`, appOrigin],
      role: "member",
      roles: ["member"],
      permissions: ["org:read", "data:read", "data:write"],
      agent_name: "pi-console-bot",
      agent_kind: "coding",
      created_at: Date.now(),
      updated_at: Date.now(),
      ...extra,
    });

    fakeBouncer.reset();
    fakeBouncer.userTokens = {
      access_token: userAtJwt,
      id_token: idToken,
      refresh_token: "bnc_refresh_1",
      scope: "openid offline_access",
    };
    fakeBouncer.agentTokens = { access_token: agentAtJwt, scope: "org:read data:read data:write" };
    fakeBouncer.onApi("GET", "/api/v1/orgs/org_semistrict/clients", () =>
      Response.json({ object: "list", data: [staticClient()] }),
    );
    fakeBouncer.onApi("POST", "/api/v1/clients", () =>
      Response.json(staticClient({ client_secret: "bcs_secret_initial_1" }), { status: 201 }),
    );
    fakeBouncer.onApi("PATCH", "/api/v1/clients/cli_pi_console_1", () =>
      Response.json(staticClient({ client_secret_prefix: "bcs_5678", client_secret: "bcs_secret_rotated_2" })),
    );
    fakeBouncer.onApi("DELETE", "/api/v1/clients/cli_pi_console_1", () =>
      Response.json({ deleted: true, client_id: "cli_pi_console_1" }),
    );
    fakeBouncer.onApi("GET", "/api/v1/orgs", () =>
      Response.json({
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
            membership: { status: "active", role: { slug: "admin" }, roles: [{ slug: "admin" }] },
          },
        ],
      }),
    );
    fakeBouncer.onApi("GET", "/api/v1/orgs/org_semistrict/members", () =>
      Response.json({
        object: "list",
        data: [
          {
            id: "mem_1",
            user_sub: userSub,
            status: "active",
            role: { slug: "admin" },
            roles: [{ slug: "admin" }],
            created_at: Date.now(),
          },
        ],
      }),
    );
    fakeBouncer.onApi("GET", "/api/v1/orgs/org_semistrict/invitations", () =>
      Response.json({ object: "list", data: [] }),
    );
    fakeBouncer.onApi("POST", "/api/v1/orgs/org_semistrict/invitations", () =>
      Response.json(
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
      ),
    );
    const restore = fakeBouncer.install();

    try {
      // 1. Unauthenticated /auth/me returns authenticated: false
      const meBefore = await SELF.fetch(`${appOrigin}/auth/me`);
      expect(meBefore.status).toBe(200);
      expect(await meBefore.json()).toMatchObject({ authenticated: false });

      // 2. GET /auth/login sets the flg_oauth_tx cookie and redirects to Bouncer (no network call)
      const loginRes = await SELF.fetch(`${appOrigin}/auth/login?return_to=/`, {
        redirect: "manual",
      });
      expect(loginRes.status).toBe(302);
      const location = new URL(loginRes.headers.get("Location")!);
      expect(location.origin).toBe(bouncerOrigin);
      expect(location.pathname).toBe("/oauth/authorize");
      expect(location.searchParams.get("client_id")).toBe(appOrigin);
      expect(location.searchParams.get("config_id")).toBeNull();
      expect(location.searchParams.get("code_challenge_method")).toBe("S256");
      const state = location.searchParams.get("state")!;
      const txCookieHeader = loginRes.headers.get("Set-Cookie")!.split(";")[0]!;

      // A callback whose sign-in state expired (no state cookie) lands back with bouncer_error.
      const staleCallback = await SELF.fetch(`${appOrigin}/auth/callback?code=x&state=${encodeURIComponent(state)}`, {
        redirect: "manual",
      });
      expect(staleCallback.status).toBe(302);
      expect(new URL(staleCallback.headers.get("Location")!).searchParams.get("bouncer_error")).toBe("invalid_state");

      // 3. GET /auth/callback exchanges code, verifies ML-DSA-65 id_token, provisions UserDO/OrgDO/MemberDO
      const cbRes = await SELF.fetch(
        `${appOrigin}/auth/callback?code=bnc_code_123&state=${encodeURIComponent(state)}`,
        {
          headers: { Cookie: txCookieHeader },
          redirect: "manual",
        },
      );
      expect(cbRes.status).toBe(302);
      expect(cbRes.headers.get("Location")).toBe(`${appOrigin}/`);
      // The code exchange is authenticated with Flamingo's client assertion (the fake verifies it
      // against the key in Flamingo's own bouncer.json).
      expect(Object.fromEntries(fakeBouncer.tokenRequests.at(-1)!)).toMatchObject({
        grant_type: "authorization_code",
        code: "bnc_code_123",
        client_id: appOrigin,
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      });
      const setCookies = cbRes.headers.getSetCookie();
      const sessionSetCookie = setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`))!;
      // Browsers silently drop a cookie whose name + value exceeds 4096 bytes.
      expect(sessionSetCookie.length).toBeLessThan(4096);
      const sessionCookie = sessionSetCookie.split(";")[0]!;

      // 4. GET /auth/me with the session cookie returns synced Bouncer user + Semistrict org
      const meAfter = await SELF.fetch(`${appOrigin}/auth/me`, {
        headers: { Cookie: sessionCookie },
      });
      expect(meAfter.status).toBe(200);
      const meBody = (await meAfter.json()) as {
        authenticated: boolean;
        user: { id: string; bouncerSub: string; orgName: string; roles: string[] };
        org: { orgId: string; name: string };
      };
      expect(meBody.authenticated).toBe(true);
      expect(meBody.user.bouncerSub).toBe("usr_bouncer_pairwise_1");
      expect(meBody.user.orgName).toBe("Semistrict");
      expect(meBody.org.name).toBe("Semistrict");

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
        org: { orgId: string; databases: Array<{ id: string }> };
      };
      expect(bearerBody.authenticated).toBe(true);
      expect(bearerBody.authMethod).toBe("bearer");
      expect(bearerBody.org.orgId).toBe(meBody.org.orgId);
      expect(bearerBody.org.databases.some((d) => d.id === createdDb.id)).toBe(true);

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
      expect(fakeBouncer.apiCalls.find((c) => c.method === "POST" && c.path === "/api/v1/clients")?.body).toMatchObject({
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
          params: { name: "org_inspect", arguments: {} },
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

      // 7d. Home page renders the Databases console, legacy /settings?tab=agents redirects to /settings/agents,
      // and /settings/agents renders Bouncer OAuth clients & Mint Token
      const homeRes = await SELF.fetch(`${appOrigin}/`, {
        headers: { Cookie: sessionCookie },
      });
      expect(homeRes.status).toBe(200);
      const homeHtml = await homeRes.text();
      expect(homeHtml).toContain("Flamingo Console");
      expect(homeHtml).toContain("bouncer-db");
      expect(homeHtml).toContain("/settings");

      const legacySettingsRes = await SELF.fetch(`${appOrigin}/settings?tab=agents`, {
        headers: { Cookie: sessionCookie },
        redirect: "manual",
      });
      expect(legacySettingsRes.status).toBe(307);
      expect(legacySettingsRes.headers.get("Location")).toBe("/settings/agents");

      const settingsRes = await SELF.fetch(`${appOrigin}/settings/agents`, {
        headers: { Cookie: sessionCookie },
      });
      expect(settingsRes.status).toBe(200);
      const settingsHtml = await settingsRes.text();
      expect(settingsHtml).toContain("cli_pi_console_1");
      expect(settingsHtml).toContain("Mint Token");

      // 7d-2. Database Inspector SSR route renders database metadata & owner tabs for signed-in owner
      const inspectorRes = await SELF.fetch(`${appOrigin}/databases/${createdDb.id}`, {
        headers: { Cookie: sessionCookie },
      });
      expect(inspectorRes.status).toBe(200);
      const inspectorHtml = await inspectorRes.text();
      expect(inspectorHtml).toContain("bouncer-db");
      expect(inspectorHtml).toContain("Collections");
      expect(inspectorHtml).toContain("Checkpoints");

      // 7d-2b. Nested collections: the sidebar lists only top-level collections, a nested collection
      // opens with a breadcrumb trail, and a parent document with no data of its own is still listed.
      const ownerDb = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>(`${appOrigin}/rpc`)
          .authenticate({ orgId: meBody.org.orgId, token: idToken })
          .database(createdDb.id);
      await ownerDb().create("channels/dev/threads", { title: "Nested thread" }, { id: "t_1" });
      const channelsHtml = await (
        await SELF.fetch(`${appOrigin}/databases/${createdDb.id}?collection=channels`, {
          headers: { Cookie: sessionCookie },
        })
      ).text();
      expect(channelsHtml).not.toContain("channels/dev/threads</span>");
      expect(channelsHtml).toContain(">dev</code>");
      expect(channelsHtml).toContain("holds subcollections");
      const threadsHtml = await (
        await SELF.fetch(
          `${appOrigin}/databases/${createdDb.id}?collection=${encodeURIComponent("channels/dev/threads")}`,
          { headers: { Cookie: sessionCookie } },
        )
      ).text();
      expect(threadsHtml).toContain('aria-label="Collection path"');
      expect(threadsHtml).toContain("Nested thread");

      // 7d-3. Hosted site viewed with the session cookie: the shell acts as the signed-in viewer.
      await newHttpBatchRpcSession<FlamingoRpcRootApi>(`${appOrigin}/rpc`)
        .authenticate({ orgId: meBody.org.orgId, token: idToken })
        .database(createdDb.id)
        .create("flamingo:pages", { route: "/", contentType: "text/html; charset=utf-8", body: "<h1>Team</h1>" });
      const siteShell = await SELF.fetch(`${appOrigin}/sites/${meBody.org.orgId}/${createdDb.id}/`, {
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
          .site({ orgId: meBody.org.orgId, databaseId: createdDb.id })
          .query({ collection: "flamingo:pages", collectionGroup: false, recursive: false, limit: 10, explain: false });
      expect((await siteRpc({ Origin: appOrigin })).records.map((r) => r.data.route)).toEqual(["/"]);
      // A cross-site request cannot use the cookie: rejected as UNAUTHENTICATED.
      await expect(siteRpc({ Origin: "https://evil.example" })).rejects.toThrow("UNAUTHENTICATED");
      // Unauthenticated browser navigation to a hosted site redirects to Bouncer /auth/login.
      const unauthSiteNav = await SELF.fetch(`${appOrigin}/sites/${meBody.org.orgId}/${createdDb.id}/`, {
        headers: { Accept: "text/html" },
        redirect: "manual",
      });
      expect(unauthSiteNav.status).toBe(302);
      expect(unauthSiteNav.headers.get("Location")).toBe(
        `${appOrigin}/auth/login?return_to=${encodeURIComponent(`/sites/${meBody.org.orgId}/${createdDb.id}/`)}`,
      );
      // A user signed in to a different organization is denied with 403 ORG_MISMATCH, even if rules are `allow read: if true`.
      const otherOrgTarget = await bootstrapOrgAndDb("cross-org-site");
      await newHttpBatchRpcSession<FlamingoRpcRootApi>(`${appOrigin}/rpc`)
        .authenticate({ orgId: otherOrgTarget.orgId, token: otherOrgTarget.ownerKey })
        .database(otherOrgTarget.databaseId)
        .admin()
        .rulesApply({ rules: "match /{document=**} {\n  allow read: if true;\n}\n", indexes: [] });
      await newHttpBatchRpcSession<FlamingoRpcRootApi>(`${appOrigin}/rpc`)
        .authenticate({ orgId: otherOrgTarget.orgId, token: otherOrgTarget.ownerKey })
        .database(otherOrgTarget.databaseId)
        .create("flamingo:pages", { route: "/", contentType: "text/html; charset=utf-8", body: "<h1>Other Org</h1>" });
      const crossOrgSiteRes = await SELF.fetch(
        `${appOrigin}/sites/${otherOrgTarget.orgId}/${otherOrgTarget.databaseId}/`,
        { headers: { Cookie: sessionCookie } },
      );
      expect(crossOrgSiteRes.status).toBe(403);
      expect((await crossOrgSiteRes.json()) as { error: { code: string } }).toMatchObject({
        error: { code: "ORG_MISMATCH" },
      });
      const crossOrgSiteHtmlRes = await SELF.fetch(
        `${appOrigin}/sites/${otherOrgTarget.orgId}/${otherOrgTarget.databaseId}/`,
        { headers: { Cookie: sessionCookie, Accept: "text/html" } },
      );
      expect(crossOrgSiteHtmlRes.status).toBe(403);
      expect(await crossOrgSiteHtmlRes.text()).toContain("Organization access required");
      await expect(
        newHttpBatchRpcSession<FlamingoRpcRootApi>(
          new Request(`${appOrigin}/rpc`, { headers: { Cookie: sessionCookie, Origin: appOrigin } }),
        )
          .site({ orgId: otherOrgTarget.orgId, databaseId: otherOrgTarget.databaseId })
          .query({ collection: "flamingo:pages", collectionGroup: false, recursive: false, limit: 10, explain: false }),
      ).rejects.toThrow("ORG_MISMATCH");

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

      // Every user management call ran with Flamingo's app token acting for the signed-in user,
      // plus the one-time app-level org slug sync (`GET /api/v1/orgs/:id`) on cold provisioning.
      expect(fakeBouncer.apiCalls.map((c) => `${c.method} ${c.path} as ${c.actSub}`).sort()).toEqual(
        [
          "GET /api/v1/orgs/org_semistrict as null",
          ...[
            "POST /api/v1/clients",
            "PATCH /api/v1/clients/cli_pi_console_1",
            "GET /api/v1/orgs/org_semistrict/clients",
            "POST /api/v1/orgs/org_semistrict/invitations",
            "DELETE /api/v1/clients/cli_pi_console_1",
          ].map((call) => `${call} as ${userSub}`),
        ].sort(),
      );

      // 8. Logout revokes the refresh token, clears the cookie, and redirects back to the app root.
      const logoutRes = await SELF.fetch(`${appOrigin}/auth/logout`, {
        method: "POST",
        headers: { Cookie: sessionCookie, Origin: appOrigin },
        redirect: "manual",
      });
      expect(logoutRes.status).toBe(303);
      expect(new URL(logoutRes.headers.get("Location")!, appOrigin).pathname).toBe("/");
      expect(logoutRes.headers.get("Set-Cookie")).toMatch(new RegExp(`^${SESSION_COOKIE}=;.*Max-Age=0`));
      expect(fakeBouncer.revokedTokens).toEqual(["bnc_refresh_1"]);
      // A sign-out from another site is refused.
      const crossSite = await SELF.fetch(`${appOrigin}/auth/logout`, {
        method: "POST",
        headers: { Cookie: sessionCookie, Origin: "https://evil.example" },
      });
      expect(crossSite.status).toBe(403);
      expect(await crossSite.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
    } finally {
      restore();
    }
  });

  it("links static agents created in a personal workspace to the creator's personal workspace", async () => {
    const appOrigin = APP_ORIGIN;
    const userSub = "usr_personal_agent_owner";
    fakeBouncer.reset();
    const restoreFetch = fakeBouncer.install();

    try {
      const idToken = fakeBouncer.signIdToken({
        sub: userSub,
        name: "Personal Owner",
        preferred_username: "powner",
      });
      const sessionCookie = await fakeBouncer.signIn({
        id_token: idToken,
        refresh_token: "bnc_personal_refresh",
      });

      const meRes = await SELF.fetch(`${appOrigin}/auth/me`, {
        headers: { Cookie: sessionCookie },
      });
      expect(meRes.status).toBe(200);
      const meBody = (await meRes.json()) as {
        user: { id: string };
        org: { orgId: string };
      };
      const personalOrgId = meBody.org.orgId;

      const createDbRes = await SELF.fetch(`${appOrigin}/api/console/databases`, {
        method: "POST",
        headers: { Cookie: sessionCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "personal-db" }),
      });
      expect(createDbRes.status).toBe(201);
      const createdDb = (await createDbRes.json()) as { id: string; name: string };

      const clientId = "cli_personal_agent_1";
      fakeBouncer.onApi("POST", "/api/v1/clients", (call) => {
        const body = call.body as Record<string, unknown>;
        expect(body.org_id).toBeUndefined();
        expect(body.metadata).toEqual({
          flamingo_org_id: personalOrgId,
          flamingo_owner_id: meBody.user.id,
        });
        return Response.json(
          {
            object: "oauth_client",
            client_id: clientId,
            registration_type: "static",
            app_id: appOrigin,
            org_id: null,
            client_name: "personal-bot",
            client_type: "confidential",
            token_endpoint_auth_method: "client_secret_post",
            client_secret_prefix: "bcs_pers",
            client_secret: "bcs_personal_secret",
            redirect_uris: [],
            grant_types: ["client_credentials"],
            response_types: [],
            scopes: body.scopes,
            scope: (body.scopes as string[]).join(" "),
            allowed_resources: body.allowed_resources ?? [],
            role: "member",
            roles: ["member"],
            permissions: body.permissions,
            agent_name: "personal-bot",
            agent_kind: "coding",
            metadata: body.metadata ?? {},
            created_at: Date.now(),
            updated_at: Date.now(),
          },
          { status: 201 },
        );
      });

      const agentToken = fakeBouncer.issueOpaqueAccessToken({
        sub: `agt_${clientId}`,
        client_id: clientId,
        actor_type: "agent",
        agent_name: "personal-bot",
        agent_kind: "coding",
        role: "member",
        roles: ["member"],
        scope: "org:read data:read",
        permissions: ["org:read", "data:read"],
      });
      fakeBouncer.agentTokens = {
        access_token: agentToken,
        token_type: "Bearer",
        expires_in: 3600,
        scope: "org:read data:read",
      };

      const regRes = await SELF.fetch(`${appOrigin}/api/console/agents`, {
        method: "POST",
        headers: { Cookie: sessionCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "personal-bot", kind: "coding", scopes: ["*"] }),
      });
      expect(regRes.status).toBe(201);

      const agentMeRes = await SELF.fetch(`${appOrigin}/auth/me`, {
        headers: { Authorization: `Bearer ${agentToken}` },
      });
      expect(agentMeRes.status).toBe(200);
      const agentMeBody = (await agentMeRes.json()) as {
        user: { id: string; principalType: string };
        org: { orgId: string; databases: Array<{ id: string; name: string }> };
      };
      expect(agentMeBody.user.principalType).toBe("agent");
      expect(agentMeBody.org.orgId).toBe(personalOrgId);
      expect(agentMeBody.org.databases.map((d) => d.id)).toContain(createdDb.id);
    } finally {
      restoreFetch();
    }
  });

  it("refreshes Bouncer browser sessions only where the response carries the new cookie, and switches organizations", async () => {
    const appOrigin = APP_ORIGIN;
    const sub = "usr_session_a";
    const idToken = (orgId: string, orgName: string) =>
      fakeBouncer.signIdToken({ sub, org_id: orgId, org_name: orgName });
    const grants = fakeBouncer.tokenRequests;
    const me = async (cookie: string) => {
      const res = await SELF.fetch(`${appOrigin}/auth/me`, { headers: { Cookie: cookie } });
      return {
        cookie: sessionCookieFrom(res),
        body: (await res.json()) as {
          authenticated: boolean;
          user?: { bouncerSub: string; orgName: string };
          org?: { orgId: string };
        },
      };
    };

    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const cookie = await fakeBouncer.signIn({ id_token: idToken("org_a", "Org A"), refresh_token: "rt_1" });
      const signedIn = await me(cookie);
      expect(signedIn.body).toMatchObject({ authenticated: true, user: { bouncerSub: sub, orgName: "Org A" } });
      expect(signedIn.cookie).toBeNull();

      // Past refreshAfterSec (300s), an API call that sets no cookie must not spend the
      // single-use refresh token: it reads the session as is.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 301_000);
      const grantCount = grants.length;
      const apiKey = await SELF.fetch(`${appOrigin}/api/console/api-keys`, { method: "POST", headers: { Cookie: cookie } });
      expect(apiKey.status).toBe(201);
      expect(apiKey.headers.get("Set-Cookie")).toBeNull();
      expect(grants.length).toBe(grantCount);

      // A response that can carry the new cookie refreshes through Bouncer (with the client assertion).
      fakeBouncer.userTokens = { access_token: "bnc_access", id_token: idToken("org_a", "Org A"), refresh_token: "rt_2" };
      const refreshed = await me(cookie);
      expect(refreshed.body).toMatchObject({ authenticated: true, user: { bouncerSub: sub, orgName: "Org A" } });
      expect(refreshed.cookie).not.toBeNull();
      expect(Object.fromEntries(grants.at(-1)!)).toMatchObject({
        grant_type: "refresh_token",
        refresh_token: "rt_1",
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      });

      // Switching organization re-scopes the session with the rotated refresh token. The pairwise
      // sub stays the same; the workspace follows the organization.
      fakeBouncer.userTokens = { access_token: "bnc_access", id_token: idToken("org_b", "Org B"), refresh_token: "rt_3" };
      const switchRes = await SELF.fetch(`${appOrigin}/auth/switch-org`, {
        method: "POST",
        headers: { Cookie: refreshed.cookie!, Origin: appOrigin, "Content-Type": "application/json" },
        body: JSON.stringify({ organization_id: "org_b" }),
      });
      expect(await switchRes.json()).toMatchObject({ user: { sub, orgId: "org_b", orgName: "Org B" } });
      expect(Object.fromEntries(grants.at(-1)!)).toMatchObject({
        grant_type: "refresh_token",
        refresh_token: "rt_2",
        organization_id: "org_b",
      });
      const switched = await me(sessionCookieFrom(switchRes)!);
      expect(switched.body).toMatchObject({ authenticated: true, user: { bouncerSub: sub, orgName: "Org B" } });
      expect(switched.body.org!.orgId).not.toBe(signedIn.body.org!.orgId);

      // Bouncer refusing the refresh ends the session and clears the cookie.
      vi.setSystemTime(Date.now() + 301_000);
      fakeBouncer.refuseRefresh = true;
      const ended = await SELF.fetch(`${appOrigin}/auth/me`, { headers: { Cookie: sessionCookieFrom(switchRes)! } });
      expect(await ended.json()).toMatchObject({ authenticated: false });
      expect(ended.headers.get("Set-Cookie")).toMatch(new RegExp(`^${SESSION_COOKIE}=;.*Max-Age=0`));
    } finally {
      vi.useRealTimers();
      restore();
    }
  });

  it("supports $dbRef cross-database references with metadata enrichment, querying, and graceful dangling refs on DB delete", async () => {
    const ctx = await bootstrapOrgAndDb("dbref");
    const orgStub = env.ORG_DO.getByName(doNames.org(ctx.orgId));

    // Create a second database inside the same org
    const db2 = await orgStub.createDatabase({
      name: "analytics-db",
      ownerId: ctx.ownerUserId,
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const ownerOrg = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc").authenticate({
          orgId: ctx.orgId,
          token: ctx.ownerKey,
        });

      // `$dbRef` fields index by target database ID once declared.
      await ownerOrg()
        .database(ctx.databaseId)
        .admin()
        .rulesApply({ rules: DEFAULT_RULES_SOURCE, indexedFields: [{ match: "workspaces/{workspaceId}", fields: ["analyticsDb"] }] });

      // 1. Write record referencing db2 (whole DB + specific record path) -> auto-enriched with orgId, name, linkedAt
      const created = await ownerOrg()
        .database(ctx.databaseId)
        .create("workspaces", {
          title: "Main Workspace",
          analyticsDb: { $dbRef: db2.id },
          featuredReport: { $dbRef: db2.id, path: "reports/q4" },
        });

      const refVal = created.data.analyticsDb as {
        $dbRef: string;
        orgId: string;
        name: string;
        linkedAt: string;
      };
      expect(refVal.$dbRef).toBe(db2.id);
      expect(refVal.orgId).toBe(ctx.orgId);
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
      const queried = await ownerOrg()
        .database(ctx.databaseId)
        .query({
          collection: "workspaces",
          collectionGroup: false,
          where: { analyticsDb: { $eq: { $dbRef: db2.id } } },
          limit: 10,
          explain: true,
        });
      expect(queried.records.length).toBe(1);
      expect(queried.records[0]!.id).toBe(created.id);
      expect(queried.explain?.indexUsed).toContain("analyticsDb");

      // 3. Unknown target DB -> rejected with NOT_FOUND; cross-org target -> rejected with ORG_MISMATCH
      await expect(
        ownerOrg()
          .database(ctx.databaseId)
          .create("workspaces", { title: "Bad", analyticsDb: { $dbRef: "db_does_not_exist" } }),
      ).rejects.toThrow("NOT_FOUND");
      await expect(
        ownerOrg()
          .database(ctx.databaseId)
          .create("workspaces", {
            title: "CrossOrg",
            analyticsDb: { $dbRef: db2.id, orgId: "tnt_other" },
          }),
      ).rejects.toThrow("ORG_MISMATCH");

      // 4. Deleting db2 succeeds immediately (no delete blocking); reference stays dangling
      const delRes = await ownerOrg().deleteDatabase({
        databaseId: db2.id,
        confirmDatabaseId: db2.id,
      });
      expect(delRes.deleted).toBe(true);

      // 5. Updating an unrelated field on the record with a dangling $dbRef still succeeds gracefully
      const updated = await ownerOrg()
        .database(ctx.databaseId)
        .update(created.path, { title: "Renamed Workspace" });
      expect(updated.data.title).toBe("Renamed Workspace");
      expect((updated.data.analyticsDb as { $dbRef: string }).$dbRef).toBe(db2.id);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("verifies Bouncer OAuth 2.1 ML-DSA-65 at+jwt access tokens (user & agent) on /mcp and serves RFC 9728 metadata", async () => {
    const bouncerOrigin = BOUNCER_ISSUER;
    const appOrigin = APP_ORIGIN;
    const resource = `${appOrigin}/mcp`;

    const userAccessToken = fakeBouncer.signAccessToken({
      sub: "usr_ada_pairwise",
      aud: resource,
      client_id: "dcr_claude_code",
      scope: "openid offline_access",
      jti: "at_user_1",
      actor_type: "user",
      role: "admin",
      roles: ["admin"],
      permissions: ["org:read", "db:manage", "data:read", "data:write"],
      org_id: "org_bouncer_mcp",
      org_name: "Bouncer MCP Org",
      name: "Ada Lovelace",
      preferred_username: "ada",
    });

    const agentAccessToken = fakeBouncer.signAccessToken({
      sub: "agt_cli_pi_durable",
      aud: resource,
      client_id: "cli_pi_durable",
      scope: "org:read data:read",
      jti: "at_agent_1",
      actor_type: "agent",
      role: "member",
      roles: ["member"],
      permissions: ["org:read", "data:read"],
      org_id: "org_bouncer_mcp",
      org_name: "Bouncer MCP Org",
      agent_name: "Pi Durable",
      agent_kind: "runtime",
    });

    const idTokenNotAccess = fakeBouncer.signIdToken({ sub: "usr_ada_pairwise", aud: resource, role: "admin" });

    const wrongAudienceToken = fakeBouncer.signAccessToken({
      sub: "usr_ada_pairwise",
      aud: "https://other.semistrict.com/mcp",
      client_id: "dcr_claude_code",
    });

    fakeBouncer.reset();
    const restore = fakeBouncer.install();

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

      // 2. RFC 9728 metadata names Bouncer as the authorization server
      const prmRes = await SELF.fetch(`${appOrigin}/.well-known/oauth-protected-resource/mcp`);
      expect(prmRes.status).toBe(200);
      expect(await prmRes.json()).toEqual({
        resource,
        authorization_servers: [bouncerOrigin],
        scopes_supported: [
          "openid",
          "offline_access",
          "org:read",
          "db:manage",
          "rules:read",
          "rules:write",
          "data:read",
          "data:write",
          "assets:write",
          "sessions:write",
          "billing:read",
          "org:manage",
          "connections:manage",
        ],
        bearer_methods_supported: ["header"],
      });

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
          params: { name: "database_manage", arguments: { action: "create", name: "bouncer-mcp-db" } },
        }),
      });
      expect(createRes.status).toBe(200);
      const createBody = await createRes.text();
      expect(createBody).toContain("bouncer-mcp-db");

      // 5. Bouncer client_credentials agent at+jwt in the same org reads org_overview and sees the DB!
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
          params: { name: "org_inspect", arguments: {} },
        }),
      });
      expect(agentRes.status).toBe(200);
      const agentBody = await agentRes.text();
      expect(agentBody).toContain("Bouncer MCP Org");
      expect(agentBody).toContain("bouncer-mcp-db");

      // 6. Opaque bat_ access tokens (Bouncer's default) are introspected with Flamingo's app token.
      const mcpCall = (token: string) =>
        SELF.fetch(resource, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "org_inspect", arguments: {} } }),
        });
      const opaqueUserToken = fakeBouncer.issueOpaqueAccessToken({
        sub: "usr_ada_pairwise",
        client_id: "dcr_claude_code",
        scope: "openid offline_access",
        role: "admin",
        roles: ["admin"],
        permissions: ["org:read", "db:manage", "data:read", "data:write"],
        org_id: "org_bouncer_mcp",
        org_name: "Bouncer MCP Org",
      });
      expect(opaqueUserToken).toMatch(/^bat_[A-Za-z0-9_-]{43}$/);
      const opaqueRes = await mcpCall(opaqueUserToken);
      expect(opaqueRes.status).toBe(200);
      expect(await opaqueRes.text()).toContain("bouncer-mcp-db");
      expect(fakeBouncer.introspections.at(-1)).toMatchObject({ token: opaqueUserToken, resource });
      expect(fakeBouncer.introspections.at(-1)!.bearer).toMatch(/^bapp_/);
      // Minted for another resource, or unknown to Bouncer: not active here.
      const otherAudience = fakeBouncer.issueOpaqueAccessToken({
        sub: "usr_ada_pairwise",
        client_id: "dcr_claude_code",
        aud: "https://other.semistrict.com/mcp",
      });
      expect((await mcpCall(otherAudience)).status).toBe(401);
      expect((await mcpCall(`bat_${"A".repeat(43)}`)).status).toBe(401);
    } finally {
      restore();
    }
  });

  it("broadcasts live presence across multiple users and tabs over hibernating WebSockets", async () => {
    const ctx = await bootstrapOrgAndDb("presence");

    const openPresenceWs = async (token: string) => {
      const res = await SELF.fetch(
        `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/realtime`,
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
    const ctx = await bootstrapOrgAndDb("asset-edit");

    // 1. Upload a JS asset (<1 MiB) and bind it to flamingo:pages/pg_app
    const uploadRes = await SELF.fetch(
      `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/assets/upload?filename=app.js`,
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
      `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/assets/upload?filename=logo.png`,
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
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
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
        `https://flamingo.test/sites/${ctx.orgId}/${ctx.databaseId}/app.js`,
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
    const ctx = await bootstrapOrgAndDb("tree-sub");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    const rpc = () =>
      newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
        .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
        .database(ctx.databaseId);

    try {
      // Seed an initial board document
      await rpc().create("boards", { title: "Engineering" }, { id: "brd_1" });

      // Open WebSocket and subscribe recursively to boards/brd_1
      const wsRes = await SELF.fetch(
        `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/realtime`,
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
    const ctx = await bootstrapOrgAndDb("search-vec");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    const ownerRpc = () =>
      newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
        .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
        .database(ctx.databaseId);
    const userRpc = () =>
      newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
        .authenticate({ orgId: ctx.orgId, token: ctx.endUserKey })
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
          // A legacy value fails the new schema but must not prevent indexing embedding.
          draftEmbedding: [1],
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
          vectorFields: [{
            match: "articles/{id}",
            fields: {
              draftEmbedding: { dimensions: 4, metric: "cosine" },
              embedding: { dimensions: 4, metric: "cosine" },
            },
          }],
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
    const ctx = await bootstrapOrgAndDb("after-seq");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    const rpc = () =>
      newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
        .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
        .database(ctx.databaseId);

    try {
      // Create 5 sequential records inside a board tree (seqs 1..5)
      for (let i = 1; i <= 5; i++) {
        await rpc().create("boards/brd_1/threads", { title: `Task ${i}`, idx: i }, { id: `t_${i}` });
      }

      const wsRes = await SELF.fetch(
        `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/realtime`,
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
      const dbStub = env.DATABASE_DO.getByName(doNames.database(ctx.orgId, ctx.databaseId));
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

  it("serves /.well-known/bouncer.json with Flamingo's origin key and its policy sealed to Bouncer", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      // Bouncer fetches this unauthenticated and follows no redirects.
      const wkRes = await SELF.fetch(`${APP_ORIGIN}/.well-known/bouncer.json`, { redirect: "manual" });
      expect(wkRes.status).toBe(200);
      expect(wkRes.headers.get("Content-Type")).toBe("application/json");
      expect(wkRes.headers.get("Cache-Control")).toBe("public, max-age=300");
      const raw = await wkRes.text();
      const wk = JSON.parse(raw) as {
        origin: string;
        keys: Array<{ kid: string; alg: string; use: string }>;
        policy: { alg: string; kid: string };
      };
      expect(wk.origin).toBe(APP_ORIGIN);
      // The key derived from vitest.config.ts's test BOUNCER_ORIGIN_SEED.
      expect(wk.keys.map(({ kid, alg, use }) => ({ kid, alg, use }))).toEqual([
        { kid: "pq_06HlHs9JG3nK", alg: "ML-DSA-65", use: "sig" },
      ]);
      expect(wk.policy).toMatchObject({ alg: "ML-KEM-768+A256GCM", kid: "kem_test" });
      // Flamingo publishes no admin email list: only Bouncer's own superadmins receive app_role "admin".
      // With `orgs: true`, `@bouncer/client@0.9.0` enables `auto_domain_orgs: true` by default.
      expect(await fakeBouncer.readPolicy()).toEqual({
        v: 1,
        name: "Flamingo",
        privacy_policy_uri: `${APP_ORIGIN}/privacy`,
        waitlist: true,
        orgs: true,
        auto_domain_orgs: true,
        roles: {
          admin: [
            "org:read",
            "db:manage",
            "rules:read",
            "rules:write",
            "data:read",
            "data:write",
            "assets:write",
            "sessions:write",
            "billing:read",
            "org:manage",
            "connections:manage",
          ],
          member: [
            "org:read",
            "db:manage",
            "rules:read",
            "rules:write",
            "data:read",
            "data:write",
            "assets:write",
            "sessions:write",
            "billing:read",
            "connections:manage",
          ],
        },
        request_name: true,
        request_username: true,
        native_clients: true,
        device_return_uris: [`${APP_ORIGIN}/`],
        impersonation_supported: true,
        temporary_accounts: true,
        temporary_token_format: "short",
        temporary_account_pow: "optional",
        appearance: {
          style: FLAMINGO_BOUNCER_APPEARANCE.style,
          radius: FLAMINGO_BOUNCER_APPEARANCE.radius,
          background_style: FLAMINGO_BOUNCER_APPEARANCE.backgroundStyle,
          fonts: FLAMINGO_BOUNCER_APPEARANCE.fonts,
          light: FLAMINGO_BOUNCER_APPEARANCE.light,
          dark: FLAMINGO_BOUNCER_APPEARANCE.dark,
        },
      });

      const post = await SELF.fetch(`${APP_ORIGIN}/.well-known/bouncer.json`, { method: "POST" });
      expect(post.status).toBe(405);
    } finally {
      restore();
    }
  });

  it("configures BouncerClient with Flamingo's light and dark appearance tokens", () => {
    const client = getBouncerClient(env, APP_ORIGIN);
    const config = client.toConfig() as { appearance?: typeof FLAMINGO_BOUNCER_APPEARANCE };
    expect(config.appearance).toEqual(FLAMINGO_BOUNCER_APPEARANCE);

    const hexRe = /^#[0-9a-f]{6}$/;
    for (const palette of [FLAMINGO_BOUNCER_APPEARANCE.light, FLAMINGO_BOUNCER_APPEARANCE.dark]) {
      expect(palette).toBeDefined();
      for (const color of Object.values(palette!)) {
        expect(color).toMatch(hexRe);
      }
    }
  });

  it("lets Flamingo superadmins manage Bouncer org auto-join domains and lets org admins rename orgs", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const superadminCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_superadmin",
          app_role: "admin",
          org_id: "org_main",
          org_name: "Main",
          role: "member",
          roles: ["member"],
        }),
      });
      const orgAdminCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_org_admin",
          app_role: "member",
          org_id: "org_lc",
          org_name: "LangChain",
          role: "admin",
          roles: ["admin"],
        }),
      });

      fakeBouncer.onApi("GET", "/api/v1/orgs", (call) => {
        expect(call.actSub).toBeNull();
        return Response.json({
          object: "list",
          data: [
            {
              organization: {
                object: "organization",
                id: "org_lc",
                name: "LangChain",
                slug: "langchain",
                domains: ["langchain.dev"],
                auto_join_domains: true,
                auto_domain_org: false,
                metadata: {},
                created_at: 1,
                updated_at: 1,
              },
              membership: null,
            },
          ],
        });
      });
      fakeBouncer.onApi("POST", "/api/v1/orgs", (call) => {
        const body = call.body as {
          name: string;
          domains?: string[];
          auto_join_domains?: boolean;
        };
        return Response.json(
          {
            object: "organization",
            id: "org_new",
            name: body.name,
            slug: body.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
            domains: body.domains ?? [],
            auto_join_domains: Boolean(body.auto_join_domains),
            auto_domain_org: false,
            metadata: {},
            created_at: 2,
            updated_at: 2,
            membership: null,
          },
          { status: 201 },
        );
      });
      fakeBouncer.onApi("PATCH", "/api/v1/orgs/org_lc", (call) => {
        const body = call.body as {
          name?: string;
          domains?: string[];
          auto_join_domains?: boolean;
        };
        return Response.json({
          object: "organization",
          id: "org_lc",
          name: body.name ?? "LangChain",
          slug: "langchain",
          domains: body.domains ?? ["langchain.dev"],
          auto_join_domains: body.auto_join_domains ?? true,
          auto_domain_org: false,
          metadata: {},
          created_at: 1,
          updated_at: 3,
        });
      });

      // Org admins cannot call superadmin Bouncer org routes.
      expect(
        (await SELF.fetch(`${APP_ORIGIN}/v1/superadmin/bouncer/orgs`, { headers: { Cookie: orgAdminCookie } })).status,
      ).toBe(403);
      expect(
        (
          await SELF.fetch(`${APP_ORIGIN}/v1/superadmin/bouncer/orgs/org_lc`, {
            method: "PATCH",
            headers: { Cookie: orgAdminCookie, "Content-Type": "application/json" },
            body: JSON.stringify({ domains: ["langchain.dev"], auto_join_domains: true }),
          })
        ).status,
      ).toBe(403);

      // Superadmin lists all Bouncer orgs (as the app, no Bouncer-Act-Sub) with derived Flamingo orgId.
      const listRes = await SELF.fetch(`${APP_ORIGIN}/v1/superadmin/bouncer/orgs`, {
        headers: { Cookie: superadminCookie },
      });
      expect(listRes.status).toBe(200);
      const listData = (await listRes.json()) as {
        orgs: Array<{ id: string; flamingoOrgId: string; name: string; domains: string[]; auto_join_domains: boolean }>;
      };
      expect(listData.orgs).toHaveLength(1);
      expect(listData.orgs[0]).toMatchObject({
        id: "org_lc",
        name: "LangChain",
        domains: ["langchain.dev"],
        auto_join_domains: true,
      });
      expect(listData.orgs[0]!.flamingoOrgId).toMatch(/^tnt_[0-9a-f]{20}$/);

      // Superadmin creates and updates org auto-join domains via superadmin API.
      const createRes = await SELF.fetch(`${APP_ORIGIN}/v1/superadmin/bouncer/orgs`, {
        method: "POST",
        headers: { Cookie: superadminCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "LangChain", domains: ["@LangChain.dev"], auto_join_domains: true }),
      });
      expect(createRes.status).toBe(201);
      expect(await createRes.json()).toMatchObject({
        organization: { id: "org_new", name: "LangChain", domains: ["langchain.dev"], auto_join_domains: true },
      });

      const patchRes = await SELF.fetch(`${APP_ORIGIN}/v1/superadmin/bouncer/orgs/org_lc`, {
        method: "PATCH",
        headers: { Cookie: superadminCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ domains: ["langchain.dev", "langchain.com"], auto_join_domains: true }),
      });
      expect(patchRes.status).toBe(200);
      expect(await patchRes.json()).toMatchObject({
        organization: { id: "org_lc", domains: ["langchain.dev", "langchain.com"], auto_join_domains: true },
      });

      // Console PATCH /api/console/orgs/:orgId lets org admins rename, but blocks non-superadmin domain edits.
      const blockedDomainRes = await SELF.fetch(`${APP_ORIGIN}/api/console/orgs/org_lc`, {
        method: "PATCH",
        headers: { Cookie: orgAdminCookie, Origin: APP_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ domains: ["evil.dev"], auto_join_domains: true }),
      });
      expect(blockedDomainRes.status).toBe(403);

      const renameRes = await SELF.fetch(`${APP_ORIGIN}/api/console/orgs/org_lc`, {
        method: "PATCH",
        headers: { Cookie: orgAdminCookie, Origin: APP_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "LangChain Inc" }),
      });
      expect(renameRes.status).toBe(200);
      expect(await renameRes.json()).toMatchObject({
        organization: { id: "org_lc", name: "LangChain Inc" },
      });
      expect(fakeBouncer.apiCalls.at(-1)).toMatchObject({
        method: "PATCH",
        path: "/api/v1/orgs/org_lc",
        actSub: "usr_org_admin",
        body: { name: "LangChain Inc" },
      });
    } finally {
      restore();
    }
  });

  it("supports Bouncer-native admin impersonation (/auth/impersonate, act claim, session binding, stop) and publishes /privacy", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const superadminCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_superadmin",
          name: "Ramon",
          app_role: "admin",
          org_id: "org_home",
          org_name: "Home Org",
          role: "admin",
          roles: ["admin"],
        }),
      });
      const aliceCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_alice_sub",
          name: "Alice",
          app_role: "member",
          org_id: "org_lc",
          org_name: "LangChain",
          role: "member",
          roles: ["member"],
        }),
      });
      const adminMeBefore = (await (
        await SELF.fetch(`${APP_ORIGIN}/auth/me`, { headers: { Cookie: superadminCookie } })
      ).json()) as { user: { id: string; sessionId: string; superadmin: boolean } };
      expect(adminMeBefore.user.superadmin).toBe(true);
      expect(adminMeBefore.user.sessionId).toBeTruthy();

      const aliceMe = (await (
        await SELF.fetch(`${APP_ORIGIN}/auth/me`, { headers: { Cookie: aliceCookie } })
      ).json()) as { user: { id: string }; org: { orgId: string } };

      fakeBouncer.onApi("GET", "/api/v1/orgs/org_lc/members", (call) => {
        expect(call.actSub).toBeNull();
        return Response.json({
          object: "list",
          data: [
            {
              object: "organization_membership",
              id: "mem_alice",
              organization_id: "org_lc",
              user_sub: "usr_alice_sub",
              status: "active",
              role: { slug: "member" },
              roles: [{ slug: "member" }],
              permissions: [],
              custom_attributes: {},
              created_at: 1,
              updated_at: 1,
            },
          ],
        });
      });

      // Non-superadmins cannot list arbitrary org members.
      expect(
        (
          await SELF.fetch(`${APP_ORIGIN}/v1/superadmin/bouncer/orgs/org_lc/members`, {
            headers: { Cookie: aliceCookie },
          })
        ).status,
      ).toBe(403);

      // Superadmin lists members of org_lc and sees Alice's UserDO displayName.
      const membersRes = await SELF.fetch(`${APP_ORIGIN}/v1/superadmin/bouncer/orgs/org_lc/members`, {
        headers: { Cookie: superadminCookie },
      });
      expect(membersRes.status).toBe(200);
      expect(await membersRes.json()).toMatchObject({
        orgId: "org_lc",
        flamingoOrgId: aliceMe.org.orgId,
        members: [
          {
            user_sub: "usr_alice_sub",
            flamingoUserId: aliceMe.user.id,
            displayName: "Alice",
            roles: ["member"],
          },
        ],
      });

      // 1. Start Bouncer-native impersonation via GET /auth/impersonate -> Bouncer -> /auth/callback.
      const startRes = await SELF.fetch(
        `${APP_ORIGIN}/auth/impersonate?sub=usr_alice_sub&organization_id=org_lc&return_to=%2F`,
        { headers: { Cookie: superadminCookie }, redirect: "manual" },
      );
      expect(startRes.status).toBe(302);
      const authUrl = new URL(startRes.headers.get("Location")!);
      expect(authUrl.origin).toBe(BOUNCER_ISSUER);
      expect(authUrl.searchParams.get("organization_id")).toBe("org_lc");
      const state = authUrl.searchParams.get("state")!;
      const nonce = authUrl.searchParams.get("nonce")!;
      const stateCookie = startRes.headers.getSetCookie()[0]!.split(";")[0]!;

      const impRefreshToken = `rt_imp_${crypto.randomUUID()}`;
      fakeBouncer.userTokens = {
        access_token: "bnc_imp_access",
        refresh_token: impRefreshToken,
        id_token: fakeBouncer.signIdToken({
          sub: "usr_alice_sub",
          name: "Alice",
          nonce,
          app_role: "member",
          org_id: "org_lc",
          org_name: "LangChain",
          role: "member",
          roles: ["member"],
          act: { sub: "usr_superadmin", app_role: "admin" },
        }),
      };
      const cbRes = await SELF.fetch(
        `${APP_ORIGIN}/auth/callback?code=imp_code&state=${encodeURIComponent(state)}`,
        {
          headers: { Cookie: `${superadminCookie}; ${stateCookie}` },
          redirect: "manual",
        },
      );
      expect(cbRes.status).toBe(302);
      const impCookie = cbRes.headers
        .getSetCookie()
        .find((c) => c.startsWith("__Host-bouncer_impersonation="))!
        .split(";")[0]!;
      const asAliceCookie = `${superadminCookie}; ${impCookie}`;

      // 2. While impersonating Alice: /auth/me reflects Alice's identity & member role, appAdmin is false, and impersonating is set.
      const asAliceMe = (await (
        await SELF.fetch(`${APP_ORIGIN}/auth/me`, { headers: { Cookie: asAliceCookie } })
      ).json()) as {
        user: {
          id: string;
          name: string;
          roles: string[];
          superadmin: boolean;
          sessionId: string;
          impersonating: { actorSub: string; selfOrgView: boolean; targetSub: string; targetName: string };
        };
        org: { orgId: string };
      };
      expect(asAliceMe.org.orgId).toBe(aliceMe.org.orgId);
      expect(asAliceMe.user).toMatchObject({
        id: aliceMe.user.id,
        name: "Alice",
        roles: ["member"],
        superadmin: false,
        impersonating: {
          actorSub: "usr_superadmin",
          selfOrgView: false,
          targetSub: "usr_alice_sub",
          targetName: "Alice",
        },
      });
      expect(asAliceMe.user.sessionId).not.toBe(adminMeBefore.user.sessionId);

      // Superadmin screens and org-admin actions stay closed while impersonating member Alice.
      expect(
        (await SELF.fetch(`${APP_ORIGIN}/v1/superadmin/bouncer/orgs`, { headers: { Cookie: asAliceCookie } })).status,
      ).toBe(403);
      expect(
        (
          await SELF.fetch(`${APP_ORIGIN}/api/console/org/theme`, {
            method: "PUT",
            headers: { Cookie: asAliceCookie, Origin: APP_ORIGIN, "Content-Type": "application/json" },
            body: JSON.stringify({ theme: { name: "Test" } }),
          })
        ).status,
      ).toBe(403);

      // Stale write bound to the pre-impersonation sessionId is rejected (cross-tab protection).
      const staleRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
        method: "POST",
        headers: {
          Cookie: asAliceCookie,
          Origin: APP_ORIGIN,
          "Content-Type": "application/json",
          "X-Flamingo-Session-Id": adminMeBefore.user.sessionId,
        },
        body: JSON.stringify({ name: "Should Fail" }),
      });
      expect(staleRes.status).toBe(401);

      // Org creation and cross-org edits are blocked while impersonating.
      expect(
        (
          await SELF.fetch(`${APP_ORIGIN}/api/console/orgs`, {
            method: "POST",
            headers: { Cookie: asAliceCookie, Origin: APP_ORIGIN, "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Other Org" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await SELF.fetch(`${APP_ORIGIN}/api/console/orgs/org_other`, {
            method: "PATCH",
            headers: { Cookie: asAliceCookie, Origin: APP_ORIGIN, "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Renamed Other" }),
          })
        ).status,
      ).toBe(403);

      // 3. Stop impersonating via POST /auth/impersonate/stop: revokes token at Bouncer and restores admin session.
      const stopRes = await SELF.fetch(`${APP_ORIGIN}/auth/impersonate/stop`, {
        method: "POST",
        headers: { Cookie: asAliceCookie, Origin: APP_ORIGIN },
      });
      expect(stopRes.status).toBe(200);
      expect(fakeBouncer.revokedTokens).toContain(impRefreshToken);
      expect(stopRes.headers.getSetCookie().some((c) => c.startsWith("__Host-bouncer_impersonation=;"))).toBe(true);

      // 4. Privacy policy is published at /docs/privacy.md and /privacy disclosing Bouncer impersonation.
      const privacyMdRes = await SELF.fetch(`${APP_ORIGIN}/docs/privacy.md`);
      expect(privacyMdRes.status).toBe(200);
      const privacyMd = await privacyMdRes.text();
      expect(privacyMd).toContain("impersonate any user in any organization");
      expect(privacyMd).toContain("impersonation_supported: true");
      const privacyHtmlRes = await SELF.fetch(`${APP_ORIGIN}/privacy`);
      expect(privacyHtmlRes.status).toBe(200);
      expect(await privacyHtmlRes.text()).toContain("Privacy Policy");
    } finally {
      restore();
    }
  });

  it("supports server-side long-polling over MCP (records_watch: recursive, returnOnFirst, afterSeq, timeout)", async () => {
    const ctx = await bootstrapOrgAndDb("mcp-watch", { opsLimit: 100_000 });
    const orgStub = env.ORG_DO.getByName(doNames.org(ctx.orgId));
    const agent = await orgStub.registerAgent({ name: "watch-bot", kind: "coding", scopes: ["*"] });
    const tokenRes = await SELF.fetch("https://flamingo.test/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        org_id: ctx.orgId,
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

    const created = await mcp("database_manage", { action: "create", name: "watch-db" });
    expect(created.isError).toBe(false);
    const databaseId = created.body.id as string;

    // 1. Bounded timeout when collection is empty and no writes arrive
    const emptyTimeout = await mcp("records_watch", {
      databaseId,
      collection: "channels/dev",
      recursive: true,
      timeoutMs: 60,
      returnOnFirst: true,
    });
    expect(emptyTimeout.isError).toBe(false);
    expect(emptyTimeout.body).toMatchObject({
      collection: "channels/dev",
      recursive: true,
      timedOut: true,
      reason: "timeout",
      events: [],
      overflow: null,
    });
    const seq0 = emptyTimeout.body.lastSeq as number;

    // 2. Blocking long-poll woken up immediately by a nested recursive write
    const waitingPromise = mcp("records_watch", {
      databaseId,
      collection: "channels/dev",
      recursive: true,
      includeInitial: false,
      timeoutMs: 3_000,
      returnOnFirst: true,
    });

    // Give the long-poll a brief tick to register, then write a deeply nested reply
    await new Promise((r) => setTimeout(r, 60));
    const write1 = await mcp("records_mutate", {
      databaseId,
      operations: [
        {
          op: "create",
          collection: "channels/dev/threads/t_1/replies",
          id: "r_1",
          data: { body: "Woke up!" },
        },
      ],
    });
    expect(write1.isError).toBe(false);

    const woken = await waitingPromise;
    expect(woken.isError).toBe(false);
    expect(woken.body).toMatchObject({
      timedOut: false,
      reason: "event",
      snapshot: null,
    });
    const wokenEvents = woken.body.events as Array<{ seq: number; event: string; record: { path: string; data: { body: string } } }>;
    expect(wokenEvents).toHaveLength(1);
    expect(wokenEvents[0]!.event).toBe("create");
    expect(wokenEvents[0]!.record.path).toBe("channels/dev/threads/t_1/replies/r_1");
    expect(wokenEvents[0]!.record.data.body).toBe("Woke up!");
    const seq1 = woken.body.lastSeq as number;
    expect(seq1).toBeGreaterThan(seq0);

    // 3. Immediate return on non-empty initial snapshot with returnOnFirst: true
    const immediate = await mcp("records_watch", {
      databaseId,
      collection: "channels/dev",
      recursive: true,
      timeoutMs: 3_000,
      returnOnFirst: true,
    });
    expect(immediate.isError).toBe(false);
    expect(immediate.body).toMatchObject({ timedOut: false, reason: "snapshot", events: [] });
    const snap = immediate.body.snapshot as { records: Array<{ path: string }> };
    expect(snap.records.map((r) => r.path)).toContain("channels/dev/threads/t_1/replies/r_1");

    // 4. Gapless afterSeq replay catches a change written between tool calls
    const write2 = await mcp("records_mutate", {
      databaseId,
      operations: [
        {
          op: "create",
          collection: "channels/dev/threads/t_1/replies",
          id: "r_2",
          data: { body: "Between turns" },
        },
      ],
    });
    expect(write2.isError).toBe(false);

    const replayed = await mcp("records_watch", {
      databaseId,
      collection: "channels/dev",
      recursive: true,
      afterSeq: seq1,
      timeoutMs: 3_000,
      returnOnFirst: true,
    });
    expect(replayed.isError).toBe(false);
    expect(replayed.body).toMatchObject({ timedOut: false, reason: "event", snapshot: null });
    const replayEvents = replayed.body.events as Array<{ event: string; record: { path: string } }>;
    expect(replayEvents).toHaveLength(1);
    expect(replayEvents[0]!.record.path).toBe("channels/dev/threads/t_1/replies/r_2");
  });

  it("refuses to talk to Bouncer without an origin key", () => {
    expect(() => getBouncerClient({ ...env, BOUNCER_ORIGIN_SEED: undefined }, APP_ORIGIN)).toThrow(
      "BOUNCER_ORIGIN_SEED is not configured.",
    );
  });

  it("scopes the site-preview cookie to one database's site data plane and exposes pages_preview on /mcp", async () => {
    const ctx = await bootstrapOrgAndDb("site-preview", { opsLimit: 10_000 });
    const orgStub = env.ORG_DO.getByName(doNames.org(ctx.orgId));
    const otherDb = await orgStub.createDatabase({ name: "other-db", ownerId: ctx.ownerUserId });

    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const root = newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc");
      const db1 = root.authenticate({ orgId: ctx.orgId, token: ctx.ownerKey }).database(ctx.databaseId);
      const db2 = root.authenticate({ orgId: ctx.orgId, token: ctx.ownerKey }).database(otherDb.id);
      await Promise.all([
        db1.create("flamingo:pages", {
          route: "/",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><h1>Private Site 1</h1>",
        }),
        db1.create("tasks", { title: "Secret Task 1" }, { id: "t1" }),
        db2.create("flamingo:pages", {
          route: "/",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><h1>Private Site 2</h1>",
        }),
        db2.create("tasks", { title: "Secret Task 2" }, { id: "t2" }),
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }

    const previewToken = await mintSitePreviewToken(env, {
      orgId: ctx.orgId,
      databaseId: ctx.databaseId,
      hideChrome: true,
      auth: {
        orgId: ctx.orgId,
        principalType: "user",
        uid: ctx.endUserId,
        issuer: null,
        member: { id: `mem_${ctx.orgId}:${ctx.endUserId}`, roles: ["member"], dbGrants: ["*"] },
        dbRoles: [],
        agent: null,
        session: null,
        claims: {},
        scopes: ["data:read"],
      },
    });
    const cookieHeader = `${SITE_PREVIEW_COOKIE}=${encodeURIComponent(previewToken)}`;

    // 1. Accepted on the target database's hosted site shell (with chrome hidden)
    const site1Res = await SELF.fetch(`https://flamingo.test/sites/${ctx.orgId}/${ctx.databaseId}/`, {
      headers: { Cookie: cookieHeader },
    });
    expect(site1Res.status).toBe(200);
    const shellHtml = await site1Res.text();
    const shellCfg = JSON.parse(
      /<script type="application\/json" id="flamingo-shell-config">(.*?)<\/script>/.exec(shellHtml)![1]!,
    ) as { chrome: boolean; viewer: { uid: string | null } };
    expect(shellCfg.chrome).toBe(false);
    expect(shellCfg.viewer.uid).toBe(ctx.endUserId);

    // 2. Rejected on a different database in the same org (preview cookie is single-DB -> 401 UNAUTHENTICATED)
    const site2Res = await SELF.fetch(`https://flamingo.test/sites/${ctx.orgId}/${otherDb.id}/`, {
      headers: { Cookie: cookieHeader },
    });
    expect(site2Res.status).toBe(401);

    // 3. Accepted on Cap'n Web `/rpc` site() for target db only; never grants /auth/me or console actions
    const rpcFetch: typeof fetch = (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const headers = new Headers(req.headers);
      headers.set("Cookie", cookieHeader);
      return SELF.fetch(new Request(req, { headers }));
    };
    const origFetch2 = globalThis.fetch;
    globalThis.fetch = rpcFetch;
    try {
      const site1 = newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc").site({
        orgId: ctx.orgId,
        databaseId: ctx.databaseId,
      });
      expect((await site1.get("tasks/t1"))?.data).toMatchObject({ title: "Secret Task 1" });

      const site2 = newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc").site({
        orgId: ctx.orgId,
        databaseId: otherDb.id,
      });
      await expect((async () => await site2.get("tasks/t2"))()).rejects.toThrow("UNAUTHENTICATED");
    } finally {
      globalThis.fetch = origFetch2;
    }

    const authMe = await SELF.fetch("https://flamingo.test/auth/me", { headers: { Cookie: cookieHeader } });
    expect(await authMe.json()).toMatchObject({ authenticated: false });

    const consoleRes = await SELF.fetch("https://flamingo.test/api/console/databases", {
      method: "POST",
      headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "nope" }),
    });
    expect(consoleRes.status).toBe(401);

    // 4. `pages_preview` is listed on `/mcp` for data:read callers and validates routes cleanly
    const tokenRes = await SELF.fetch("https://flamingo.test/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        org_id: ctx.orgId,
        client_id: ctx.agentCreds.clientId,
        client_secret: ctx.agentCreds.clientSecret,
      }),
    });
    const { access_token } = (await tokenRes.json()) as { access_token: string };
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
    expect(await listRes.text()).toContain("pages_preview");

    const callMissingRes = await SELF.fetch("https://flamingo.test/mcp", {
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
        params: { name: "pages_preview", arguments: { databaseId: ctx.databaseId, route: "/missing" } },
      }),
    });
    expect(callMissingRes.status).toBe(200);
    expect(await callMissingRes.text()).toContain("NOT_FOUND");
  });

  it("injects native Flamingo styling by default, lets org admins customize org styling, and blocks non-admins", async () => {
    const ctx = await bootstrapOrgAndDb("themed-site");
    // Promote ownerUserId to org admin while endUserId stays a regular org member.
    await env.MEMBER_DO.getByName(doNames.member(ctx.orgId, ctx.ownerUserId)).upsertMember({
      orgId: ctx.orgId,
      principalId: ctx.ownerUserId,
      principalType: "user",
      roles: ["admin", "member"],
      dbGrants: ["*"],
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const dbStub = newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
        .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
        .database(ctx.databaseId);

      await dbStub.batch([
        {
          op: "create",
          collection: "flamingo:pages",
          data: {
            route: "/",
            contentType: "text/html; charset=utf-8",
            body: "<!doctype html><html><head><title>App</title></head><body><h1>Hello</h1></body></html>",
          },
        },
        {
          op: "create",
          collection: "flamingo:pages",
          data: {
            route: "/raw",
            contentType: "text/html; charset=utf-8",
            theme: "none",
            body: "<!doctype html><html><head><title>Raw</title></head><body><h1>Raw</h1></body></html>",
          },
        },
        {
          op: "create",
          collection: "flamingo:pages",
          data: {
            route: "/pinned",
            contentType: "text/html; charset=utf-8",
            theme: "flamingo",
            body: "<!doctype html><html><head><title>Pinned</title></head><body><h1>Pinned</h1></body></html>",
          },
        },
      ]);

      const siteUrl = `https://flamingo.test/sites/${ctx.orgId}/${ctx.databaseId}`;
      const fetchPage = async (routePath: string) => {
        const shellRes = await SELF.fetch(`${siteUrl}${routePath}`, {
          headers: { Authorization: `Bearer ${ctx.ownerKey}` },
        });
        expect(shellRes.status).toBe(200);
        const shellHtml = await shellRes.text();
        const config = JSON.parse(
          /<script type="application\/json" id="flamingo-shell-config">(.*?)<\/script>/.exec(shellHtml)![1]!,
        ) as { sandboxBase: string };
        const pageRes = await SELF.fetch(`https://flamingo.test${config.sandboxBase}${routePath}`);
        expect(pageRes.status).toBe(200);
        return { shellHtml, etag: pageRes.headers.get("ETag")!, html: await pageRes.text() };
      };

      // 1. Default across orgs: native Flamingo dark styling injected into both shell & page.
      const initial = await fetchPage("/");
      expect(initial.shellHtml).toContain("background: oklch(0.145 0.014 264);");
      expect(initial.html).toContain('<style id="flamingo-theme">:where(:root){color-scheme:dark;');
      expect(initial.html).toContain("--primary:oklch(0.69 0.21 355);");

      // 2. Mint OAuth tokens for an org admin (owner) and a regular non-admin member.
      const orgStub = env.ORG_DO.getByName(doNames.org(ctx.orgId));
      const adminTok = await orgStub.issueUserOAuthToken({
        userId: ctx.ownerUserId,
        scopes: ["org:read", "org:manage"],
      });
      const memberTok = await orgStub.issueUserOAuthToken({
        userId: ctx.endUserId,
        scopes: ["org:read", "org:manage"],
      });
      const callMcp = async (token: string, name: string, args: Record<string, unknown>) => {
        const res = await SELF.fetch("https://flamingo.test/mcp", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
        expect(res.status).toBe(200);
        const text = await res.text();
        const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
        const rpc = JSON.parse(json) as { result: { isError?: boolean; content: Array<{ text: string }> } };
        return { isError: Boolean(rpc.result.isError), payload: JSON.parse(rpc.result.content[0]!.text) };
      };

      // Regular member can read org theme...
      const memberRead = await callMcp(memberTok.access_token, "org_inspect", { section: "theme" });
      expect(memberRead.isError).toBe(false);
      expect(memberRead.payload).toMatchObject({ customized: false, appearance: "system" });

      // ...but is rejected when trying to update org styling (even if token carried org:manage).
      const memberWrite = await callMcp(memberTok.access_token, "org_manage", {
        action: "set_theme",
        theme: { appearance: "light", colors: { primary: "#00aa88" } },
      });
      expect(memberWrite.isError).toBe(true);
      expect(memberWrite.payload.error.code).toBe("FORBIDDEN_SCOPE");

      // 3. Org admin customizes org theme via MCP.
      const adminWrite = await callMcp(adminTok.access_token, "org_manage", {
        action: "set_theme",
        theme: {
          appearance: "light",
          colors: { primary: "#2563eb", background: "#f8fafc" },
          fonts: { sans: '"Plus Jakarta Sans", sans-serif', googleFonts: ["Plus Jakarta Sans:wght@400;700"] },
          radius: "10px",
          customCss: ".acme-banner { letter-spacing: 0.02em; }",
          guidelines: "Use crisp white cards on slate background.",
        },
      });
      expect(adminWrite.isError).toBe(false);
      expect(adminWrite.payload).toMatchObject({
        customized: true,
        version: 1,
        appearance: "light",
        guidelines: "Use crisp white cards on slate background.",
      });

      // Hosted page immediately inherits the org theme, Google Fonts link, custom CSS, shell bg, and new ETag.
      const customized = await fetchPage("/");
      expect(customized.etag).not.toBe(initial.etag);
      expect(customized.shellHtml).toContain("background: #f8fafc;");
      expect(customized.html).toContain('<link rel="stylesheet" href="/fonts/css2?family=Plus+Jakarta+Sans:wght@400;700&display=swap">');
      expect(customized.html).toContain(":where(:root){color-scheme:light;");
      expect(customized.html).toContain("--primary:#2563eb;");
      expect(customized.html).toContain("--ring:#2563eb;");
      expect(customized.html).toContain(".acme-banner { letter-spacing: 0.02em; }");

      // 4. Per-page modes: `theme: "none"` skips injection; `theme: "flamingo"` ignores org overrides.
      const rawPage = await fetchPage("/raw");
      expect(rawPage.html).not.toContain('id="flamingo-theme"');
      const pinnedPage = await fetchPage("/pinned");
      expect(pinnedPage.html).toContain("--primary:oklch(0.69 0.21 355);");
      expect(pinnedPage.html).not.toContain("#2563eb");

      // 5. Org admin resets back to native Flamingo default; ETag advances monotonically.
      const reset = await callMcp(adminTok.access_token, "org_manage", { action: "set_theme", theme: null });
      expect(reset.isError).toBe(false);
      expect(reset.payload).toMatchObject({ customized: false, appearance: "system" });
      const afterReset = await fetchPage("/");
      expect(afterReset.etag).not.toBe(initial.etag);
      expect(afterReset.etag).not.toBe(customized.etag);
      expect(afterReset.html).toContain("--primary:oklch(0.69 0.21 355);");
      expect(afterReset.html).not.toContain("#2563eb");
    } finally {
      globalThis.fetch = origFetch;
    }

    // 6. Console HTTP API: org admin can PUT/DELETE /api/console/org/theme; regular member gets 403.
    fakeBouncer.reset();
    const restoreBouncer = fakeBouncer.install();
    try {
      const makeSessionCookie = async (sub: string, roles: string[]) => {
        const login = await SELF.fetch(`${APP_ORIGIN}/auth/login`, { redirect: "manual" });
        const loc = new URL(login.headers.get("Location")!);
        const txCookie = login.headers.get("Set-Cookie")!.split(";")[0]!;
        const idToken = fakeBouncer.signIdToken({
          sub,
          aud: APP_ORIGIN,
          nonce: loc.searchParams.get("nonce"),
          org_id: "org_console_theme",
          org_name: "Console Theme Org",
          role: roles[0]!,
          roles,
          name: sub,
        });
        fakeBouncer.userTokens = { id_token: idToken, access_token: `at_${sub}`, token_type: "Bearer", expires_in: 3600 };
        const cb = await SELF.fetch(
          `${APP_ORIGIN}/auth/callback?code=code_${sub}&state=${loc.searchParams.get("state")}`,
          { headers: { Cookie: txCookie }, redirect: "manual" },
        );
        expect(cb.status).toBe(302);
        return sessionCookieFrom(cb)!;
      };

      const adminCookie = await makeSessionCookie("usr_theme_admin", ["admin"]);
      const memberCookie = await makeSessionCookie("usr_theme_member", ["member"]);

      const memberGet = await SELF.fetch(`${APP_ORIGIN}/api/console/org/theme`, {
        headers: { Cookie: memberCookie },
      });
      expect(memberGet.status).toBe(200);
      expect(await memberGet.json()).toMatchObject({ customized: false, appearance: "system" });

      const memberPut = await SELF.fetch(`${APP_ORIGIN}/api/console/org/theme`, {
        method: "PUT",
        headers: { Cookie: memberCookie, Origin: APP_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ theme: { appearance: "light", colors: { primary: "#dc2626" } } }),
      });
      expect(memberPut.status).toBe(403);
      expect(((await memberPut.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN_SCOPE");

      const adminPut = await SELF.fetch(`${APP_ORIGIN}/api/console/org/theme`, {
        method: "PUT",
        headers: { Cookie: adminCookie, Origin: APP_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ theme: { appearance: "light", colors: { primary: "#16a34a" } } }),
      });
      expect(adminPut.status).toBe(200);
      expect(await adminPut.json()).toMatchObject({ customized: true, appearance: "light" });

      const adminDel = await SELF.fetch(`${APP_ORIGIN}/api/console/org/theme`, {
        method: "DELETE",
        headers: { Cookie: adminCookie, Origin: APP_ORIGIN },
      });
      expect(adminDel.status).toBe(200);
      expect(await adminDel.json()).toMatchObject({ customized: false, appearance: "system" });
    } finally {
      restoreBouncer();
    }
  });

  it("supports built-in native shell comments (flamingo:comments, Cap'n Web mutual distrust, built-in rules, and named MCP agent interop)", async () => {
    const ctx = await bootstrapOrgAndDb("comments-native");
    const { orgId, databaseId: dbId, ownerUserId, endUserId, ownerKey } = ctx;
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, dbId));

    const ownerAuth = {
      orgId,
      principalType: "user" as const,
      uid: ownerUserId,
      issuer: null,
      member: { id: `mem_${orgId}:${ownerUserId}`, roles: ["member"], dbGrants: ["*"] },
      dbRoles: ["owner"],
      agent: null,
      session: null,
      claims: { name: "Alice" },
      scopes: ["*"],
    };

    await dbStub.createRecord(ownerAuth, "flamingo:pages", {
      route: "/",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><html><body><h1>Architecture</h1><svg id='arch-svg'></svg></body></html>",
    });
    await dbStub.createRecord(ownerAuth, "flamingo:pages", {
      route: "/clean",
      contentType: "text/html; charset=utf-8",
      comments: false,
      body: "<!doctype html><html><body><h1>Clean</h1></body></html>",
    });

    // 1. Verify generic page-bridge bundle serves cleanly (and retired extension-sdk bundle is gone)
    const pageBridgeRes = await SELF.fetch("https://flamingo.test/__flamingo/page-bridge.js");
    expect(pageBridgeRes.status).toBe(200);
    expect(pageBridgeRes.headers.get("Content-Type")).toContain("javascript");
    const extSdkRes = await SELF.fetch("https://flamingo.test/__flamingo/extension-sdk.js");
    expect(extSdkRes.status).toBe(404);

    // 2. Register a named coding agent (`Claude Code`)
    const codingAgent = await orgStub.registerAgent({
      name: "Claude Code",
      kind: "coding",
      scopes: ["*"],
    });
    await dbStub.setPrincipalRoles(ownerAuth, codingAgent.agentId, ["owner"]);
    const tokenRes = await SELF.fetch("https://flamingo.test/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        org_id: orgId,
        client_id: codingAgent.clientId,
        client_secret: codingAgent.clientSecret,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const { access_token } = (await tokenRes.json()) as { access_token: string };
    const mcpHeaders = {
      Authorization: `Bearer ${access_token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };

    const initRes = await SELF.fetch("https://flamingo.test/mcp", {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "Claude Code", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    await initRes.text();

    // 3. Set a custom org theme and verify shell + sandboxed page bridge inherit it (and `comments: false` opts out)
    await orgStub.setOrgTheme(
      {
        appearance: "light",
        colors: { primary: "#0f766e", background: "#fafaf9" },
        fonts: { sans: '"Plus Jakarta Sans", sans-serif', googleFonts: ["Plus Jakarta Sans:wght@400;600"] },
        radius: "10px",
        customCss: ".only-in-sandbox { color: red; }",
      },
      ownerAuth.uid,
    );

    const shellOnRes = await SELF.fetch(`https://flamingo.test/sites/${orgId}/${dbId}/`, {
      headers: { Authorization: `Bearer ${ownerKey}` },
    });
    expect(shellOnRes.status).toBe(200);
    expect(shellOnRes.headers.get("Content-Security-Policy")).toContain("font-src 'self' data:");
    const shellOnHtml = await shellOnRes.text();
    expect(shellOnHtml).not.toContain('"comments":false');
    expect(shellOnHtml).toContain('<style id="flamingo-shell-theme">:where(:root){color-scheme:light;');
    expect(shellOnHtml).toContain("--primary:#0f766e;");
    expect(shellOnHtml).toContain("--radius:10px;");
    expect(shellOnHtml).toContain("/fonts/css2?family=Plus+Jakarta+Sans:wght@400;600&display=swap");
    expect(shellOnHtml).not.toContain(".only-in-sandbox");
    expect(shellOnHtml).toContain("--flamingo-comments-sidebar-width");

    const sandboxMatch = /data-src="([^"]+)"/.exec(shellOnHtml);
    expect(sandboxMatch).toBeTruthy();
    const sandboxHtmlRes = await SELF.fetch(`https://flamingo.test${sandboxMatch![1]!}`);
    expect(sandboxHtmlRes.status).toBe(200);
    expect(await sandboxHtmlRes.text()).toContain("/__flamingo/page-bridge.js");

    const cleanShellRes = await SELF.fetch(`https://flamingo.test/sites/${orgId}/${dbId}/clean`, {
      headers: { Authorization: `Bearer ${ownerKey}` },
    });
    expect(cleanShellRes.status).toBe(200);
    const cleanShellHtml = await cleanShellRes.text();
    expect(cleanShellHtml).toContain('"comments":false');
    const cleanSandboxMatch = /data-src="([^"]+)"/.exec(cleanShellHtml);
    expect(cleanSandboxMatch).toBeTruthy();
    const cleanSandboxRes = await SELF.fetch(`https://flamingo.test${cleanSandboxMatch![1]!}`);
    expect(cleanSandboxRes.status).toBe(200);
    expect(await cleanSandboxRes.text()).not.toContain('<script src="/__flamingo/page-bridge.js');

    // 4. Mutual distrust over Cap'n Web (`site()` vs `comments()` capabilities)
    const origFetch = globalThis.fetch;
    const ownerPreviewToken = await mintSitePreviewToken(env, {
      orgId,
      databaseId: dbId,
      auth: ownerAuth,
      hideChrome: false,
    });
    const peerAuth = {
      orgId,
      principalType: "user" as const,
      uid: endUserId,
      issuer: "https://idp.test",
      member: { id: `mem_${orgId}:${endUserId}`, roles: ["member"], dbGrants: ["*"] },
      dbRoles: [],
      agent: null,
      session: null,
      claims: { name: "Bob" },
      scopes: ["*"],
    };
    const peerPreviewToken = await mintSitePreviewToken(env, {
      orgId,
      databaseId: dbId,
      auth: peerAuth,
      hideChrome: false,
    });
    const rpcWithPreview = (cookieToken: string) => {
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const headers = new Headers(req.headers);
        headers.set("Cookie", `${SITE_PREVIEW_COOKIE}=${cookieToken}`);
        return SELF.fetch(new Request(req, { headers }));
      }) as typeof fetch;
      return newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc");
    };

    try {
      // 4a. Hosted page (`site()`) CANNOT write to `flamingo:comments` (mutual distrust!)
      await expect(
        rpcWithPreview(ownerPreviewToken)
          .site({ orgId, databaseId: dbId })
          .create("flamingo:comments", { route: "/", body: "Spoofed by page", author: { $actor: "caller" } }),
      ).rejects.toThrow(/FORBIDDEN_SCOPE|flamingo:/);

      // 4b. Built-in Comments capability (`comments()`) CANNOT write to app collections
      await expect(
        rpcWithPreview(ownerPreviewToken)
          .comments({ orgId, databaseId: dbId })
          .create("tasks", { title: "Escalated write" }),
      ).rejects.toThrow(/FORBIDDEN_SCOPE|can only write inside 'flamingo:comments/);

      // 4c. Peer org member posts a diagram pin comment through `comments()`
      const peerThread = await rpcWithPreview(peerPreviewToken)
        .comments({ orgId, databaseId: dbId })
        .create("flamingo:comments", {
          route: "/",
          status: "open",
          anchor: {
            type: "point",
            selector: "#arch-svg",
            xRatio: 0.42,
            yRatio: 0.65,
            tagName: "svg",
            label: "Auth flow diagram",
          },
          body: "Should this arrow point to MemberDO? @claude-code",
          mentions: ["claude-code"],
          author: { $actor: "caller" },
          resolvedBy: null,
          resolvedAt: null,
        });
      expect((peerThread.data.author as { id: string; isOwner: boolean }).id).toBe(endUserId);
      expect((peerThread.data.author as { id: string; isOwner: boolean }).isOwner).toBe(false);

      // 4d. Owner posts a text comment through `comments()`
      const ownerThread = await rpcWithPreview(ownerPreviewToken)
        .comments({ orgId, databaseId: dbId })
        .create("flamingo:comments", {
          route: "/",
          status: "open",
          anchor: { type: "text", exact: "Architecture", prefix: "", suffix: "", selector: "h1" },
          body: "@claude-code simplify heading",
          mentions: ["claude-code"],
          author: { $actor: "caller" },
          resolvedBy: null,
          resolvedAt: null,
        });

      // 4e. Peer CANNOT edit owner's comment body (enforced by built-in `flamingo:comments` rules)
      await expect(
        rpcWithPreview(peerPreviewToken)
          .comments({ orgId, databaseId: dbId })
          .update(ownerThread.path, { body: "Tampered" }),
      ).rejects.toThrow(/RULE_DENIED/);

      // 4f. Peer CAN resolve owner's thread (`affectedKeys().hasOnly(['status', 'resolvedBy', 'resolvedAt'])`)
      const resolvedByPeer = await rpcWithPreview(peerPreviewToken)
        .comments({ orgId, databaseId: dbId })
        .update(ownerThread.path, {
          status: "resolved",
          resolvedBy: { $actor: "caller" },
          resolvedAt: { $ts: "server" },
        });
      expect(resolvedByPeer.data.status).toBe("resolved");

      // 4g. Per-user reactions: peer can write own `reactions/{endUserId}`, CANNOT write `reactions/{ownerUserId}`
      const peerReaction = await rpcWithPreview(peerPreviewToken)
        .comments({ orgId, databaseId: dbId })
        .create(`${ownerThread.path}/reactions`, { emojis: ["🦕"] }, { id: endUserId });
      expect(peerReaction.data.emojis).toEqual(["🦕"]);

      await expect(
        rpcWithPreview(peerPreviewToken)
          .comments({ orgId, databaseId: dbId })
          .create(`${ownerThread.path}/reactions`, { emojis: ["😈"] }, { id: ownerUserId }),
      ).rejects.toThrow(/RULE_DENIED/);

      // 4h. Enforced 1-level replies via built-in rules (2nd-level nested replies denied!)
      const firstReply = await rpcWithPreview(peerPreviewToken)
        .comments({ orgId, databaseId: dbId })
        .create(`${peerThread.path}/replies`, {
          body: "First-level reply",
          mentions: [],
          author: { $actor: "caller" },
        });
      await expect(
        rpcWithPreview(peerPreviewToken)
          .comments({ orgId, databaseId: dbId })
          .create(`${firstReply.path}/replies`, {
            body: "Illegal 2nd-level reply",
            author: { $actor: "caller" },
          }),
      ).rejects.toThrow(/RULE_DENIED/);

      // 5. Named MCP agent (`Claude Code`) replies & resolves via standard `records_mutate`
      globalThis.fetch = origFetch;
      const mutateRes = await SELF.fetch("https://flamingo.test/mcp", {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "records_mutate",
            arguments: {
              databaseId: dbId,
              operations: [
                {
                  op: "create",
                  collection: `flamingo:comments/${peerThread.id}/replies`,
                  data: { body: "Updated the diagram arrow!", author: { $actor: "caller" } },
                },
                {
                  op: "update",
                  path: peerThread.path,
                  data: { status: "resolved", resolvedBy: { $actor: "caller" }, resolvedAt: { $ts: "server" } },
                },
              ],
            },
          },
        }),
      });
      expect(mutateRes.status).toBe(200);
      const mutateText = await mutateRes.text();
      expect(mutateText).toContain("Claude Code");
      expect(mutateText).toContain('\\"status\\": \\"resolved\\"');

      // 6. Generic CLI caller (`flamingo-cli`) is REJECTED by built-in rules unless a real display name is passed!
      const cliAgent = await orgStub.registerAgent({
        name: "flamingo-cli",
        kind: "coding",
        scopes: ["*"],
      });
      await dbStub.setPrincipalRoles(ownerAuth, cliAgent.agentId, ["owner"]);
      const cliTokenRes = await SELF.fetch("https://flamingo.test/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "client_credentials",
          org_id: orgId,
          client_id: cliAgent.clientId,
          client_secret: cliAgent.clientSecret,
        }),
      });
      expect(cliTokenRes.status).toBe(200);
      const { access_token: cliAccessToken } = (await cliTokenRes.json()) as { access_token: string };
      const cliMcpHeaders = {
        Authorization: `Bearer ${cliAccessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      };

      const cliInitRes = await SELF.fetch("https://flamingo.test/mcp", {
        method: "POST",
        headers: cliMcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "flamingo-cli", version: "0.1.0" },
          },
        }),
      });
      expect(cliInitRes.status).toBe(200);
      await cliInitRes.text();

      const genericCommentRes = await SELF.fetch("https://flamingo.test/mcp", {
        method: "POST",
        headers: cliMcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "records_mutate",
            arguments: {
              databaseId: dbId,
              operations: [
                {
                  op: "create",
                  collection: "flamingo:comments",
                  data: { route: "/", anchor: { type: "page" }, body: "Anonymous CLI comment", author: { $actor: "caller" } },
                },
              ],
            },
          },
        }),
      });
      expect(genericCommentRes.status).toBe(200);
      expect(await genericCommentRes.text()).toContain("RULE_DENIED");

      // Passing X-Flamingo-Agent-Name (what `flamingo --agent "Codex"` sends) succeeds and stamps `Codex`!
      const namedCommentRes = await SELF.fetch("https://flamingo.test/mcp", {
        method: "POST",
        headers: { ...cliMcpHeaders, "X-Flamingo-Agent-Name": "Codex" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: {
            name: "records_mutate",
            arguments: {
              databaseId: dbId,
              operations: [
                {
                  op: "create",
                  collection: "flamingo:comments",
                  data: { route: "/", anchor: { type: "page" }, body: "Named via header", author: { $actor: "caller" } },
                },
              ],
            },
          },
        }),
      });
      expect(namedCommentRes.status).toBe(200);
      expect(await namedCommentRes.text()).toContain('\\"agentName\\": \\"Codex\\"');

      // 7. `actors()` on the Cap'n Web comments capability lists real named agents, never `flamingo-cli`
      const actors = await rpcWithPreview(ownerPreviewToken)
        .comments({ orgId, databaseId: dbId })
        .actors();
      const actorNames = actors.map((a) => a.name);
      expect(actorNames).toContain("Claude Code");
      expect(actorNames).toContain("Codex");
      expect(actorNames).not.toContain("flamingo-cli");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("enforces Wave 16 security hardening on flamingo:comments, page-access gating, legacy ext: lockdown, and chrome-less previews", async () => {
    const ctx = await bootstrapOrgAndDb("comments-hardening");
    const { orgId, databaseId: dbId, ownerUserId, endUserId } = ctx;
    const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, dbId));

    const ownerAuth = {
      orgId,
      principalType: "user" as const,
      uid: ownerUserId,
      issuer: null,
      member: { id: `mem_${orgId}:${ownerUserId}`, roles: ["member"], dbGrants: ["*"] },
      dbRoles: ["owner"],
      agent: null,
      session: null,
      claims: { name: "Alice" },
      scopes: ["*"],
    };
    const peerAuth = {
      orgId,
      principalType: "user" as const,
      uid: endUserId,
      issuer: "https://idp.test",
      member: { id: `mem_${orgId}:${endUserId}`, roles: ["member"], dbGrants: ["*"] },
      dbRoles: [],
      agent: null,
      session: null,
      claims: { name: "Bob" },
      scopes: ["*"],
    };
    const peerShellAuth = { ...peerAuth, surface: "comments" as const };
    const ownerShellAuth = { ...ownerAuth, surface: "comments" as const };
    const bindingAuth = { ...peerAuth, bindingId: "MODERATOR" };

    await dbStub.createRecord(ownerAuth, "flamingo:pages", {
      route: "/",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><html><body><h1>Public Home</h1></body></html>",
    });
    await dbStub.createRecord(ownerAuth, "flamingo:pages", {
      route: "/secret",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><html><body><h1>Secret Page</h1></body></html>",
    });

    // H1 + M2: Forged `author` and `resolvedBy` are unconditionally overwritten server-side
    const forgedThread = (await dbStub.createRecord(peerShellAuth, "flamingo:comments", {
      route: "/",
      status: "open",
      anchor: { type: "page" },
      body: "Trying to spoof CEO",
      author: { id: ownerUserId, name: "Alice (CEO)", handle: "alice-ceo", isOwner: true, agentName: "Deploy Bot" },
      resolvedBy: { id: ownerUserId, name: "Alice (CEO)" },
    })) as unknown as RecordEnvelope;
    expect(forgedThread.data.author).toMatchObject({
      id: endUserId,
      name: "Bob",
      isOwner: false,
    });
    expect((forgedThread.data.author as Record<string, unknown>).agentName).toBeUndefined();
    expect(forgedThread.data.resolvedBy).toBeNull();
    expect(forgedThread.data.resolvedAt).toBeNull();

    const forgedReply = (await dbStub.createRecord(peerShellAuth, `flamingo:comments/${forgedThread.id}/replies`, {
      body: "Spoofed reply author",
      author: { id: ownerUserId, name: "Alice (CEO)", isOwner: true, agentName: "Deploy Bot" },
    })) as unknown as RecordEnvelope;
    expect(forgedReply.data.author).toMatchObject({
      id: endUserId,
      name: "Bob",
      isOwner: false,
    });
    expect((forgedReply.data.author as Record<string, unknown>).agentName).toBeUndefined();

    const forgedResolve = (await dbStub.updateRecord(peerShellAuth, forgedThread.path, {
      status: "resolved",
      resolvedBy: { id: ownerUserId, name: "Alice (CEO)", isOwner: true },
      resolvedAt: "1999-01-01T00:00:00.000Z",
    })) as unknown as RecordEnvelope;
    expect(forgedResolve.data.status).toBe("resolved");
    expect(forgedResolve.data.resolvedBy).toMatchObject({ id: endUserId, name: "Bob", isOwner: false });
    expect(forgedResolve.data.resolvedAt).not.toBe("1999-01-01T00:00:00.000Z");

    const reopened = (await dbStub.updateRecord(peerShellAuth, forgedThread.path, {
      status: "open",
      resolvedBy: { id: ownerUserId, name: "Alice (CEO)" },
    })) as unknown as RecordEnvelope;
    expect(reopened.data.status).toBe("open");
    expect(reopened.data.resolvedBy).toBeNull();
    expect(reopened.data.resolvedAt).toBeNull();

    // L1: Path traversal routes on comment threads are rejected
    await expect(
      Promise.resolve(
        dbStub.createRecord(peerShellAuth, "flamingo:comments", {
          route: "/../../api/secret",
          status: "open",
          anchor: { type: "page" },
          body: "Traversal",
        }),
      ),
    ).rejects.toThrow(/RULE_DENIED/);

    // L6: Oversized and extra-field reaction payloads are rejected
    await expect(
      Promise.resolve(
        dbStub.createRecord(
          peerShellAuth,
          `${forgedThread.path}/reactions`,
          { emojis: ["👍"], extra: "forbidden" },
          { id: endUserId },
        ),
      ),
    ).rejects.toThrow(/RULE_DENIED/);
    await expect(
      Promise.resolve(
        dbStub.createRecord(
          peerShellAuth,
          `${forgedThread.path}/reactions`,
          { emojis: Array.from({ length: 21 }, (_, i) => `e${i}`) },
          { id: endUserId },
        ),
      ),
    ).rejects.toThrow(/RULE_DENIED/);

    // M1 + M3: Owner CANNOT edit another user's comment body, CAN resolve & delete from Console (surface: null)
    await expect(
      Promise.resolve(
        dbStub.updateRecord(ownerShellAuth, forgedThread.path, { body: "Owner rewrote Bob's comment" }),
      ),
    ).rejects.toThrow(/RULE_DENIED/);
    await expect(
      Promise.resolve(
        dbStub.updateRecord(ownerShellAuth, forgedReply.path, { body: "Owner rewrote Bob's reply" }),
      ),
    ).rejects.toThrow(/RULE_DENIED/);
    const ownerConsoleResolved = (await dbStub.updateRecord(ownerAuth, forgedThread.path, {
      status: "resolved",
    })) as unknown as RecordEnvelope;
    expect(ownerConsoleResolved.data.status).toBe("resolved");
    expect(ownerConsoleResolved.data.resolvedBy).toMatchObject({ id: ownerUserId, isOwner: true });
    await dbStub.deleteRecord(ownerAuth, forgedReply.path);
    expect(await dbStub.getRecord(ownerAuth, forgedReply.path)).toBeNull();

    // M3: Stored bindings (`bindingId`) still bypass `flamingo:comments` rules
    const bindingThread = (await dbStub.createRecord(bindingAuth, "flamingo:comments", {
      route: "/",
      status: "open",
      anchor: { type: "page" },
      body: "Created by trusted binding",
    })) as unknown as RecordEnvelope;
    expect(bindingThread.id).toBeTruthy();

    // H2: Comments are gated on the database's own `flamingo:pages` Security Rules
    await dbStub.rulesApply(ownerAuth, {
      rules: `
function isOwner() {
  return request.auth != null && request.auth.token.flamingo.is_owner == true;
}
match /flamingo:pages/{pageId} {
  allow get: if isOwner() || resource.data.route == "/";
}
      `.trim(),
    });
    const secretThread = (await dbStub.createRecord(ownerShellAuth, "flamingo:comments", {
      route: "/secret",
      status: "open",
      anchor: { type: "page" },
      body: "Owner secret discussion",
    })) as unknown as RecordEnvelope;
    // Non-owner cannot read or create comments on `/secret`
    await expect(Promise.resolve(dbStub.getRecord(peerAuth, secretThread.path))).rejects.toThrow(/RULE_DENIED/);
    await expect(
      Promise.resolve(
        dbStub.createRecord(peerShellAuth, "flamingo:comments", {
          route: "/secret",
          status: "open",
          anchor: { type: "page" },
          body: "Unauthorized secret comment",
        }),
      ),
    ).rejects.toThrow(/RULE_DENIED/);
    // Unfiltered query includes `/secret` thread -> denied ("rules are not filters"), while filtered to `/` succeeds
    await expect(
      Promise.resolve(
        dbStub.queryRecords(peerAuth, {
          collection: "flamingo:comments",
          collectionGroup: false,
          recursive: false,
          limit: 50,
          explain: false,
        }),
      ),
    ).rejects.toThrow(/RULE_DENIED/);
    const publicOnly = (await dbStub.queryRecords(peerAuth, {
      collection: "flamingo:comments",
      collectionGroup: false,
      recursive: false,
      where: { route: "/" },
      limit: 50,
      explain: false,
    })) as unknown as QueryResponse;
    expect(publicOnly.records.length).toBeGreaterThan(0);

    // Restricting ALL pages to owners blocks non-owners from reading or creating any comments
    await dbStub.rulesApply(ownerAuth, {
      rules: `
function isOwner() {
  return request.auth != null && request.auth.token.flamingo.is_owner == true;
}
match /flamingo:pages/{pageId} {
  allow get: if isOwner();
}
      `.trim(),
    });
    await expect(
      Promise.resolve(
        dbStub.queryRecords(peerAuth, {
          collection: "flamingo:comments",
          collectionGroup: false,
          recursive: false,
          where: { route: "/" },
          limit: 50,
          explain: false,
        }),
      ),
    ).rejects.toThrow(/RULE_DENIED/);
    await expect(
      Promise.resolve(
        dbStub.createRecord(peerShellAuth, "flamingo:comments", {
          route: "/",
          status: "open",
          anchor: { type: "page" },
          body: "Blocked when pages are owner-only",
        }),
      ),
    ).rejects.toThrow(/RULE_DENIED/);

    // M4: Legacy `ext:*` collections are locked down for non-owners and hosted page scripts even under default rules
    await dbStub.rulesApply(ownerAuth, {
      rules: `match /{document=**} { allow read: if request.auth != null && request.auth.token.flamingo.org_member == true; }`,
    });
    const legacyComment = (await dbStub.createRecord(ownerAuth, "ext:comments", {
      body: "Historical comment",
    })) as unknown as RecordEnvelope;
    await expect(Promise.resolve(dbStub.getRecord(peerAuth, legacyComment.path))).rejects.toThrow(/RULE_DENIED/);
    await expect(
      Promise.resolve(
        dbStub.queryRecords(peerAuth, {
          collection: "ext:comments",
          collectionGroup: false,
          recursive: false,
          limit: 10,
          explain: false,
        }),
      ),
    ).rejects.toThrow(/RULE_DENIED/);
    await expect(Promise.resolve(dbStub.createRecord(peerAuth, "ext:comments", { body: "nope" }))).rejects.toThrow(
      /RULE_DENIED/,
    );

    const origFetch = globalThis.fetch;
    const ownerPreviewToken = await mintSitePreviewToken(env, {
      orgId,
      databaseId: dbId,
      auth: ownerAuth,
      hideChrome: true,
    });
    try {
      // L4: Chrome-less preview skips eager page-bridge.js injection
      const chromelessShell = await SELF.fetch(`https://flamingo.test/sites/${orgId}/${dbId}/`, {
        headers: { Cookie: `${SITE_PREVIEW_COOKIE}=${ownerPreviewToken}` },
      });
      expect(chromelessShell.status).toBe(200);
      const chromelessHtml = await chromelessShell.text();
      const sbMatch = /data-src="([^"]+)"/.exec(chromelessHtml);
      expect(sbMatch).toBeTruthy();
      const chromelessSandbox = await SELF.fetch(`https://flamingo.test${sbMatch![1]!}`);
      expect(chromelessSandbox.status).toBe(200);
      expect(chromelessSandbox.headers.get("ETag")).not.toContain("-pb1");
      expect(await chromelessSandbox.text()).not.toContain('<script src="/__flamingo/page-bridge.js');

      // M4: Hosted page script (`site()`) cannot read or write `ext:comments` even as owner
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const headers = new Headers(req.headers);
        headers.set("Cookie", `${SITE_PREVIEW_COOKIE}=${ownerPreviewToken}`);
        return SELF.fetch(new Request(req, { headers }));
      }) as typeof fetch;
      await expect(
        Promise.resolve(
          newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
            .site({ orgId, databaseId: dbId })
            .create("ext:comments", { body: "page write" }),
        ),
      ).rejects.toThrow(/FORBIDDEN_SCOPE|ext:/);
      await expect(
        Promise.resolve(
          newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
            .site({ orgId, databaseId: dbId })
            .query({ collection: "ext:comments" }),
        ),
      ).rejects.toThrow(/FORBIDDEN_SCOPE|ext:/);
    } finally {
      globalThis.fetch = origFetch;
    }
  }, 30_000);

  it("downloads and uploads files (2-phase) through Worker-signed URLs", async () => {
    const ctx = await bootstrapOrgAndDb("signed-assets");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const openDb = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
          .database(ctx.databaseId);

      // 1. Create a 2-phase upload intent (a Worker-signed /v1/assets/put/:token)
      const payloadBytes = new TextEncoder().encode("hello worker-signed r2 asset!\n");
      const intent = await openDb().createAssetIntent({
        filename: "greeting.txt",
        mimeType: "text/plain; charset=utf-8",
        sizeBytes: payloadBytes.byteLength,
      });
      expect(intent.status).toBe("staging");
      expect(intent.uploadUrl).toMatch(/^https:\/\/flamingo\.test\/v1\/assets\/put\//);

      // 2. Upload mismatched size fails cleanly
      const badPut = await SELF.fetch(intent.uploadUrl!, {
        method: "PUT",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: "short",
      });
      expect(badPut.status).toBe(400);

      // 3. Upload exact bytes succeeds
      const putRes = await SELF.fetch(intent.uploadUrl!, {
        method: "PUT",
        headers: intent.uploadHeaders,
        body: payloadBytes,
      });
      expect(putRes.status).toBe(200);

      // 4. Attach to a record and read back: expanded $asset.url is a real Worker-signed download URL
      const created = await openDb().create("files", {
        name: "greeting.txt",
        file: { $asset: intent.assetId },
      });
      const asset = created.data.file as { $asset: string; url: string; sizeBytes: number; mimeType: string };
      expect(asset.$asset).toBe(intent.assetId);
      expect(asset.url).toMatch(/^https:\/\/flamingo\.test\/v1\/assets\/get\//);
      expect(asset.sizeBytes).toBe(payloadBytes.byteLength);

      // 5. GET and HEAD on the signed download URL return the exact bytes and sandbox-safe headers
      const getRes = await SELF.fetch(asset.url);
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("Content-Type")).toContain("text/plain");
      expect(getRes.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
      expect(await getRes.text()).toBe("hello worker-signed r2 asset!\n");

      const headRes = await SELF.fetch(asset.url, { method: "HEAD" });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("Content-Length")).toBe(String(payloadBytes.byteLength));

      // 6. Tampered token is rejected with 401
      const badGet = await SELF.fetch(`${asset.url}tampered`);
      expect(badGet.status).toBe(401);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("lints HTML pages on create, update, batch, and partial assets_edit with ignoreHtmlErrors override", async () => {
    const ctx = await bootstrapOrgAndDb("html-lint");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const openDb = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc")
          .authenticate({ orgId: ctx.orgId, token: ctx.ownerKey })
          .database(ctx.databaseId);

      // 1. Inline broken HTML page is rejected on create
      await expect(
        openDb().create("flamingo:pages", {
          route: "/broken.html",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><div><span></div>",
        }),
      ).rejects.toThrow(/html\.mismatched-closing-tag/);

      // 2. Explicit ignoreHtmlErrors: true overrides and publishes anyway
      const forced = await openDb().create(
        "flamingo:pages",
        {
          route: "/broken.html",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><div><span></div>",
        },
        { ignoreHtmlErrors: true },
      );
      expect(forced.data.route).toBe("/broken.html");

      // 3. Asset-backed valid HTML page succeeds, then partial `editAsset` breaking the HTML is rejected!
      const uploadRes = await SELF.fetch(
        `https://flamingo.test/v1/orgs/${ctx.orgId}/dbs/${ctx.databaseId}/assets/upload?filename=index.html`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ctx.ownerKey}`,
            "Content-Type": "text/html; charset=utf-8",
          },
          body: "<!doctype html><html><head><title>OK</title></head><body><main><h1>Hello</h1></main></body></html>",
        },
      );
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as { assetId: string };

      const pageRec = await openDb().create("flamingo:pages", {
        route: "/index.html",
        contentType: "text/html; charset=utf-8",
        asset: { $asset: uploaded.assetId },
      });

      // Partial edit that introduces an unclosed <script> or external CDN script is rejected!
      await expect(
        openDb().editAsset({
          path: pageRec.path,
          field: "asset",
          edits: [{ target: "<h1>Hello</h1>", replacement: '<h1>Hello</h1><script src="https://evil.cdn/x.js"></script>' }],
        }),
      ).rejects.toThrow(/html\.external-script-blocked/);

      // Partial edit with ignoreHtmlErrors: true overrides and commits cleanly!
      const overridden = await openDb().editAsset({
        path: pageRec.path,
        field: "asset",
        edits: [{ target: "<h1>Hello</h1>", replacement: '<h1>Hello</h1><script src="https://evil.cdn/x.js"></script>' }],
        ignoreHtmlErrors: true,
      });
      expect(overridden.replacements).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("organizes databases with shared 1-level folders across RPC, MCP, and Console HTTP APIs", async () => {
    const ctx = await bootstrapOrgAndDb("folders", { admin: true });
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const openOrg = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc").authenticate({
          orgId: ctx.orgId,
          token: ctx.ownerKey,
        });

      // 1. Create folders via Cap'n Web RPC; reject case-insensitive duplicate names
      const prod = await openOrg().createFolder({ name: "Production" });
      expect(prod.id).toMatch(/^fld_/);
      expect(prod.name).toBe("Production");

      const staging = await openOrg().createFolder({ name: "Staging" });
      expect(staging.id).toMatch(/^fld_/);

      await expect(openOrg().createFolder({ name: "production" })).rejects.toThrow("VERSION_CONFLICT");

      // 2. Create a database directly inside a folder & reject nonexistent folderId
      const dbInProd = await openOrg().createDatabase({
        name: "billing-prod",
        folderId: prod.id,
      });
      expect(dbInProd.folderId).toBe(prod.id);

      await expect(
        openOrg().createDatabase({ name: "orphan", folderId: "fld_does_not_exist" }),
      ).rejects.toThrow("NOT_FOUND");

      // 3. Move an existing unfiled database into a folder, then between folders, then back to unfiled
      const movedToStaging = await openOrg().moveDatabase({
        databaseId: ctx.databaseId,
        folderId: staging.id,
      });
      expect(movedToStaging.folderId).toBe(staging.id);

      const movedToProd = await openOrg().moveDatabase({
        databaseId: ctx.databaseId,
        folderId: prod.id,
      });
      expect(movedToProd.folderId).toBe(prod.id);

      const unfiled = await openOrg().moveDatabase({
        databaseId: ctx.databaseId,
        folderId: null,
      });
      expect(unfiled.folderId).toBeNull();

      // 4. Rename folder & verify org overview lists folders sorted alphabetically with database folderIds
      const renamed = await openOrg().renameFolder({ folderId: prod.id, name: "Core Prod" });
      expect(renamed.name).toBe("Core Prod");

      const overview = await openOrg().overview();
      expect(overview.folders.map((f) => f.name)).toEqual(["Core Prod", "Staging"]);
      expect(overview.databases.find((d) => d.id === dbInProd.id)?.folderId).toBe(prod.id);
      expect(overview.databases.find((d) => d.id === ctx.databaseId)?.folderId).toBeNull();

      // 5. Deleting a folder unfiles its databases without deleting the databases themselves
      const deletedFolder = await openOrg().deleteFolder({ folderId: prod.id });
      expect(deletedFolder).toEqual({ deleted: true, folderId: prod.id });

      const overviewAfterDelete = await openOrg().overview();
      expect(overviewAfterDelete.folders.map((f) => f.id)).toEqual([staging.id]);
      const surviving = overviewAfterDelete.databases.find((d) => d.id === dbInProd.id);
      expect(surviving).toBeDefined();
      expect(surviving?.folderId).toBeNull();

      // 6. MCP tools (folders_create, folders_rename, database_move, folders_delete) work end-to-end
      const orgStub = env.ORG_DO.getByName(doNames.org(ctx.orgId));
      const mcpAgent = await orgStub.registerAgent({
        name: "organizer-bot",
        roles: ["admin"],
        kind: "coding",
        scopes: ["org:read", "db:manage"],
      });
      const tokRes = await SELF.fetch("https://flamingo.test/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "client_credentials",
          org_id: ctx.orgId,
          client_id: mcpAgent.clientId,
          client_secret: mcpAgent.clientSecret,
        }),
      });
      const { access_token } = (await tokRes.json()) as { access_token: string };
      const mcpHeaders = {
        Authorization: `Bearer ${access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      };
      const callMcp = async (id: number, name: string, args: Record<string, unknown>) => {
        const res = await SELF.fetch("https://flamingo.test/mcp", {
          method: "POST",
          headers: mcpHeaders,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        expect(res.status).toBe(200);
        const body = await res.text();
        const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
        const payload = JSON.parse(dataLine ? dataLine.slice(6) : body) as {
          result: { isError?: boolean; content: Array<{ text: string }> };
        };
        expect(payload.result.isError).toBeFalsy();
        return JSON.parse(payload.result.content[0]!.text);
      };

      const mcpFolder = (await callMcp(1, "database_manage", { action: "folder_create", name: "Experiments" })) as {
        id: string;
        name: string;
      };
      expect(mcpFolder.id).toMatch(/^fld_/);
      expect(mcpFolder.name).toBe("Experiments");

      const mcpMoved = (await callMcp(2, "database_manage", {
        action: "update",
        databaseId: dbInProd.id,
        folderId: mcpFolder.id,
      })) as { folderId: string | null };
      expect(mcpMoved.folderId).toBe(mcpFolder.id);

      const mcpRenamed = (await callMcp(3, "database_manage", {
        action: "folder_rename",
        folderId: mcpFolder.id,
        name: "Labs",
      })) as { name: string };
      expect(mcpRenamed.name).toBe("Labs");

      const mcpUnfiled = (await callMcp(4, "database_manage", {
        action: "update",
        databaseId: dbInProd.id,
        folderId: null,
      })) as { folderId: string | null };
      expect(mcpUnfiled.folderId).toBeNull();

      const mcpDeleted = (await callMcp(5, "database_manage", {
        action: "folder_delete",
        folderId: mcpFolder.id,
      })) as { deleted: boolean; folderId: string };
      expect(mcpDeleted).toEqual({ deleted: true, folderId: mcpFolder.id });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("supports Console HTTP folder endpoints for organization admins", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();

    try {
      const idToken = fakeBouncer.signIdToken({
        sub: "usr_folder_tester",
        name: "Folder Tester",
        preferred_username: "foldertester",
        org_id: "org_folders_console",
        org_name: "Folders Org",
        roles: ["admin"],
        permissions: ["db:manage"],
      });
      const sessionCookie = await fakeBouncer.signIn({ id_token: idToken });

      const headers = {
        Cookie: sessionCookie,
        Origin: APP_ORIGIN,
        "Content-Type": "application/json",
      };

      const createFolderRes = await SELF.fetch(`${APP_ORIGIN}/api/console/folders`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Client Apps" }),
      });
      expect(createFolderRes.status).toBe(201);
      const folder = (await createFolderRes.json()) as { id: string; name: string };
      expect(folder.id).toMatch(/^fld_/);

      const createDbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "portal", folderId: folder.id }),
      });
      expect(createDbRes.status).toBe(201);
      const db = (await createDbRes.json()) as { id: string; folderId: string | null };
      expect(db.folderId).toBe(folder.id);

      const renameRes = await SELF.fetch(`${APP_ORIGIN}/api/console/folders/${folder.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ name: "External Apps" }),
      });
      expect(renameRes.status).toBe(200);
      expect(((await renameRes.json()) as { name: string }).name).toBe("External Apps");

      const renameDbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases/${db.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ name: "client-portal" }),
      });
      expect(renameDbRes.status).toBe(200);
      expect(((await renameDbRes.json()) as { name: string }).name).toBe("client-portal");

      const moveRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases/${db.id}/folder`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ folderId: null }),
      });
      expect(moveRes.status).toBe(200);
      expect(((await moveRes.json()) as { folderId: string | null }).folderId).toBeNull();

      const deleteRes = await SELF.fetch(`${APP_ORIGIN}/api/console/folders/${folder.id}`, {
        method: "DELETE",
        headers: { Cookie: sessionCookie, Origin: APP_ORIGIN },
      });
      expect(deleteRes.status).toBe(200);
      expect(await deleteRes.json()).toEqual({ deleted: true, folderId: folder.id });

      // Console GET /api/console/audit-log returns org-level lifecycle events with console actor
      const orgAuditRes = await SELF.fetch(`${APP_ORIGIN}/api/console/audit-log?limit=20`, {
        headers: { Cookie: sessionCookie },
      });
      expect(orgAuditRes.status).toBe(200);
      const orgAudit = (await orgAuditRes.json()) as {
        entries: Array<{ action: string; actor: { source?: string; name?: string } }>;
      };
      const orgActions = orgAudit.entries.map((e) => e.action);
      expect(orgActions).toContain("folder.create");
      expect(orgActions).toContain("database.create");
      expect(orgActions).toContain("folder.rename");
      expect(orgActions).toContain("database.rename");
      expect(orgActions).toContain("database.move");
      expect(orgActions).toContain("folder.delete");
      expect(orgAudit.entries[0]?.actor.source).toBe("console");

      // Console GET /api/console/databases/:id/audit-log returns mirrored DB lifecycle events
      const dbAuditRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases/${db.id}/audit-log`, {
        headers: { Cookie: sessionCookie },
      });
      expect(dbAuditRes.status).toBe(200);
      const dbAudit = (await dbAuditRes.json()) as {
        entries: Array<{ action: string; databaseId?: string }>;
      };
      expect(dbAudit.entries.map((e) => e.action)).toEqual([
        "database.move",
        "database.rename",
        "database.create",
      ]);
      expect(dbAudit.entries[0]?.databaseId).toBe(db.id);
    } finally {
      restore();
    }
  });

  it("supports database_rename, database_summary, batch database_move, and dual-tier control-plane audit logs", async () => {
    const ctx = await bootstrapOrgAndDb("audit-org-tools", { admin: true });
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      SELF.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

    try {
      const openOrg = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>("https://flamingo.test/rpc").authenticate({
          orgId: ctx.orgId,
          token: ctx.ownerKey,
        });
      const openDb = (dbId = ctx.databaseId) => openOrg().database(dbId);

      // 1. Create folder + second DB, then batch-move both DBs in one call
      const folder = await openOrg().createFolder({ name: "Apps" });
      const secondDb = await openOrg().createDatabase({ name: "analytics-raw" });

      const batchMoved = await openOrg().moveDatabases({
        databaseIds: [ctx.databaseId, secondDb.id],
        folderId: folder.id,
      });
      expect(batchMoved.folderId).toBe(folder.id);
      expect(batchMoved.moved.map((d) => d.folderId)).toEqual([folder.id, folder.id]);

      // 2. Rename database and verify both OrgDO and DatabaseDO reflect the new name
      const renamed = await openOrg().renameDatabase({
        databaseId: ctx.databaseId,
        name: "customer-portal",
      });
      expect(renamed.name).toBe("customer-portal");

      // 3. Populate data-plane records, hosted page, and checkpoint
      await openDb().create("tasks", { title: "ordinary data plane record" });
      await openDb().create("flamingo:pages", {
        route: "/",
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><html><body><h1>Portal</h1></body></html>",
      });
      await openDb().admin().checkpoint("pre-launch");

      // 4. database_summary inspects collections, pages, and folder in one call
      const summary = await openOrg().databaseSummary({ databaseId: ctx.databaseId });
      expect(summary.database.name).toBe("customer-portal");
      expect(summary.database.folderId).toBe(folder.id);
      expect(summary.database.folderName).toBe("Apps");
      expect(summary.totalRecords).toBe(2);
      expect(summary.collections.map((c) => c.path)).toContain("tasks");
      expect(summary.pages).toEqual([{ route: "/", contentType: "text/html; charset=utf-8" }]);

      // 5. Sharded per-DB audit log captures control-plane events & mirrored lifecycle events,
      //    and explicitly excludes ordinary data-plane writes (`tasks/...`)
      const dbAudit = await openDb().admin().auditLog({ limit: 50 });
      const dbActions = dbAudit.entries.map((e) => e.action);
      expect(dbActions).toContain("database.create");
      expect(dbActions).toContain("database.move");
      expect(dbActions).toContain("database.rename");
      expect(dbActions).toContain("pages.publish");
      expect(dbActions).toContain("checkpoint.create");
      expect(dbAudit.entries.some((e) => e.resourceId.startsWith("tasks/"))).toBe(false);

      // 6. Top-level org audit log supports action filtering and cursor pagination
      const moveOnly = await openOrg().auditLog({ action: "database.move" });
      expect(moveOnly.entries).toHaveLength(2);
      expect(moveOnly.entries.every((e) => e.action === "database.move")).toBe(true);

      const page1 = await openOrg().auditLog({ limit: 2 });
      expect(page1.entries).toHaveLength(2);
      expect(page1.nextCursor).toBeTruthy();
      const page2 = await openOrg().auditLog({ limit: 2, cursor: page1.nextCursor });
      expect(page2.entries).toHaveLength(2);
      expect(page2.entries[0]!.id).not.toBe(page1.entries[1]!.id);

      // 7. MCP tools: database_summary, database_rename, batch database_move, org_audit_log, database_audit_log
      const orgStub = env.ORG_DO.getByName(doNames.org(ctx.orgId));
      const mcpAgent = await orgStub.registerAgent({
        name: "audit-organizer",
        roles: ["admin"],
        kind: "coding",
        scopes: ["org:read", "db:manage"],
      });
      const tokRes = await SELF.fetch("https://flamingo.test/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "client_credentials",
          org_id: ctx.orgId,
          client_id: mcpAgent.clientId,
          client_secret: mcpAgent.clientSecret,
        }),
      });
      const { access_token } = (await tokRes.json()) as { access_token: string };
      const callMcp = async (id: number, name: string, args: Record<string, unknown>) => {
        const res = await SELF.fetch("https://flamingo.test/mcp", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${access_token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        expect(res.status).toBe(200);
        const body = await res.text();
        const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
        const payload = JSON.parse(dataLine ? dataLine.slice(6) : body) as {
          result: { isError?: boolean; content: Array<{ text: string }> };
        };
        expect(payload.result.isError).toBeFalsy();
        return JSON.parse(payload.result.content[0]!.text);
      };

      const mcpSummary = (await callMcp(1, "database_inspect", { databaseId: ctx.databaseId })) as {
        database: { name: string };
        pages: Array<{ route: string }>;
      };
      expect(mcpSummary.database.name).toBe("customer-portal");
      expect(mcpSummary.pages).toHaveLength(1);

      const mcpBatch = (await callMcp(2, "database_manage", {
        action: "update",
        databaseIds: [ctx.databaseId, secondDb.id],
        folderId: null,
      })) as { moved: Array<{ folderId: string | null }>; folderId: string | null };
      expect(mcpBatch.folderId).toBeNull();
      expect(mcpBatch.moved).toHaveLength(2);

      const mcpOrgAudit = (await callMcp(3, "org_inspect", {
        section: "audit_log",
        action: "database.move",
        limit: 10,
      })) as { entries: Array<{ actor: { source?: string } }> };
      expect(mcpOrgAudit.entries.length).toBeGreaterThanOrEqual(4);
      expect(mcpOrgAudit.entries[0]?.actor.source).toBe("mcp");

      const mcpDbAudit = (await callMcp(4, "database_inspect", {
        section: "audit_log",
        databaseId: ctx.databaseId,
        limit: 20,
      })) as { entries: Array<{ action: string }> };
      expect(mcpDbAudit.entries[0]?.action).toBe("database.move");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("enforces bounds on Bouncer temporary workspaces, promotes them in-place on claim, and safely verifies claim status before expiry cleanup", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const futureSec = Math.floor(Date.now() / 1000) + 3600;
      const bouncerOrgId = `org_temp_${crypto.randomUUID().slice(0, 8)}`;
      const tempToken = fakeBouncer.issueOpaqueAccessToken({
        sub: `usr_tmp_${crypto.randomUUID().slice(0, 8)}`,
        client_id: APP_ORIGIN,
        org_id: bouncerOrgId,
        org_name: "Scratch App",
        role: "admin",
        roles: ["admin"],
        temporary: true,
        temporary_expires_at: futureSec,
      });

      const callMcp = async (id: number, token: string, name: string, args: Record<string, unknown>) => {
        const res = await SELF.fetch(`${APP_ORIGIN}/mcp`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        expect(res.status).toBe(200);
        const body = await res.text();
        const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
        const payload = JSON.parse(dataLine ? dataLine.slice(6) : body) as {
          result: { isError?: boolean; content: Array<{ text: string }> };
        };
        return {
          isError: Boolean(payload.result.isError),
          data: JSON.parse(payload.result.content[0]!.text) as Record<string, unknown>,
        };
      };

      // 1. `/auth/me` and `org_inspect` report temporary status and tight quotas (10k ops, 50 MiB).
      const meRes = await SELF.fetch(`${APP_ORIGIN}/auth/me`, {
        headers: { Authorization: `Bearer ${tempToken}` },
      });
      expect(meRes.status).toBe(200);
      const me = (await meRes.json()) as {
        user: { temporary?: boolean; temporaryExpiresAt?: string };
        org: { orgId: string; name: string; plan: string; temporary?: boolean; quota: { opsLimit: number; storageBytesLimit: number } };
      };
      expect(me.user.temporary).toBe(true);
      expect(me.user.temporaryExpiresAt).toBe(new Date(futureSec * 1000).toISOString());
      expect(me.org.plan).toBe("temporary");
      expect(me.org.temporary).toBe(true);
      expect(me.org.quota.opsLimit).toBe(10_000);
      expect(me.org.quota.storageBytesLimit).toBe(50 * 1024 * 1024);

      const tempOrgId = me.org.orgId;

      // 2. Temporary workspaces can create up to 5 databases; the 6th is rejected with QUOTA_EXCEEDED.
      for (let i = 1; i <= 5; i++) {
        const created = await callMcp(10 + i, tempToken, "database_manage", {
          action: "create",
          name: `temp-db-${i}`,
        });
        expect(created.isError).toBe(false);
      }
      const sixth = await callMcp(16, tempToken, "database_manage", {
        action: "create",
        name: "temp-db-6",
      });
      expect(sixth.isError).toBe(true);
      expect(parseErrorEnvelope(sixth.data)?.code).toBe("QUOTA_EXCEEDED");

      // 4. Simulate human claiming the temporary org on Bouncer (existing Bouncer user becomes admin of the same org_id and renames it).
      const claimedHumanToken = fakeBouncer.issueOpaqueAccessToken({
        sub: `usr_human_${crypto.randomUUID().slice(0, 8)}`,
        client_id: APP_ORIGIN,
        org_id: bouncerOrgId,
        org_name: "Claimed Prod Workspace",
        role: "admin",
        roles: ["admin"],
      });
      const overviewAfterClaim = await callMcp(20, claimedHumanToken, "org_inspect", { section: "overview" });
      expect(overviewAfterClaim.isError).toBe(false);
      expect(overviewAfterClaim.data).toMatchObject({
        orgId: tempOrgId,
        name: "Claimed Prod Workspace",
        plan: "pro",
      });
      expect(overviewAfterClaim.data.temporary).toBeUndefined();
      expect((overviewAfterClaim.data.databases as unknown[]).length).toBe(5);
      expect((overviewAfterClaim.data.quota as { opsLimit: number }).opsLimit).toBe(250_000);

      // 6th database now succeeds after promotion!
      const sixthAfterClaim = await callMcp(21, claimedHumanToken, "database_manage", {
        action: "create",
        name: "temp-db-6",
      });
      expect(sixthAfterClaim.isError).toBe(false);

      // 5. Expiry alarm: claimed-on-Bouncer org is promoted (NOT purged); 404 org IS purged; 500 error retries without purging.
      const pastMs = Date.now() - 60_000;

      // 5a. Claimed on Bouncer before alarm fires -> promoted, DB preserved!
      const orgClaimedId = createId("org");
      const bouncerClaimedId = `org_b_claimed_${crypto.randomUUID().slice(0, 6)}`;
      fakeBouncer.onApi("GET", `/api/v1/orgs/${bouncerClaimedId}`, () =>
        Response.json({ id: bouncerClaimedId, name: "Saved On Bouncer", slug: "saved" }),
      );
      const claimedStub = env.ORG_DO.getByName(doNames.org(orgClaimedId));
      await claimedStub.initOrg({
        orgId: orgClaimedId,
        name: "Ephemeral",
        temporary: true,
        temporaryExpiresAt: pastMs,
        bouncerOrgId: bouncerClaimedId,
        appOrigin: APP_ORIGIN,
      });
      await claimedStub.createDatabase({ name: "kept-db", ownerId: "usr_1" });
      await runInDurableObject(claimedStub, (instance) => instance.alarm());
      const savedOverview = (await claimedStub.getInternalOverview()) as unknown as {
        plan: string;
        temporary?: boolean;
        name: string;
        databases: unknown[];
      };
      expect(savedOverview.plan).toBe("pro");
      expect(savedOverview.temporary).toBeUndefined();
      expect(savedOverview.name).toBe("Saved On Bouncer");
      expect(savedOverview.databases).toHaveLength(1);

      // 5b. Unclaimed & expired (Bouncer returns 404) -> purged!
      const orgExpiredId = createId("org");
      const bouncerExpiredId = `org_b_expired_${crypto.randomUUID().slice(0, 6)}`;
      const expiredStub = env.ORG_DO.getByName(doNames.org(orgExpiredId));
      await expiredStub.initOrg({
        orgId: orgExpiredId,
        name: "Ephemeral Expired",
        temporary: true,
        temporaryExpiresAt: pastMs,
        bouncerOrgId: bouncerExpiredId,
        appOrigin: APP_ORIGIN,
      });
      await expiredStub.createDatabase({ name: "doomed-db", ownerId: "usr_1" });
      await runInDurableObject(expiredStub, (instance) => instance.alarm());
      const expiredCounts = await runInDurableObject(expiredStub, (_instance, state) => ({
        orgRows: state.storage.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM _org_meta").toArray()[0]?.cnt ?? 0,
        dbRows: state.storage.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM _databases").toArray()[0]?.cnt ?? 0,
      }));
      expect(expiredCounts).toEqual({ orgRows: 0, dbRows: 0 });

      // 5c. Transient Bouncer 500 error -> NOT purged!
      const orgErrId = createId("org");
      const bouncerErrId = `org_b_err_${crypto.randomUUID().slice(0, 6)}`;
      fakeBouncer.onApi("GET", `/api/v1/orgs/${bouncerErrId}`, () =>
        Response.json({ error: { code: "internal", message: "boom" } }, { status: 500 }),
      );
      const errStub = env.ORG_DO.getByName(doNames.org(orgErrId));
      await errStub.initOrg({
        orgId: orgErrId,
        name: "Ephemeral Transient",
        temporary: true,
        temporaryExpiresAt: pastMs,
        bouncerOrgId: bouncerErrId,
        appOrigin: APP_ORIGIN,
      });
      await errStub.createDatabase({ name: "safe-db", ownerId: "usr_1" });
      await runInDurableObject(errStub, (instance) => instance.alarm());
      const errOverview = (await errStub.getInternalOverview()) as unknown as {
        temporary?: boolean;
        databases: unknown[];
      };
      expect(errOverview.temporary).toBe(true);
      expect(errOverview.databases).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("exposes all Flamingo commands over pure HTTP JSON at /v1/commands for curl agents", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const futureSec = Math.floor(Date.now() / 1000) + 3600;
      const bouncerOrgId = `org_cmd_${crypto.randomUUID().slice(0, 8)}`;
      const token = fakeBouncer.issueOpaqueAccessToken({
        sub: `usr_tmp_${crypto.randomUUID().slice(0, 8)}`,
        client_id: APP_ORIGIN,
        org_id: bouncerOrgId,
        org_name: "Curl Agent Workspace",
        role: "admin",
        roles: ["admin"],
        temporary: true,
        temporary_expires_at: futureSec,
      });

      // 1. Unauthenticated discovery of /v1/commands & /v1/commands/:name
      const listRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands`);
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        authenticated: boolean;
        commands: Array<{ name: string; endpoint: string; inputSchema?: unknown }>;
      };
      expect(listBody.authenticated).toBe(false);
      expect(listBody.commands.some((c) => c.name === "database_manage")).toBe(true);
      expect(listBody.commands[0]?.inputSchema).toBeUndefined();

      const detailRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/database_manage`);
      expect(detailRes.status).toBe(200);
      const detailBody = (await detailRes.json()) as {
        name: string;
        endpoint: string;
        inputSchema: { type: string; properties?: Record<string, unknown> };
      };
      expect(detailBody.name).toBe("database_manage");
      expect(detailBody.endpoint).toBe("/v1/commands/database_manage");
      expect(detailBody.inputSchema.type).toBe("object");

      const missingRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/no_such_command`);
      expect(missingRes.status).toBe(404);
      expect(parseErrorEnvelope(await missingRes.json())?.code).toBe("NOT_FOUND");

      // 2. Unauthenticated POST returns 401 + WWW-Authenticate + hint to /auth/temporary
      const unauthPost = await SELF.fetch(`${APP_ORIGIN}/v1/commands/org_inspect`, {
        method: "POST",
      });
      expect(unauthPost.status).toBe(401);
      expect(unauthPost.headers.get("WWW-Authenticate")).toBe("Bearer");
      const unauthErr = parseErrorEnvelope(await unauthPost.json());
      expect(unauthErr?.code).toBe("UNAUTHENTICATED");
      expect(unauthErr?.hint).toContain("/auth/temporary");

      // 3. Authenticated GET /v1/commands reports temporary workspace metadata
      const authListRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(authListRes.status).toBe(200);
      const authList = (await authListRes.json()) as {
        authenticated: boolean;
        orgId: string;
        temporary?: boolean;
        commands: Array<{ name: string }>;
      };
      expect(authList.authenticated).toBe(true);
      expect(authList.temporary).toBe(true);
      expect(authList.commands.some((c) => c.name === "database_manage")).toBe(true);

      // 4. POST /v1/commands/org_inspect works with an empty body (zero -d needed in curl)
      const inspectRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/org_inspect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(inspectRes.status).toBe(200);
      const overview = (await inspectRes.json()) as { orgId: string; name: string; temporary?: boolean };
      expect(overview.orgId).toBe(authList.orgId);
      expect(overview.name).toBe("Curl Agent Workspace");
      expect(overview.temporary).toBe(true);

      // 5. Create a real database, write records, query records, upload + edit an asset, and inspect audit/usage
      const createDbRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/database_manage`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Flamingo-Agent-Name": "curl-builder",
        },
        body: JSON.stringify({ action: "create", name: "tasks-db" }),
      });
      expect(createDbRes.status).toBe(200);
      const createdDb = (await createDbRes.json()) as { id: string; name: string };
      expect(createdDb.id.startsWith("db_")).toBe(true);
      expect(createdDb.name).toBe("tasks-db");

      const mutateRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/records_mutate`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Flamingo-Agent-Name": "curl-builder",
        },
        body: JSON.stringify({
          databaseId: createdDb.id,
          operations: [{ op: "create", collection: "tasks", data: { title: "Ship curl API", status: "open" } }],
        }),
      });
      expect(mutateRes.status).toBe(200);

      const queryRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/records_query`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ databaseId: createdDb.id, collection: "tasks" }),
      });
      expect(queryRes.status).toBe(200);
      const queried = (await queryRes.json()) as { records: Array<{ data: { title: string } }> };
      expect(queried.records).toHaveLength(1);
      expect(queried.records[0]?.data.title).toBe("Ship curl API");

      const assetRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/assets_write`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          databaseId: createdDb.id,
          action: "upload",
          filename: "index.html",
          mimeType: "text/html",
          contentText: "<!doctype html><html><body><h1>Hello from curl</h1></body></html>",
        }),
      });
      expect(assetRes.status).toBe(200);
      const asset = (await assetRes.json()) as { assetId: string };
      expect(asset.assetId.startsWith("ast_")).toBe(true);

      const pageBindRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/records_mutate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          databaseId: createdDb.id,
          operations: [
            {
              op: "create",
              collection: "flamingo:pages",
              id: "home",
              data: { route: "/", contentType: "text/html", asset: { $asset: asset.assetId } },
            },
          ],
        }),
      });
      expect(pageBindRes.status).toBe(200);

      const readAssetRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/assets_read`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ databaseId: createdDb.id, path: "flamingo:pages/home" }),
      });
      expect(readAssetRes.status).toBe(200);
      expect((await readAssetRes.json()) as { content?: string }).toMatchObject({
        content: expect.stringContaining("Hello from curl"),
      });

      // 6. Audit log records source='api' and agentName='curl-builder'; usage meters api.call
      const auditRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/org_inspect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ section: "audit_log", action: "database.create" }),
      });
      expect(auditRes.status).toBe(200);
      const audit = (await auditRes.json()) as {
        entries: Array<{ actor: { source?: string; agentName?: string } }>;
      };
      expect(audit.entries[0]?.actor.source).toBe("api");
      expect(audit.entries[0]?.actor.agentName).toBe("curl-builder");

      const usageRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/org_inspect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ section: "usage" }),
      });
      expect(usageRes.status).toBe(200);
      const usage = (await usageRes.json()) as { totals: Record<string, number> };
      expect(usage.totals["api.call"]).toBeGreaterThanOrEqual(6);

      // 7. Invalid JSON / invalid schema returns canonical INVALID_QUERY envelope
      const badJsonRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/org_inspect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: "{not-json",
      });
      expect(badJsonRes.status).toBe(400);
      expect(parseErrorEnvelope(await badJsonRes.json())?.code).toBe("INVALID_QUERY");

      const badSchemaRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/database_manage`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create" }),
      });
      expect(badSchemaRes.status).toBe(400);
      expect(parseErrorEnvelope(await badSchemaRes.json())?.code).toBe("INVALID_QUERY");
    } finally {
      restore();
    }
  });

  it("provisions temporary workspaces via POST /auth/temporary with 12-char Crockford Base32 tokens for pure-curl agents", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const getNotAllowed = await SELF.fetch(`${APP_ORIGIN}/auth/temporary`);
      expect(getNotAllowed.status).toBe(405);

      const provRes = await SELF.fetch(`${APP_ORIGIN}/auth/temporary`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.42",
        },
        body: JSON.stringify({ workspace_name: "Pure Curl Demo", agent_name: "curl-agent" }),
      });
      expect(provRes.status).toBe(201);
      const prov = (await provRes.json()) as {
        access_token: string;
        token_type: string;
        expires_in: number;
        expires_at: string;
        claim_url: string;
        org_id: string;
        temporary: boolean;
        next: string;
      };
      expect(prov.access_token).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/);
      expect(prov.token_type).toBe("Bearer");
      expect(prov.expires_in).toBe(3600);
      expect(prov.temporary).toBe(true);
      expect(prov.org_id.startsWith("tnt_")).toBe(true);
      expect(new URL(prov.claim_url).searchParams.get("token")).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/);
      expect(prov.next).toContain("/v1/commands/");

      // Verify Bouncer received app-authenticated call with forwarded client IP & short token format
      expect(fakeBouncer.temporaryRequests).toHaveLength(1);
      expect(fakeBouncer.temporaryRequests[0]?.bearer.startsWith("bapp_")).toBe(true);
      expect(fakeBouncer.temporaryRequests[0]?.clientIp).toBe("203.0.113.42");
      expect(fakeBouncer.temporaryRequests[0]?.body).toMatchObject({
        client_id: APP_ORIGIN,
        resource: `${APP_ORIGIN}/mcp`,
        workspace_name: "Pure Curl Demo",
        agent_name: "curl-agent",
        token_format: "short",
      });

      // Lowercase + hyphenated Crockford Base32 input works seamlessly on /auth/me and /v1/commands/*
      const formattedToken = `${prov.access_token.slice(0, 4)}-${prov.access_token.slice(4, 8)}-${prov.access_token.slice(8)}`.toLowerCase();
      const meRes = await SELF.fetch(`${APP_ORIGIN}/auth/me`, {
        headers: { Authorization: `bearer ${formattedToken}` },
      });
      expect(meRes.status).toBe(200);
      const me = (await meRes.json()) as {
        authenticated: boolean;
        user: { temporary?: boolean };
        org: { orgId: string; name: string; temporary?: boolean };
      };
      expect(me.authenticated).toBe(true);
      expect(me.user.temporary).toBe(true);
      expect(me.org.orgId).toBe(prov.org_id);
      expect(me.org.name).toBe("Pure Curl Demo");

      // Create a database, write a record, and read it back using only the 12-char short token
      const createDbRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/database_manage`, {
        method: "POST",
        headers: { Authorization: `Bearer ${formattedToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create", name: "short-token-db" }),
      });
      expect(createDbRes.status).toBe(200);
      const db = (await createDbRes.json()) as { id: string; name: string };
      expect(db.id.startsWith("db_")).toBe(true);

      const writeRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/records_mutate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${prov.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          databaseId: db.id,
          operations: [{ op: "create", collection: "notes", data: { body: "12-char token works!" } }],
        }),
      });
      expect(writeRes.status).toBe(200);

      const queryRes = await SELF.fetch(`${APP_ORIGIN}/v1/commands/records_query`, {
        method: "POST",
        headers: { Authorization: `Bearer ${prov.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ databaseId: db.id, collection: "notes" }),
      });
      expect(queryRes.status).toBe(200);
      const queried = (await queryRes.json()) as { records: Array<{ data: { body: string } }> };
      expect(queried.records[0]?.data.body).toBe("12-char token works!");
    } finally {
      restore();
    }
  });
});
