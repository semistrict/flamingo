import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createId, doNames, type ApiAccessContext, type AuthContext } from "@flamingo/protocol";
import { env } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import { applyTestRulesDo, deployTestConfigDo } from "./git-site-helper.ts";

async function signInUser(sub: string, bouncerOrgId: string, roles: string[] = ["member"]) {
  const id_token = fakeBouncer.signIdToken({
    sub,
    name: sub,
    org_id: bouncerOrgId,
    org_name: "API Access Org",
    roles,
    permissions: ["db:manage"],
  });
  const cookie = await fakeBouncer.signIn({ id_token });
  const headers = { Cookie: cookie, Origin: APP_ORIGIN, "X-Flamingo-Site": "1" };
  const me = await (
    await SELF.fetch(APP_ORIGIN + "/auth/me", { headers })
  ).json<{ user: { id: string }; org: { orgId: string } }>();
  const uid = me.user.id;
  const orgId = me.org.orgId;
  const auth: AuthContext = {
    uid,
    orgId,
    member: { id: `mem_${orgId}:${uid}`, roles, dbGrants: ["*"] },
    dbRoles: [],
    principalType: "user",
    claims: { name: sub },
    session: null,
    agent: null,
    scopes: ["*"],
    issuer: null,
    personalSession: true,
  };
  const base = `${APP_ORIGIN}/v1/orgs/${orgId}`;
  const manage = (fields: Record<string, string>) =>
    SELF.fetch(`${base}/connections`, {
      headers,
      method: "POST",
      body: new URLSearchParams({ uid, ...fields }),
      redirect: "manual",
    });
  const createDb = async (name: string) => {
    const res = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    expect(res.status).toBe(201);
    const meta = (await res.json()) as { id: string; name: string };
    const db = env.DATABASE_DO.getByName(doNames.database(orgId, meta.id));
    await applyTestRulesDo(db, auth, {
      rules: `match /{c=**} { allow read, write, invoke: if request.auth != null; }`,
      indexes: [],
    });
    return {
      id: meta.id,
      db,
      apiBase: `${base}/dbs/${meta.id}/apis`,
    };
  };
  return { uid, orgId, auth, headers, base, manage, createDb };
}

async function completeOAuthConnect(
  connectUrl: string,
  headers: Record<string, string>,
  code: string,
) {
  const formRes = await SELF.fetch(connectUrl, { headers });
  expect(formRes.status).toBe(200);
  const formHtml = await formRes.text();
  expect(formHtml).toContain('value="authorize"');
  expect(formHtml).not.toContain('value="approve"');
  const ticket = /name="ticket" value="([^"]+)"/.exec(formHtml)?.[1];
  expect(ticket).toBeTruthy();

  const startRes = await SELF.fetch(connectUrl, {
    method: "POST",
    headers,
    body: new URLSearchParams({ ticket: ticket!, decision: "authorize" }),
  });
  expect(startRes.status).toBe(200);
  const startHtml = await startRes.text();
  const authorizeUrl = new URL(JSON.parse(/location\.replace\((".*?")\);/.exec(startHtml)![1]!));
  const stateCookie = startRes.headers.get("Set-Cookie")!.split(";")[0]!;
  const cbRes = await SELF.fetch(
    `${APP_ORIGIN}/oauth/apis/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(authorizeUrl.searchParams.get("state")!)}`,
    { headers: { Cookie: `${headers.Cookie}; ${stateCookie}` } },
  );
  expect(cbRes.status, await cbRes.text()).toBe(200);
  return { authorizeUrl };
}

describe("API access routes & per-database OAuth token isolation", () => {
  it("handles GET /access, POST /approve, POST /request-admin (with inbox + throttle), and returns 404 on removed /resources routes", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const bouncerOrg = "org_api_access_routes";
      fakeBouncer.onApi("GET", `/api/v1/orgs/${bouncerOrg}/members`, () =>
        Response.json({
          object: "list",
          data: [
            { id: "mem_admin", user_sub: "access-admin", status: "active", role: { slug: "admin" }, roles: [{ slug: "admin" }], created_at: 1 },
            { id: "mem_member", user_sub: "access-member", status: "active", role: { slug: "member" }, roles: [{ slug: "member" }], created_at: 2 },
          ],
        }),
      );
      const admin = await signInUser("access-admin", bouncerOrg, ["admin"]);
      const member = await signInUser("access-member", bouncerOrg, ["member"]);

      const { id: dbId, db, apiBase } = await admin.createDb("Ops Tracker");
      await deployTestConfigDo(db, admin.auth, {
        apis: {
          github: {
            name: "GitHub API",
            hosts: ["api.github.com"],
            paths: ["/repos/"],
            methods: ["GET"],
            auth: { type: "connection", name: "github", scopes: [] },
          },
        },
      });

      // 1. Removed /resources routes return 404 NOT_FOUND
      const getResources = await SELF.fetch(`${apiBase}/github/resources?kind=repo`, {
        headers: admin.headers,
      });
      expect(getResources.status).toBe(404);
      const putResources = await SELF.fetch(`${apiBase}/github/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ resources: [] }),
      });
      expect(putResources.status).toBe(404);

      // 2. Before org connection exists -> needs_setup
      const s1Res = await SELF.fetch(`${apiBase}/github/access`, { headers: admin.headers });
      expect(s1Res.status).toBe(200);
      const s1 = (await s1Res.json()) as ApiAccessContext;
      expect(s1).toMatchObject({
        apiId: "github",
        apiName: "GitHub API",
        provider: "github",
        providerName: "GitHub",
        hosts: ["api.github.com"],
        connectionName: "github",
        grantState: "needs_setup",
        canSetup: true,
        canApprove: false,
        databaseTitle: "Ops Tracker",
      });
      expect("availableResourceTypes" in s1).toBe(false);
      expect("resources" in s1).toBe(false);
      expect("canEditResources" in s1).toBe(false);

      // 3. Non-admin member sees canSetup: false, canApprove: false, and can request-admin (notifying admin + throttling)
      const memberAccess1 = (await (
        await SELF.fetch(`${apiBase}/github/access`, { headers: member.headers })
      ).json()) as ApiAccessContext;
      expect(memberAccess1).toMatchObject({
        grantState: "needs_setup",
        canSetup: false,
        canApprove: false,
      });

      const req1 = await SELF.fetch(`${apiBase}/github/request-admin`, {
        method: "POST",
        headers: { ...member.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Need GitHub access for release dashboard" }),
      });
      expect(req1.status).toBe(200);
      expect(await req1.json()).toEqual({ ok: true, notifiedCount: 1 });

      // Admin inbox received the connection access request notification
      const adminMember = env.MEMBER_DO.getByName(doNames.member(admin.orgId, admin.uid));
      const inbox = await adminMember.queryInbox({ limit: 10 });
      expect(
        inbox.events.some(
          (item) =>
            item.databaseId === dbId &&
            item.title.toLowerCase().includes("github"),
        ),
      ).toBe(true);

      // Immediate second request from the same user is throttled
      const req2 = await SELF.fetch(`${apiBase}/github/request-admin`, {
        method: "POST",
        headers: { ...member.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Second ping" }),
      });
      expect(req2.status).toBe(200);
      expect(await req2.json()).toMatchObject({ ok: true, rateLimited: true });

      // 4. Create org connection -> needs_grant; non-admin cannot approve; admin approves -> ready
      expect(
        (
          await admin.manage({
            action: "create",
            name: "github",
            kind: "bearer",
            preset: "github",
            host: "api.github.com",
            secret: "ghp_test_token",
          })
        ).status,
      ).toBe(303);

      const s2 = (await (
        await SELF.fetch(`${apiBase}/github/access`, { headers: admin.headers })
      ).json()) as ApiAccessContext;
      expect(s2).toMatchObject({
        grantState: "needs_grant",
        canSetup: true,
        canApprove: true,
      });

      // Non-admin member cannot approve
      const deniedApprove = await SELF.fetch(`${apiBase}/github/approve`, {
        method: "POST",
        headers: { ...member.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ automation: true }),
      });
      expect(deniedApprove.status).toBe(403);

      // Shared view cannot approve
      const sharedApprove = await SELF.fetch(`${apiBase}/github/approve`, {
        method: "POST",
        headers: {
          ...admin.headers,
          "Content-Type": "application/json",
          "X-Flamingo-Shared-View": "1",
        },
        body: JSON.stringify({ automation: true }),
      });
      expect(sharedApprove.status).toBe(403);

      // Unknown properties like legacy `resources` are rejected strictly
      const badApprove = await SELF.fetch(`${apiBase}/github/approve`, {
        method: "POST",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ automation: true, resources: [] }),
      });
      expect(badApprove.status).toBe(400);

      // Admin approves with automation: true -> ready
      const okApprove = await SELF.fetch(`${apiBase}/github/approve`, {
        method: "POST",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ automation: true }),
      });
      expect(okApprove.status).toBe(200);
      expect(await okApprove.json()).toMatchObject({
        ok: true,
        access: {
          apiId: "github",
          grantState: "ready",
          requestedAutomation: true,
        },
        status: {
          id: "github",
          grantState: "ready",
        },
      });
    } finally {
      restore();
    }
  });

  it("isolates OAuth tokens per database (separate consent flows, different accounts allowed, independent disconnect)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const fallback = globalThis.fetch;
    try {
      const bouncerOrg = "org_per_db_oauth";
      const owner = await signInUser("oauth-owner", bouncerOrg, ["admin"]);

      // One org OAuth connection shared across two databases
      expect(
        (
          await owner.manage({
            action: "create",
            name: "google",
            kind: "oauth2",
            preset: "google-workspace",
            clientId: "google-client-id",
            secret: "google-client-secret",
          })
        ).status,
      ).toBe(303);

      const dbA = await owner.createDb("Work Calendar");
      const dbB = await owner.createDb("Personal Calendar");

      const apiSpec = {
        name: "Google Calendar",
        hosts: ["www.googleapis.com"],
        paths: ["/calendar/v3/"],
        methods: ["GET"],
        auth: {
          type: "connection",
          name: "google",
          scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
        },
      };
      await deployTestConfigDo(dbA.db, owner.auth, { apis: { gcal: apiSpec } });
      await deployTestConfigDo(dbB.db, owner.auth, { apis: { gcal: apiSpec } });

      // Approve connection grant for both databases
      for (const target of [dbA, dbB]) {
        const res = await SELF.fetch(`${target.apiBase}/gcal/approve`, {
          method: "POST",
          headers: { ...owner.headers, "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          ok: true,
          access: { grantState: "needs_connect", connected: false },
        });
      }

      // Mock Google OAuth token + userinfo + calendar API with two DISTINCT accounts:
      // code_work -> work@corp.example (token_work)
      // code_personal -> personal@home.example (token_personal)
      let tokenExchanges = 0;
      const seenAuthByCall: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.url === "https://oauth2.googleapis.com/token") {
          tokenExchanges++;
          const body = new URLSearchParams(await req.text());
          const code = body.get("code");
          if (code === "code_work") {
            return Response.json({
              access_token: "token_work",
              refresh_token: "refresh_work",
              expires_in: 3600,
              scope: "openid email https://www.googleapis.com/auth/calendar.readonly",
            });
          }
          if (code === "code_personal") {
            return Response.json({
              access_token: "token_personal",
              refresh_token: "refresh_personal",
              expires_in: 3600,
              scope: "openid email https://www.googleapis.com/auth/calendar.readonly",
            });
          }
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        if (req.url === "https://www.googleapis.com/oauth2/v3/userinfo") {
          const authHeader = req.headers.get("Authorization");
          if (authHeader === "Bearer token_work") {
            return Response.json({ sub: "sub_work_1", email: "work@corp.example" });
          }
          if (authHeader === "Bearer token_personal") {
            return Response.json({ sub: "sub_personal_2", email: "personal@home.example" });
          }
          return new Response("Unauthorized", { status: 401 });
        }
        if (req.url === "https://www.googleapis.com/calendar/v3/calendars") {
          const authHeader = req.headers.get("Authorization") ?? "";
          seenAuthByCall.push(authHeader);
          return Response.json({ account: authHeader });
        }
        return fallback(input, init);
      }) as typeof fetch;

      // Connect Database A with Work Google account
      await completeOAuthConnect(`${dbA.apiBase}/gcal/connect`, owner.headers, "code_work");
      expect(tokenExchanges).toBe(1);

      // Database A is ready; Database B is STILL needs_connect (not silently reusing A's token)
      const accessA = (await (
        await SELF.fetch(`${dbA.apiBase}/gcal/access`, { headers: owner.headers })
      ).json()) as ApiAccessContext;
      const accessB = (await (
        await SELF.fetch(`${dbB.apiBase}/gcal/access`, { headers: owner.headers })
      ).json()) as ApiAccessContext;
      expect(accessA).toMatchObject({ grantState: "ready", connected: true });
      expect(accessB).toMatchObject({ grantState: "needs_connect", connected: false });

      // Attempting to shortcut-approve Database B without going through Google fails with 403
      const formB = await (await SELF.fetch(`${dbB.apiBase}/gcal/connect`, { headers: owner.headers })).text();
      const ticketB = /name="ticket" value="([^"]+)"/.exec(formB)![1]!;
      const shortcutRes = await SELF.fetch(`${dbB.apiBase}/gcal/connect`, {
        method: "POST",
        headers: owner.headers,
        body: new URLSearchParams({ ticket: ticketB, decision: "approve" }),
      });
      expect(shortcutRes.status).toBe(403);

      // Connect Database B with a DIFFERENT provider account (Personal Google) — succeeds!
      await completeOAuthConnect(`${dbB.apiBase}/gcal/connect`, owner.headers, "code_personal");
      expect(tokenExchanges).toBe(2);

      // Proxied calls from Database A and Database B each send their own isolated token
      const callA = await SELF.fetch(`${dbA.apiBase}/proxy/www.googleapis.com/calendar/v3/calendars`, {
        headers: owner.headers,
      });
      expect(callA.status).toBe(200);
      expect(await callA.json()).toEqual({ account: "Bearer token_work" });

      const callB = await SELF.fetch(`${dbB.apiBase}/proxy/www.googleapis.com/calendar/v3/calendars`, {
        headers: owner.headers,
      });
      expect(callB.status).toBe(200);
      expect(await callB.json()).toEqual({ account: "Bearer token_personal" });
      expect(seenAuthByCall).toEqual(["Bearer token_work", "Bearer token_personal"]);

      // Maintainer probe (`test`) works cleanly after connecting databases
      const probeRes = await owner.manage({ action: "test", name: "google" });
      expect(await probeRes.json()).toMatchObject({
        ok: true,
        status: 200,
        identity: "personal@home.example",
      });

      // Disconnecting Database A leaves Database B connected and working
      const discA = await SELF.fetch(`${dbA.apiBase}/gcal/connection`, {
        method: "DELETE",
        headers: owner.headers,
      });
      expect(discA.status).toBe(200);

      const callAAfter = await SELF.fetch(`${dbA.apiBase}/proxy/www.googleapis.com/calendar/v3/calendars`, {
        headers: owner.headers,
      });
      expect(callAAfter.status).toBe(409);

      const callBAfter = await SELF.fetch(`${dbB.apiBase}/proxy/www.googleapis.com/calendar/v3/calendars`, {
        headers: owner.headers,
      });
      expect(callBAfter.status).toBe(200);
      expect(await callBAfter.json()).toEqual({ account: "Bearer token_personal" });

      // Dashboard lists connected apps deduplicated by app
      const memberStub = env.MEMBER_DO.getByName(doNames.member(owner.orgId, owner.uid));
      expect(await memberStub.listAccounts()).toEqual([
        { app: "google", label: "personal@home.example" },
      ]);
    } finally {
      globalThis.fetch = fallback;
      restore();
    }
  });

  it("enforces segment-aware matchApiPath and rejects traversal on connection proxy calls", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const fallback = globalThis.fetch;
    try {
      const owner = await signInUser("path-owner", "org_api_path_matching", ["admin"]);
      const host = "gateway.example.org";
      expect(
        (
          await owner.manage({
            action: "create",
            name: "gateway",
            kind: "bearer",
            host,
            secret: "gw_secret_token",
          })
        ).status,
      ).toBe(303);

      const { db, apiBase } = await owner.createDb("Gateway App");
      await deployTestConfigDo(db, owner.auth, {
        apis: {
          gateway: {
            name: "Gateway",
            hosts: [host],
            paths: ["/mcp/v1", "/v1/customers/*", "/repos/*/*/pulls/*"],
            methods: ["GET"],
            auth: { type: "connection", name: "gateway", scopes: [] },
          },
        },
      });

      const approved = await SELF.fetch(`${apiBase}/gateway/approve`, {
        method: "POST",
        headers: { ...owner.headers, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(approved.status).toBe(200);

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (new URL(req.url).hostname === host) {
          return Response.json({ path: new URL(req.url).pathname });
        }
        return fallback(input, init);
      }) as typeof fetch;

      for (const allowedPath of [
        "/mcp/v1",
        "/v1/customers",
        "/v1/customers/cus_123",
        "/repos/acme/app/pulls",
        "/repos/acme/app/pulls/42",
      ]) {
        const res = await SELF.fetch(`${apiBase}/proxy/${host}${allowedPath}`, { headers: owner.headers });
        expect(res.status, allowedPath).toBe(200);
        expect(await res.json()).toEqual({ path: allowedPath });
      }

      for (const blockedPath of [
        "/mcp/v10",
        "/mcp/v1foo",
        "/mcp/v1/extra",
        "/mcp/v1/%2e%2e/admin",
        "/v1/customers-secret",
        "/v1/customers2",
        "/v1/customers/%2e%2e/admin",
        "/v1/customers/%2f/secret",
        "/repos/acme/app/issues/42",
        "/repos/acme/pulls/42",
      ]) {
        const res = await SELF.fetch(`${apiBase}/proxy/${host}${blockedPath}`, { headers: owner.headers });
        expect(res.status, blockedPath).toBe(403);
        expect(await res.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      }
    } finally {
      globalThis.fetch = fallback;
      restore();
    }
  });

  it("fails closed legacy resource-narrowed grants and drops obsolete tables on DO startup", async () => {
    const orgId = createId("org");
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({ orgId, name: "Migration Org" });

    await runInDurableObject(orgStub, (instance: object, state) => {
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE _connection_grants ADD COLUMN resources_json TEXT NOT NULL DEFAULT '[]'");
      sql.exec(
        "CREATE TABLE _conn_viewer_resources (uid TEXT NOT NULL, db TEXT NOT NULL, alias TEXT NOT NULL, resources_json TEXT NOT NULL, PRIMARY KEY (uid, db, alias))",
      );
      sql.exec(
        `INSERT INTO _connection_grants (db, alias, name, generation, grant_key, automated, policy, resources_json)
         VALUES
           ('db_narrowed', 'gh', 'github', 'gen1', 'gk_narrowed', 0, '{}', '[{"kind":"repo","id":"acme/app"}]'),
           ('db_full', 'gh', 'github', 'gen2', 'gk_full', 0, '{}', '[]'),
           ('db_ws', 'gh', 'github', 'gen3', 'gk_ws', 0, '{}', '  []  '),
           ('db_empty', 'gh', 'github', 'gen4', 'gk_empty', 0, '{}', '')`,
      );
      const OrgClass = instance.constructor as new (state: DurableObjectState, env: unknown) => object;
      new OrgClass(state, env);
    });

    const remaining = await runInDurableObject(orgStub, (_instance, state) => ({
      grants: state.storage.sql
        .exec<{ db: string; resources_json: string }>("SELECT db, resources_json FROM _connection_grants ORDER BY db")
        .toArray(),
      viewerResourcesTable: state.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE name = '_conn_viewer_resources'")
        .toArray(),
    }));
    expect(remaining.grants).toEqual([
      { db: "db_empty", resources_json: "[]" },
      { db: "db_full", resources_json: "[]" },
      { db: "db_ws", resources_json: "[]" },
    ]);
    expect(remaining.viewerResourcesTable).toEqual([]);

    const memberStub = env.MEMBER_DO.getByName(doNames.member(orgId, "usr_legacy"));
    await memberStub.upsertMember({ orgId, principalId: "usr_legacy", principalType: "user", roles: ["member"] });

    await runInDurableObject(memberStub, (instance: object, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "CREATE TABLE _provider_accounts (app TEXT PRIMARY KEY, subject TEXT NOT NULL, label TEXT NOT NULL, tokens TEXT NOT NULL, revision TEXT NOT NULL)",
      );
      sql.exec(
        "INSERT INTO _provider_accounts VALUES ('github', 'sub_1', 'octocat', '{}', 'rev_1')",
      );
      const MemberClass = instance.constructor as new (state: DurableObjectState, env: unknown) => object;
      new MemberClass(state, env);
    });

    const legacyAccountsTable = await runInDurableObject(memberStub, (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE name = '_provider_accounts'")
        .toArray(),
    );
    expect(legacyAccountsTable).toEqual([]);
  });

  it("keeps probe status/access consistent across multiple per-db tokens and prunes orphaned tokens on approve", async () => {
    const orgId = createId("org");
    const uid = "usr_probe_consistency";
    const memberStub = env.MEMBER_DO.getByName(doNames.member(orgId, uid));
    await memberStub.upsertMember({ orgId, principalId: uid, principalType: "user", roles: ["admin"] });

    // Grant 1: usable token with scope "calendar.readonly"
    const req1 = { app: "google", instance: "inst_1", grant: "grant_1", scopes: ["calendar.readonly"] };
    const nonce1 = await memberStub.beginApproval(req1);
    await memberStub.approveAccount(req1, nonce1, {
      identity: { subject: "sub_1", label: "usable@example.com" },
      tokens: {
        accessToken: "token_usable",
        refreshToken: "refresh_1",
        expiresAt: Date.now() + 3_600_000,
        scopes: ["calendar.readonly"],
      },
    });

    // Grant 2 (newer rowid): expired without refresh token AND narrower scope
    const req2 = { app: "google", instance: "inst_1", grant: "grant_2", scopes: ["profile"] };
    const nonce2 = await memberStub.beginApproval(req2);
    await memberStub.approveAccount(req2, nonce2, {
      identity: { subject: "sub_2", label: "expired@example.com" },
      tokens: {
        accessToken: "token_expired",
        refreshToken: null,
        expiresAt: Date.now() - 60_000,
        scopes: ["profile"],
      },
    });

    // Probe asking for "calendar.readonly" skips the newer unusable row and agrees between status() and access()
    const probeReq = { app: "google", instance: "inst_1", probe: true, grant: "", scopes: ["calendar.readonly"] };
    const status = await memberStub.accountStatus(probeReq);
    expect(status).toEqual({ label: "usable@example.com", reusable: true, connected: true });
    const accessToken = await memberStub.accountAccess(probeReq, {
      apiId: "google",
      principal: uid,
      binding: "rev",
      clientId: "cid",
      clientSecret: "csec",
      tokenUrl: "https://oauth2.googleapis.com/token",
      tokenResponsePath: null,
    });
    expect(accessToken).toBe("token_usable");

    // Probe with empty scopes also skips the expired token without refreshToken and picks grant_1
    const anyScopeProbe = { app: "google", instance: "inst_1", probe: true, grant: "", scopes: [] };
    expect(await memberStub.accountStatus(anyScopeProbe)).toEqual({
      label: "usable@example.com",
      reusable: true,
      connected: true,
    });

    // Delete consent for grant_2 to simulate an orphaned token row, then approve grant_3 -> grant_2 is pruned, grant_1 stays
    await runInDurableObject(memberStub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM _provider_consents WHERE grant_key = 'grant_2'");
    });
    const req3 = { app: "google", instance: "inst_1", grant: "grant_3", scopes: ["calendar.readonly"] };
    const nonce3 = await memberStub.beginApproval(req3);
    await memberStub.approveAccount(req3, nonce3, {
      identity: { subject: "sub_3", label: "fresh@example.com" },
      tokens: {
        accessToken: "token_fresh",
        refreshToken: "refresh_3",
        expiresAt: Date.now() + 3_600_000,
        scopes: ["calendar.readonly"],
      },
    });

    const storedGrants = await runInDurableObject(memberStub, (_instance, state) =>
      state.storage.sql
        .exec<{ grant_key: string }>("SELECT grant_key FROM _provider_db_accounts WHERE app = 'google' ORDER BY grant_key")
        .toArray()
        .map((r) => r.grant_key),
    );
    expect(storedGrants).toEqual(["grant_1", "grant_3"]);
  });
});
