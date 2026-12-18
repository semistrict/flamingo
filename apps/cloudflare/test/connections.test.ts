import type { ConnectionsDashboard } from "../src/sites/connections.ts";
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { doNames, expandPresetBundles, findProviderById, type AuthContext } from "@flamingo/protocol";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import { env } from "./env.ts";

async function signIn(sub: string, bouncerOrgId = "org_connections", roles = ["member"]) {
  const id_token = fakeBouncer.signIdToken({
    sub, name: sub, org_id: bouncerOrgId, org_name: "Connections", roles, permissions: ["db:manage"],
  });
  const cookie = await fakeBouncer.signIn({ id_token });
  const headers = { Cookie: cookie, Origin: APP_ORIGIN, "X-Flamingo-Site": "1" };
  const me = await (await SELF.fetch(APP_ORIGIN + "/auth/me", { headers })).json<{ user: { id: string }; org: { orgId: string } }>();
  const uid = me.user.id;
  const orgId = me.org.orgId;
  const auth: AuthContext = {
    uid, orgId, member: { id: "mem_" + orgId + ":" + uid, roles, dbGrants: ["*"] },
    dbRoles: [], principalType: "user", claims: {}, session: null, agent: null, scopes: ["*"], issuer: null,
  };
  const org = env.ORG_DO.getByName(doNames.org(orgId));
  const base = APP_ORIGIN + "/v1/orgs/" + orgId;
  const manage = (fields: Record<string, string>) => SELF.fetch(base + "/connections", {
    headers, method: "POST", body: new URLSearchParams({ uid, ...fields }), redirect: "manual",
  });
  const dashboard = async () => {
    const response = await SELF.fetch(base + "/connections", { headers: { ...headers, Accept: "application/json" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    return response.json<ConnectionsDashboard>();
  };
  async function createDatabase(name: string) {
    const { id } = await org.createDatabase({ name, ownerId: uid });
    const db = env.DATABASE_DO.getByName(doNames.database(orgId, id));
    const api = base + "/dbs/" + id + "/apis";
    const grant = async (name: string, alias: string, automated = false) => {
      const { requests, connections } = await dashboard();
      const { generation } = requests.find(r => r.alias === alias && r.db === id)!;
      const { revision } = connections.find(c => c.name === name)!;
      const body = new FormData();
      for (const [key, value] of Object.entries({ uid, name, action: "grant", alias, generation, db: id, revision, automated: automated ? "yes" : "" })) {
        body.set(key, value);
      }
      const res = await SELF.fetch(base + "/connections", { method: "POST", headers: { ...headers, Accept: "application/json" }, body });
      expect(await res.json()).toEqual({ ok: true });
    };
    return { db, api, grant };
  }
  return { headers, org, uid, auth, base, manage, dashboard, createDatabase };
}

it("keeps guest sessions out of the shared catalog and connection manager", async () => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const { org, uid, headers, auth, manage } = await signIn("guest", "org_guest_management", ["guest"]);
    const { orgId } = auth;
    const folder = await org.createFolder({ name: "Unrelated folder" });
    const db = await org.createDatabase({ name: "Unrelated database", ownerId: "usr_other", folderId: folder.id });
    await org.registerAgent({ name: "Unrelated agent", kind: "coding", scopes: ["data:read"] });
    const { apiKey } = await org.issueApiKey({ principalId: uid, principalType: "user", scopes: ["*"] });
    for (const credentials of [headers, { Authorization: "Bearer " + apiKey }]) {
      const me = await SELF.fetch(APP_ORIGIN + "/auth/me", { headers: credentials });
      expect(await me.json()).toMatchObject({ org: { databases: [], folders: [], agents: [], oidcProviders: [] } });
    }
    const consoleRequest = (path: string, method: string, body?: object) =>
      SELF.fetch(APP_ORIGIN + "/api/console/" + path, {
        headers: { ...headers, "Content-Type": "application/json" }, method, body: JSON.stringify(body),
      });
    expect((await consoleRequest("databases", "POST", { name: "New" })).status).toBe(403);
    expect((await consoleRequest("databases/" + db.id, "PATCH", { name: "Renamed" })).status).toBe(403);
    expect((await consoleRequest("databases/" + db.id + "/folder", "PATCH", { folderId: null })).status).toBe(403);
    expect((await consoleRequest("folders", "POST", { name: "New" })).status).toBe(403);
    expect((await consoleRequest("folders/" + folder.id, "DELETE")).status).toBe(403);
    expect((await consoleRequest("audit-log", "GET")).status).toBe(403);
    expect((await manage({
      action: "create", name: "finance", host: "reports.example.com", kind: "header", field: "Authorization", secret: "test",
    })).status).toBe(403);
    expect((await manage({ action: "disconnect", name: "finance" })).status).toBe(303);
    expect(await org.getDatabaseMeta(db.id)).toMatchObject({ name: db.name, folderId: folder.id });
  } finally { restore(); }
});

it("keeps service keys under named maintainers and pins grants to a single installation", async () => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const owner = await signIn("registration-owner");
    const alice = await signIn("dashboard-owner");
    const { db, grant } = await alice.createDatabase("dashboard");
    const host = "reports.example.com";
    const spec = { hosts: [host], paths: ["/reports"], methods: ["GET"], auth: { type: "connection", name: "finance" } };
    await db.createRecord(alice.auth, "flamingo:apis", spec, { id: "reports" });
    const legacy = await SELF.fetch(alice.base + "/connections", { headers: alice.headers, redirect: "manual" });
    expect(legacy.headers.get("Location")).toBe(APP_ORIGIN + "/settings/connections");
    expect((await alice.dashboard()).requests).toMatchObject([{ name: "finance", title: "dashboard", registered: false }]);
    expect((await owner.dashboard()).requests).toEqual([]);
    const created = await owner.manage({ action: "create", name: "finance", host, kind: "header", field: "Authorization", secret: "Bearer first" });
    expect(created.status, await created.text()).toBe(303);
    expect((await owner.dashboard()).requests).toMatchObject([{ name: "finance", title: "dashboard", registered: true }]);
    expect((await alice.dashboard()).connections).toEqual([]);
    expect(JSON.stringify(await owner.dashboard())).not.toContain("Bearer first");
    const current = async () => (await owner.org.listConnections(owner.auth))[0]!;
    const plan = async (auth: AuthContext = { ...alice.auth, personalSession: true }, api?: string) =>
      db.planApiCall(auth, { host, path: "/reports", method: "GET", ...(api ? { api } : {}) });
    await expect(plan()).rejects.toThrow("FORBIDDEN_SCOPE");
    const revision = (await current()).revision;
    expect((await alice.manage({ action: "rotate", name: "finance", revision, secret: "other" })).status).toBe(403);
    expect((await owner.manage({ action: "maintainers", name: "finance", revision, members: owner.uid + "," + alice.uid })).status).toBe(303);
    await grant("finance", "reports");
    expect((await owner.dashboard()).requests).toEqual([]);
    expect((await owner.dashboard()).connections[0]?.grants).toMatchObject([{ title: "dashboard", current: true }]);
    expect((await plan()).headers.Authorization).toBe("Bearer first");
    await expect(plan({ ...alice.auth, bindingId: "SERVER" })).rejects.toThrow("FORBIDDEN_SCOPE");
    expect((await alice.manage({ action: "rotate", name: "finance", revision: (await current()).revision, secret: "Bearer second" })).status).toBe(303);
    expect((await plan()).headers.Authorization).toBe("Bearer second");
    expect(JSON.stringify(await current())).not.toContain("Bearer");
    await db.createRecord(alice.auth, "flamingo:apis", spec, { id: "another" });
    await expect(plan()).rejects.toThrow("Multiple APIs");
    expect((await plan(undefined, "reports")).headers.Authorization).toBe("Bearer second");
    await expect(plan(undefined, "another")).rejects.toThrow("FORBIDDEN_SCOPE");
    const live = await current();
    await owner.manage({ action: "revoke", name: "finance", revision: live.revision, grant: live.grants[0]!.grant_key });
    await expect(plan(undefined, "reports")).rejects.toThrow("FORBIDDEN_SCOPE");
    await grant("finance", "reports", true);
    expect((await plan({ ...alice.auth, bindingId: "SERVER" }, "reports")).headers.Authorization).toBe("Bearer second");
    await db.deleteRecord(alice.auth, "flamingo:apis/reports");
    await db.createRecord(alice.auth, "flamingo:apis", spec, { id: "reports" });
    await expect(plan(undefined, "reports")).rejects.toThrow("FORBIDDEN_SCOPE");
    expect((await owner.dashboard()).requests.map(r => r.alias)).toContain("reports");
    expect((await owner.dashboard()).connections[0]?.grants[0]?.current).toBe(false);
  } finally { restore(); }
});

it.each(["google", "custom"])("reuses %s OAuth only after separate consent and permits just the approved tool", async provider => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const maintainer = await signIn("oauth-owner");
    const alice = await signIn("alice");
    const custom = provider === "custom";
    const host = custom ? "calendar.example.org" : "calendarmcp.googleapis.com";
    const name = "calendar-" + provider;
    const login = fakeBouncer.signAccessToken({
      client_id: "flamingo-cli", jti: "test-calendar", sub: "alice", org_id: "org_connections", roles: ["member"],
      scope: "connections:manage data:write",
    });
    const settings: Record<string, string> = custom ? {
      kind: "oauth2", authorizeUrl: "https://" + host + "/auth", tokenUrl: "https://" + host + "/token",
      userInfoUrl: "https://" + host + "/me", subjectField: "account", labelField: "username",
    } : { kind: "google" };
    expect((await maintainer.manage({ name, action: "create", host, ...settings, field: "client.apps.googleusercontent.com", secret: "client-secret" })).status).toBe(303);
    const setup = async (title: string) => {
      const site = await alice.createDatabase(title);
      await site.db.createRecord(alice.auth, "flamingo:apis", {
        hosts: [host], paths: ["/mcp/v1"], methods: ["POST"],
        auth: { type: "connection", name, scopes: ["calendar.read"], tools: ["list_events"] },
      }, { id: "events" });
      const consumer = await site.db.connectionRequest("events", alice.auth.orgId);
      const revision = (await maintainer.org.listConnections(maintainer.auth)).find(c => c.name === name)!.revision;
      await maintainer.org.changeConnection(maintainer.auth, name, revision, { action: "grant", consumer, automated: false });
      return site.api;
    };
    const sales = await setup("sales");
    const support = await setup("support");
    const databaseId = sales.split("/").at(-2)!;
    const link = await connectionTool(login, "connections_connect", { databaseId, api: "events" });
    const approval = await SELF.fetch(link.url, { headers: alice.headers, redirect: "manual" });
    expect(approval.headers.get("Location")).toBe(sales + "/events/connect");
    const bouncer = globalThis.fetch;
    let exchanges = 0;
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.url === (custom ? settings.tokenUrl : "https://oauth2.googleapis.com/token")) {
        exchanges++;
        return Response.json({ access_token: "test-access", refresh_token: "test-refresh", expires_in: 3600 });
      }
      if (custom && req.url === settings.userInfoUrl) return Response.json({ account: "123", username: "custom-user" });
      if (req.url === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "account1", email: "alice@example.org" });
      if (req.url === "https://" + host + "/mcp/v1") {
        expect(req.headers.get("Authorization")).toBe("Bearer test-access");
        calls++;
        return Response.json({ events: [] });
      }
      return bouncer(input, init);
    }) as typeof fetch;
    const connect = async (api: string, decision: string) => {
      const url = api + "/events/connect";
      const form = await (await SELF.fetch(url, { headers: alice.headers })).text();
      expect(form).toContain('name="ticket"');
      const ticket = /name="ticket" value="([^"]+)"/.exec(form)![1]!;
      return SELF.fetch(url, { method: "POST", headers: alice.headers, body: new URLSearchParams({ ticket, decision }) });
    };
    const invoke = (api: string, tool = "list_events") => SELF.fetch(api + "/proxy/" + host + "/mcp/v1", {
      method: "POST", headers: alice.headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool } }),
    });
    const start = await connect(sales, "authorize");
    const authorize = new URL(JSON.parse(/location\.replace\((".*?")\);/.exec(await start.text())![1]!));
    expect(authorize.origin).toBe(custom ? "https://" + host : "https://accounts.google.com");
    if (custom) expect(authorize.searchParams.get("scope")).toBe("calendar.read");
    const callback = await SELF.fetch(APP_ORIGIN + "/oauth/apis/callback?code=test&state=" + authorize.searchParams.get("state"), {
      headers: { Cookie: alice.headers.Cookie + "; " + start.headers.get("Set-Cookie")!.split(";")[0] },
    });
    expect(callback.status, await callback.text()).toBe(200);
    expect((await invoke(sales)).status).toBe(200);
    expect((await invoke(support)).status).toBe(409);
    expect((await connect(support, "approve")).status).toBe(200);
    expect((await invoke(support)).status).toBe(200);
    expect((await invoke(support, "delete_event")).status).toBe(403);
    expect(exchanges).toBe(1);
    if (custom) {
      const state = await connectionTool(login, "connections_inspect");
      expect(state.accounts).toEqual([{ app: name, label: "custom-user" }]);
      expect(JSON.stringify(state)).not.toContain("test-access");
      expect(await connectionTool(login, "connections_manage", { name, action: "disconnect_here", databaseId, api: "events" })).toMatchObject({ status: "disconnected" });
    } else await SELF.fetch(sales + "/events/connection", { method: "DELETE", headers: alice.headers });
    expect((await invoke(sales)).status).toBe(409);
    expect((await invoke(support)).status).toBe(200);
    if (custom) await connectionTool(login, "connections_manage", { name, action: "disconnect" });
    else await alice.manage({ action: "disconnect", name });
    expect((await invoke(support)).status).toBe(409);
    expect(calls).toBe(3);
  } finally { restore(); }
});

it("rejects stale approvals, missing scopes and disconnects during a shared refresh", async () => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const alice = await signIn("refresh-owner");
    const bob = await signIn("other-viewer");
    const member = env.MEMBER_DO.getByName(doNames.member(alice.auth.orgId, alice.uid));
    const other = env.MEMBER_DO.getByName(doNames.member(bob.auth.orgId, bob.uid));
    const sales = { app: "reporting", grant: "sales", scopes: ["read"] };
    const support = { ...sales, grant: "support" };
    const fresh = {
      identity: { subject: "alice", label: "Alice" },
      tokens: { accessToken: "old", refreshToken: "once", scopes: ["read"], expiresAt: Date.now() + 20000 },
    };
    const expired = await member.beginApproval(sales);
    await member.disconnectAccount(sales.app);
    await expect(Promise.resolve(member.approveAccount(sales, expired, fresh))).rejects.toThrow("expired");
    await member.approveAccount(sales, await member.beginApproval(sales), fresh);
    await member.approveAccount(support, await member.beginApproval(support));
    expect((await other.accountStatus(sales)).connected).toBe(false);
    const expanded = { ...sales, scopes: ["read", "write"] };
    expect((await member.accountStatus(expanded)).reusable).toBe(false);
    const nonce = await member.beginApproval(expanded);
    await expect(Promise.resolve(member.approveAccount(expanded, nonce, fresh))).rejects.toThrow("requested scopes");
    const client = {
      tokenUrl: "https://provider.example/token", apiId: "reports", binding: "binding",
      principal: alice.uid, clientId: "reports", clientSecret: "secret", tokenResponsePath: null,
    };
    let refreshes = 0;
    const fallback = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new Request(input, init).url !== client.tokenUrl) return fallback(input, init);
      refreshes++;
      await env.MEMBER_DO.getByName(doNames.member(alice.auth.orgId, alice.uid)).disconnectAccount(sales.app, sales.grant);
      return Response.json({ access_token: "new", refresh_token: "rotated", expires_in: 3600 });
    }) as typeof fetch;
    await expect(Promise.resolve(member.accountAccess(sales, client))).rejects.toThrow("API_NOT_CONNECTED");
    expect(await member.accountAccess(support, client)).toBe("new");
    expect(refreshes).toBe(1);
  } finally { restore(); }
});

async function connectionTool(token: string, name: string, args: Record<string, unknown> = {}) {
  const response = await SELF.fetch(APP_ORIGIN + "/mcp", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await response.text();
  expect(response.status, body).toBe(200);
  const message = JSON.parse(body.startsWith("{") ? body : body.split("\n").find(line => line.startsWith("data: "))!.slice(6));
  if (message.error) throw new Error(message.error.message);
  return JSON.parse(message.result.content[0].text);
}

it("manages connections through scoped user MCP calls without delegating personal account access", async () => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const owner = await signIn("mcp-owner");
    const other = await signIn("mcp-other");
    const claims = { client_id: "flamingo-cli", jti: "mcp-1", sub: "mcp-owner", org_id: "org_connections", name: "Owner", roles: ["member"], scope: "connections:manage data:write" };
    const token = fakeBouncer.signAccessToken(claims);
    const inspect = () => connectionTool(token, "connections_inspect") as Promise<ConnectionsDashboard>;
    const manage = (action: string, data: object = {}) => connectionTool(token, "connections_manage", { action, name: "billing", ...data });
    for (const limited of [{ scope: "org:read db:manage", permissions: ["connections:manage"] }, { actor_type: "agent" }]) {
      const restricted = fakeBouncer.signAccessToken({ ...claims, ...limited });
      await expect(connectionTool(restricted, "connections_inspect")).rejects.toThrow(/tool.*(not found|unknown)|unknown tool/i);
    }
    const { db } = await owner.createDatabase("Statements");
    const host = "billing.example.org";
    await db.createRecord(owner.auth, "flamingo:apis", {
      hosts: [host], paths: ["/balance"], methods: ["GET"], auth: { type: "connection", name: "billing" },
    }, { id: "balance" });
    const [request] = (await inspect()).requests;
    expect(request?.title).toBe("Statements");
    const registration = { kind: "header", host, field: "X-Key" };
    const pending = await manage("create", { registration });
    expect(pending.status).toBe("awaiting_secret");
    const url = new URL(pending.url);
    const browser = await SELF.fetch(url.href, { headers: owner.headers, redirect: "manual" });
    expect(browser.headers.get("Location")).toContain("/settings/connections#draft=");
    const readDraft = (headers: typeof owner.headers) => SELF.fetch(url.href, { headers: { ...headers, Accept: "application/json" } });
    expect((await readDraft(other.headers)).status).toBe(403);
    expect(await (await readDraft(owner.headers)).json()).toEqual({ name: "billing", action: "create", registration });
    expect((await inspect()).connections).toEqual([]);
    expect(await manage("create", { registration, secret: "key-first" })).toMatchObject({ status: "applied" });
    const snapshot = async () => (await inspect()).connections[0]!;
    const revision = (await snapshot()).revision;
    const binding = { databaseId: request!.db, api: request!.alias, generation: request!.generation, revision };
    expect(await manage("grant", { ...binding, generation: "stale" })).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
    const ready = await connectionTool(token, "connections_inspect");
    expect(ready.requests[0].approval).toMatchObject(binding);
    expect(await connectionTool(token, "connections_manage", ready.requests[0].approval)).toMatchObject({ status: "applied" });
    expect(await connectionTool(token, "connections_connect", { databaseId: request!.db, api: "balance" })).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
    expect(await manage("suspend", { revision })).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
    expect((await inspect()).requests).toEqual([]);
    expect(JSON.stringify(await inspect())).not.toContain("key-first");
    const change = async (action: string, data: object = {}) => {
      const result = await manage(action, { revision: (await snapshot()).revision, ...data });
      expect(result).toMatchObject({ status: "applied" });
    };
    await change("rotate", { secret: "key-second" });
    const plan = async (auth: AuthContext) => db.planApiCall(auth, { host, path: "/balance", method: "GET" });
    await expect(plan({ ...owner.auth, scopes: ["connections:manage"] })).rejects.toThrow("FORBIDDEN_SCOPE");
    expect((await plan({ ...owner.auth, personalSession: true })).headers["X-Key"]).toBe("key-second");
    await change("suspend");
    await expect(plan({ ...owner.auth, personalSession: true })).rejects.toThrow("FORBIDDEN_SCOPE");
    await change("resume");
    await change("maintainers", { members: [owner.uid, other.uid] });
    await change("revoke", { grant: (await snapshot()).grants[0]!.grant_key });
    expect((await inspect()).requests).toHaveLength(1);
  } finally { restore(); }
});

it("discovers and installs GitHub through MCP, probes only as maintainer, and deletes grants with the key", async () => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const owner = await signIn("github-owner");
    const other = await signIn("github-other");
    const token = fakeBouncer.signAccessToken({
      client_id: "flamingo-cli", jti: "github", sub: "github-owner", org_id: "org_connections",
      roles: ["member"], scope: "org:read connections:manage db:manage data:read data:write",
    });
    const { db, api, grant } = await owner.createDatabase("Projects");
    const databaseId = api.split("/").at(-2)!;
    const manage = (action: string, fields: object = {}) =>
      connectionTool(token, "connections_manage", { name: "repos", action, ...fields });
    const { providers } = await connectionTool(token, "connections_catalog");
    expect(providers).toContainEqual(expect.objectContaining({
      id: "github", hosts: ["api.github.com"], authModes: expect.arrayContaining(["service", "oauth2"]),
      bundles: expect.arrayContaining([expect.objectContaining({ id: "repos-read" })]),
    }));
    const create = () => manage("create", { preset: "github", authMode: "service", secret: "private-pat" });
    expect(await create()).toMatchObject({ status: "applied" });
    const installed = await connectionTool(token, "apis_manage", {
      action: "install", databaseId, id: "projects", preset: "github", authMode: "service",
      connectionName: "repos", bundles: ["repos-read"],
    });
    expect(installed).toMatchObject({
      settingsUrl: APP_ORIGIN + "/settings/connections", next: expect.stringContaining("/settings/connections"),
      api: { hosts: ["api.github.com"], paths: expect.arrayContaining(["/repos/*/*"]), auth: { name: "repos", scopes: [] } },
    });
    await grant("repos", "projects");
    const revision = (await owner.dashboard()).connections[0]!.revision;
    const calls: Request[] = [];
    const fallback = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).host !== "api.github.com") return fallback(input, init);
      calls.push(request);
      if (calls.length === 2) return Response.json({ error: "private-pat" }, { status: 401 });
      return Response.json({ login: "owner" }, { headers: { Link: "next", "X-RateLimit-Remaining": "10", "X-Private": "hidden" } });
    }) as typeof fetch;
    expect((await other.manage({ action: "test", name: "repos" })).status).toBe(403);
    expect((await other.manage({ action: "delete", name: "repos", revision })).status).toBe(403);
    expect(await manage("test")).toMatchObject({ ok: true, status: 200, latencyMs: expect.any(Number) });
    const failure = await (await owner.manage({ action: "test", name: "repos" })).json();
    expect(failure).toMatchObject({ ok: false, status: 401 });
    expect(JSON.stringify(failure)).not.toContain("private-pat");
    expect(calls[0]!.url).toBe("https://api.github.com/user");
    expect(calls[0]!.redirect).toBe("manual");
    const response = await SELF.fetch(api + "/proxy/api.github.com/repos/acme/app", {
      headers: { ...owner.headers, "X-Private": "filtered" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Link")).toBe("next");
    expect(response.headers.get("X-RateLimit-Remaining")).toBe("10");
    expect(response.headers.has("X-Private")).toBe(false);
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.headers.get("Authorization")).toBe("Bearer private-pat");
      expect(call.headers.get("User-Agent")).toBe("Flamingo");
      expect(call.headers.get("Accept")).toBe("application/vnd.github+json");
      expect(call.headers.has("X-Private")).toBe(false);
    }
    const plan = (path: string) => db.planApiCall({ ...owner.auth, personalSession: true }, { host: "api.github.com", path, method: "GET" });
    for (const path of ["/repos/acme/../admin", "/repos/acme/%2Fadmin", "/repos//admin", "/repos/acme/%252e", "/user"]) {
      await expect(Promise.resolve(plan(path))).rejects.toThrow("FORBIDDEN_SCOPE");
    }
    expect(await manage("delete", { revision })).toMatchObject({ status: "applied" });
    expect((await owner.dashboard()).connections).toEqual([]);
    expect(await create()).toMatchObject({ status: "applied" });
    expect((await owner.dashboard()).connections[0]!.grants).toEqual([]);
    await expect(Promise.resolve(plan("/repos/acme/app"))).rejects.toThrow("FORBIDDEN_SCOPE");
  } finally { restore(); }
});

async function authorizeAccount(url: string, headers: Awaited<ReturnType<typeof signIn>>["headers"]) {
  const form = await (await SELF.fetch(url, { headers })).text();
  const ticket = /name="ticket" value="([^"]+)"/.exec(form)?.[1];
  expect(ticket, form).toBeTruthy();
  const start = await SELF.fetch(url, { method: "POST", headers, body: new URLSearchParams({ ticket: ticket!, decision: "authorize" }) });
  const html = await start.text();
  const authorize = new URL(JSON.parse(/location\.replace\((".*?")\);/.exec(html)![1]!));
  const callback = await SELF.fetch(APP_ORIGIN + "/oauth/apis/callback?code=test&state=" + authorize.searchParams.get("state"), {
    headers: { Cookie: headers.Cookie + "; " + start.headers.get("Set-Cookie")!.split(";")[0] },
  });
  expect(callback.status, await callback.text()).toBe(200);
  return authorize.searchParams;
}

it.each([
  {
    preset: "notion", bundles: ["pages-read"], label: "Workspace",
    token: { owner: { user: { id: "viewer" } }, workspace_name: "Workspace", scope: "irrelevant" },
    profile: {}, pkce: false,
  },
  {
    preset: "github", bundles: ["profile"], label: "developer",
    token: { scope: "user,repo" }, profile: { id: 123, login: "developer" }, pkce: true,
  },
  {
    preset: "linear", bundles: ["read"], label: "linear@example.org",
    token: { scope: "  " }, profile: { data: { viewer: { id: "account", email: "linear@example.org" } } }, pkce: true,
  },
  {
    preset: "slack", bundles: ["channels-read"], label: "someone",
    token: { access_token: "bot", authed_user: { access_token: "personal", scope: "channels:read" } },
    profile: { ok: true, user_id: "U123", user: "someone" }, pkce: false,
  },
  {
    preset: "figma", bundles: ["files-read"], label: "design@example.org",
    token: { refresh_token: "once", expires_in: 10 }, profile: { id: "design", email: "design@example.org" }, pkce: true,
  },
  {
    preset: "google-workspace", bundles: ["calendar-read", "gmail-read"], label: "mail@example.org",
    token: {}, profile: { sub: "id", email: "mail@example.org" }, pkce: true,
  },
])("connects and tests $preset with provider-specific OAuth and identity", async ({ preset, bundles, label, token, profile, pkce }) => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const owner = await signIn(`provider-owner-${preset}`, `org_connections_${preset}`);
    const { db, api, grant } = await owner.createDatabase("Shared");
    const provider = findProviderById(preset)!;
    const create = () => owner.manage({ action: "create", name: preset, kind: "oauth2", preset, field: "client", secret: "secret" });
    const test = async () => (await owner.manage({ action: "test", name: preset })).json();
    expect((await create()).status).toBe(303);
    expect(await test()).toMatchObject({ ok: true, status: 200, needsUserSignIn: true });
    const declaration = expandPresetBundles(preset, bundles);
    if (preset === "github") declaration.auth.scopes.push("public_repo");
    if (preset === "notion") declaration.auth.scopes.push("pages");
    await db.createRecord(owner.auth, "flamingo:apis", declaration, { id: "outside" });
    await grant(preset, "outside");
    type SentRequest = Pick<Request, "headers" | "method" | "redirect"> & { text: string };
    const exchanges: SentRequest[] = [];
    const probes: SentRequest[] = [];
    const refreshes: SentRequest[] = [];
    const fallback = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const capture = async (): Promise<SentRequest> => ({
        headers: request.headers, method: request.method, redirect: request.redirect, text: await request.text(),
      });
      if (request.url === provider.oauth!.tokenUrl) {
        exchanges.push(await capture());
        return Response.json({ access_token: "personal", ...token });
      }
      if (request.url === "https://api.figma.com/v1/oauth/refresh") {
        refreshes.push(await capture());
        return Response.json({ access_token: "refreshed", expires_in: 3600, scope: "" });
      }
      if (request.url === provider.probe!.url) {
        probes.push(await capture());
        return Response.json(profile);
      }
      return fallback(input, init);
    }) as typeof fetch;
    const params = await authorizeAccount(api + "/outside/connect", owner.headers);
    expect(params.has("code_challenge")).toBe(pkce);
    expect(params.has("code_challenge_method")).toBe(pkce);
    expect(exchanges).toHaveLength(1);
    const exchange = exchanges[0]!;
    expect(exchange.redirect).toBe("manual");
    if (preset === "notion") {
      expect(exchange.headers.get("Authorization")).toBe("Basic " + btoa("client:secret"));
      expect(exchange.headers.get("Content-Type")).toBe("application/json");
      expect(JSON.parse(exchange.text)).toEqual({ grant_type: "authorization_code", code: "test", redirect_uri: APP_ORIGIN + "/oauth/apis/callback" });
      expect(params.has("scope")).toBe(false);
      expect(probes).toHaveLength(0);
    } else {
      const fields = new URLSearchParams(exchange.text);
      if (preset === "figma") {
        expect(exchange.headers.get("Authorization")).toBe("Basic " + btoa("client:secret"));
        expect(fields.has("client_secret")).toBe(false);
      } else expect(fields.get("client_secret")).toBe("secret");
      expect(fields.has("code_verifier")).toBe(pkce);
      expect(probes).toHaveLength(1);
    }
    if (preset === "slack") expect(params.get("user_scope")).toBe("channels:read");
    if (preset === "linear") expect(JSON.parse(probes[0]!.text)).toEqual({ query: "{ viewer { id email name } }" });
    expect((await owner.dashboard()).accounts).toEqual([{ app: preset, label }]);
    expect(await test()).toMatchObject({ ok: true, status: 200, identity: label, latencyMs: expect.any(Number) });
    if (preset === "figma") {
      expect(refreshes).toHaveLength(1);
      expect(refreshes[0]!.headers.get("Authorization")).toBe("Basic " + btoa("client:secret"));
      expect(new URLSearchParams(refreshes[0]!.text).get("refresh_token")).toBe("once");
      expect(probes.at(-1)!.headers.get("Authorization")).toBe("Bearer refreshed");
    }
    for (const probe of probes) {
      expect(probe.method).toBe(provider.probe!.method);
      expect(probe.redirect).toBe("manual");
      if (probe === probes[0] || preset !== "figma") expect(probe.headers.get("Authorization")).toBe("Bearer personal");
      if (preset === "notion") expect(probe.headers.get("Notion-Version")).toBe("2022-06-28");
    }
    const auth = { ...owner.auth, personalSession: true };
    expect(await db.listPageApis(auth)).toMatchObject([{ connected: true, provider: preset }]);
    if (preset === "google-workspace") {
      for (const [host, path] of [["www.googleapis.com", "/calendar/v3/calendars"], ["gmail.googleapis.com", "/gmail/v1/users/me/messages"]] as const) {
        expect((await db.planApiCall(auth, { host, path, method: "GET" })).headers.Authorization).toBe("Bearer personal");
      }
      expect(exchanges).toHaveLength(1);
    }
    const revision = (await owner.dashboard()).connections[0]!.revision;
    expect((await owner.manage({ action: "delete", name: preset, revision })).status).toBe(303);
    expect((await create()).status).toBe(303);
    expect(await test()).toMatchObject({ needsUserSignIn: true });
  } finally { restore(); }
});

it.each([
  { preset: "stripe", bundle: "checkout-write", path: "/v1/checkout/sessions", field: "Authorization", value: "Bearer key",
    allowed: { "Idempotency-Key": "unique", "Stripe-Version": "v1" } },
  { preset: "anthropic", bundle: "messages", path: "/v1/messages", field: "x-api-key", value: "key",
    allowed: { "anthropic-beta": "feature" } },
])("forwards only approved $preset headers and refuses probe redirects", async ({ preset, bundle, path, field, value, allowed }) => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const owner = await signIn("service-owner");
    const { api, db, grant } = await owner.createDatabase("Service");
    const created = await owner.manage({ action: "create", name: preset, preset, kind: "header", secret: value });
    expect(created.status).toBe(303);
    const spec = expandPresetBundles(preset, [bundle], { kind: "header" });
    await db.createRecord(owner.auth, "flamingo:apis", spec, { id: "service" });
    await grant(preset, "service");
    const calls: Request[] = [];
    const fallback = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).hostname !== spec.hosts[0]) return fallback(input, init);
      calls.push(request);
      return calls.length === 1 ? Response.redirect("https://example.com/", 302) : Response.json({});
    }) as typeof fetch;
    const probe = await owner.manage({ action: "test", name: preset });
    expect(await probe.json()).toMatchObject({ ok: false, status: 302 });
    const response = await SELF.fetch(api + "/proxy/" + spec.hosts[0] + path, {
      method: "POST", headers: { ...owner.headers, ...Object.fromEntries(Object.entries(allowed)), "X-Private": "secret", "X-HTTP-Method-Override": "DELETE" },
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    const headers = calls[1]!.headers;
    expect(headers.get(field)).toBe(value);
    expect(headers.has("X-Private")).toBe(false);
    expect(headers.has("X-HTTP-Method-Override")).toBe(false);
    if (preset === "anthropic") expect(headers.get("anthropic-version")).toBe("2023-06-01");
    for (const [name, expected] of Object.entries(allowed)) expect(headers.get(name)).toBe(expected);
  } finally { restore(); }
});

it("tests Cloudflare API tokens via serviceProbe and Cloudflare OAuth via PKCE + user probe", async () => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const owner = await signIn("cf-owner", "org_connections_cf");
    const { api, db, grant } = await owner.createDatabase("Ops");
    const token = fakeBouncer.signAccessToken({
      client_id: "flamingo-cli", jti: "cf-1", sub: "cf-owner", org_id: "org_connections_cf",
      roles: ["member"], scope: "org:read connections:manage db:manage data:read data:write",
    });

    const { providers } = await connectionTool(token, "connections_catalog");
    expect(providers).toContainEqual(expect.objectContaining({
      id: "cloudflare", hosts: ["api.cloudflare.com"],
      authModes: expect.arrayContaining(["oauth2", "service"]),
      bundles: expect.arrayContaining([
        expect.objectContaining({ id: "accounts-zones-read" }),
        expect.objectContaining({ id: "workers-read" }),
        expect.objectContaining({ id: "workers-observability" }),
        expect.objectContaining({ id: "d1-query" }),
        expect.objectContaining({ id: "analytics-graphql" }),
      ]),
    }));

    // 1. Service Key (Account API token cfat_...) uses serviceProbe (/client/v4/accounts?per_page=1)
    expect(await connectionTool(token, "connections_manage", {
      name: "cf-ops", action: "create", preset: "cloudflare", authMode: "service", secret: "cfat_test_account_token",
    })).toMatchObject({ status: "applied" });
    const spec = expandPresetBundles("cloudflare", ["workers-read", "analytics-graphql"], { connectionName: "cf-ops", kind: "header" });
    await db.createRecord(owner.auth, "flamingo:apis", spec, { id: "cf-ops" });
    await grant("cf-ops", "cf-ops", true);

    const calls: Request[] = [];
    const fallback = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).hostname === "api.cloudflare.com") {
        calls.push(request);
        if (request.url === "https://api.cloudflare.com/client/v4/accounts?per_page=1") {
          return calls.length === 1
            ? Response.json({ success: true, errors: [], result: [{ id: "acc_1" }] })
            : Response.json({ success: false, errors: [{ code: 10000, message: "Invalid token" }] }, { status: 200 });
        }
        if (request.url === "https://api.cloudflare.com/client/v4/user") {
          return Response.json({ success: true, errors: [], result: { id: "usr_cf_1", email: "ops@example.org" } });
        }
        return Response.json({ success: true, errors: [], result: [] });
      }
      if (request.url === "https://dash.cloudflare.com/oauth2/token") {
        calls.push(request);
        return Response.json({ access_token: "cf-oauth-access", refresh_token: "cf-oauth-refresh", expires_in: 3600, scope: "user:read offline_access workers_scripts:read" });
      }
      return fallback(input, init);
    }) as typeof fetch;

    expect(await connectionTool(token, "connections_manage", { name: "cf-ops", action: "test" })).toMatchObject({
      ok: true, status: 200, latencyMs: expect.any(Number),
    });
    expect(calls[0]!.url).toBe("https://api.cloudflare.com/client/v4/accounts?per_page=1");
    expect(calls[0]!.headers.get("Authorization")).toBe("Bearer cfat_test_account_token");

    // Cloudflare success:false with HTTP 200 is treated as probe failure
    expect(await connectionTool(token, "connections_manage", { name: "cf-ops", action: "test" })).toMatchObject({ ok: false });

    // Proxy workers-read endpoint with automated binding auth
    const plan = await db.planApiCall({ ...owner.auth, bindingId: "OPS" }, {
      host: "api.cloudflare.com", path: "/client/v4/accounts/acc_1/workers/workers", method: "GET", api: "cf-ops",
    });
    expect(plan.headers.Authorization).toBe("Bearer cfat_test_account_token");

    // 2. Cloudflare OAuth 2.0 (Private or standard client) uses PKCE + user:read/offline_access + /client/v4/user probe
    expect((await owner.manage({ action: "create", name: "cf-user", kind: "oauth2", preset: "cloudflare", clientId: "cf-client", secret: "cf-secret" })).status).toBe(303);
    const oauthSpec = expandPresetBundles("cloudflare", ["workers-read"], { connectionName: "cf-user", kind: "oauth2" });
    await db.createRecord(owner.auth, "flamingo:apis", oauthSpec, { id: "cf-user" });
    await grant("cf-user", "cf-user");
    const params = await authorizeAccount(api + "/cf-user/connect", owner.headers);
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("scope")?.split(" ")).toEqual(expect.arrayContaining(["workers_scripts:read", "user:read", "offline_access"]));
    expect((await owner.dashboard()).accounts).toEqual([{ app: "cf-user", label: "ops@example.org" }]);
    expect(await (await owner.manage({ action: "test", name: "cf-user" })).json()).toMatchObject({
      ok: true, status: 200, identity: "ops@example.org",
    });
  } finally { restore(); }
});

it("supports open-standards bearer, basic, multi-header, and custom probePath credentials", async () => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const owner = await signIn("std-owner", "org_connections_std");
    const { db, grant } = await owner.createDatabase("Standard");
    const token = fakeBouncer.signAccessToken({
      client_id: "flamingo-cli", jti: "std-1", sub: "std-owner", org_id: "org_connections_std",
      roles: ["member"], scope: "connections:manage data:write",
    });

    // 1. Bearer + probePath
    expect(await connectionTool(token, "connections_manage", {
      name: "svc-bearer", action: "create",
      registration: { kind: "bearer", host: "bearer.example.org", probePath: "/v1/me" },
      secret: "raw-bearer-tok",
    })).toMatchObject({ status: "applied" });

    // 2. HTTP Basic (RFC 7617 UTF-8 base64) via form submission
    expect((await owner.manage({
      action: "create", name: "svc-basic", kind: "basic", host: "basic.example.org",
      probePath: "/health", basicUsername: "alice", basicPassword: "p:w",
    })).status).toBe(303);

    // 3. Multi-header sealed credentials
    const multiForm = new FormData();
    multiForm.set("uid", owner.uid);
    multiForm.set("action", "create");
    multiForm.set("name", "svc-headers");
    multiForm.set("kind", "headers");
    multiForm.set("hosts", "multi.example.org");
    multiForm.set("probePath", "/status");
    multiForm.append("headerName", "X-API-Key");
    multiForm.append("headerValue", "k_123");
    multiForm.append("headerName", "X-Account-ID");
    multiForm.append("headerValue", "acct_456");
    const multiRes = await SELF.fetch(owner.base + "/connections", {
      method: "POST", headers: { ...owner.headers, Accept: "application/json" }, body: multiForm,
    });
    expect(await multiRes.json()).toEqual({ ok: true });

    for (const [alias, name, host] of [
      ["b", "svc-bearer", "bearer.example.org"],
      ["u", "svc-basic", "basic.example.org"],
      ["m", "svc-headers", "multi.example.org"],
    ] as const) {
      await db.createRecord(owner.auth, "flamingo:apis", {
        hosts: [host], paths: ["/*"], methods: ["GET"], auth: { type: "connection", name },
      }, { id: alias });
      await grant(name, alias, true);
    }

    const auth = { ...owner.auth, bindingId: "WORKER" };
    expect((await db.planApiCall(auth, { host: "bearer.example.org", path: "/items", method: "GET", api: "b" })).headers.Authorization)
      .toBe("Bearer raw-bearer-tok");
    expect((await db.planApiCall(auth, { host: "basic.example.org", path: "/items", method: "GET", api: "u" })).headers.Authorization)
      .toBe("Basic " + btoa("alice:p:w"));
    expect((await db.planApiCall(auth, { host: "multi.example.org", path: "/items", method: "GET", api: "m" })).headers)
      .toMatchObject({ "X-API-Key": "k_123", "X-Account-ID": "acct_456" });

    // Custom probePath hits host-pinned GET endpoint for each connection
    const seen: Array<{ url: string; auth: string | null; key: string | null; acct: string | null }> = [];
    const fallback = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (new URL(req.url).hostname.endsWith(".example.org")) {
        seen.push({
          url: req.url,
          auth: req.headers.get("Authorization"),
          key: req.headers.get("X-API-Key"),
          acct: req.headers.get("X-Account-ID"),
        });
        return Response.json({ ok: true });
      }
      return fallback(input, init);
    }) as typeof fetch;

    expect(await connectionTool(token, "connections_manage", { name: "svc-bearer", action: "test" })).toMatchObject({ ok: true, status: 200 });
    expect(await connectionTool(token, "connections_manage", { name: "svc-basic", action: "test" })).toMatchObject({ ok: true, status: 200 });
    expect(await connectionTool(token, "connections_manage", { name: "svc-headers", action: "test" })).toMatchObject({ ok: true, status: 200 });
    expect(seen).toEqual([
      { url: "https://bearer.example.org/v1/me", auth: "Bearer raw-bearer-tok", key: null, acct: null },
      { url: "https://basic.example.org/health", auth: "Basic " + btoa("alice:p:w"), key: null, acct: null },
      { url: "https://multi.example.org/status", auth: null, key: "k_123", acct: "acct_456" },
    ]);

    // Multi-header rotation rejects mismatched/extra headers
    const rev = (await owner.dashboard()).connections.find(c => c.name === "svc-headers")!.revision;
    expect(await connectionTool(token, "connections_manage", {
      name: "svc-headers", action: "rotate", revision: rev,
      secret: JSON.stringify({ "X-API-Key": "new", "X-Smuggled": "bad" }),
    })).toMatchObject({ error: { code: "INVALID_QUERY" } });
  } finally { restore(); }
});

it("caches and auto-refreshes OAuth 2.0 client_credentials tokens in OrgDO for automated calls", async () => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const owner = await signIn("m2m-owner", "org_connections_m2m");
    const { db, grant } = await owner.createDatabase("Automation");
    const token = fakeBouncer.signAccessToken({
      client_id: "flamingo-cli", jti: "m2m-1", sub: "m2m-owner", org_id: "org_connections_m2m",
      roles: ["member"], scope: "connections:manage data:write",
    });

    expect(await connectionTool(token, "connections_manage", {
      name: "m2m-api", action: "create",
      registration: {
        kind: "oauth2",
        host: "api.partner.example.org",
        clientId: "m2m_client",
        grantType: "client_credentials",
        issuer: "https://auth.partner.example.org",
        tokenUrl: "https://auth.partner.example.org/oauth/token",
        tokenAuthMethod: "client_secret_basic",
        tokenBodyFormat: "json",
        defaultScopes: ["metrics:read"],
        probePath: "/v1/ping",
      },
      secret: "m2m_secret_1",
    })).toMatchObject({ status: "applied" });

    await db.createRecord(owner.auth, "flamingo:apis", {
      hosts: ["api.partner.example.org"], paths: ["/v1/*"], methods: ["GET"],
      auth: { type: "connection", name: "m2m-api", scopes: ["metrics:read"] },
    }, { id: "partner" });
    await grant("m2m-api", "partner", true);

    let tokenCalls = 0;
    let nextExpiry = 3600;
    const tokenRequests: Array<{ auth: string | null; body: string }> = [];
    const fallback = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.url === "https://auth.partner.example.org/oauth/token") {
        tokenCalls++;
        tokenRequests.push({ auth: req.headers.get("Authorization"), body: await req.text() });
        return Response.json({ access_token: `m2m-tok-${tokenCalls}`, expires_in: nextExpiry });
      }
      if (req.url === "https://api.partner.example.org/v1/ping") {
        return Response.json({ ok: true });
      }
      return fallback(input, init);
    }) as typeof fetch;

    // Automated binding call works with zero per-user OAuth dance and caches the token in OrgDO
    const bindingAuth = { ...owner.auth, bindingId: "SYNC" };
    expect((await db.planApiCall(bindingAuth, { host: "api.partner.example.org", path: "/v1/data", method: "GET" })).headers.Authorization)
      .toBe("Bearer m2m-tok-1");
    expect((await db.planApiCall(bindingAuth, { host: "api.partner.example.org", path: "/v1/data", method: "GET" })).headers.Authorization)
      .toBe("Bearer m2m-tok-1");
    expect(tokenCalls).toBe(1);
    expect(tokenRequests[0]!.auth).toBe("Basic " + btoa("m2m_client:m2m_secret_1"));
    expect(JSON.parse(tokenRequests[0]!.body)).toEqual({ grant_type: "client_credentials", scope: "metrics:read" });

    // Maintainer test reuses cached token and probes /v1/ping
    expect(await connectionTool(token, "connections_manage", { name: "m2m-api", action: "test" })).toMatchObject({ ok: true, status: 200 });
    expect(tokenCalls).toBe(1);

    // Rotating the secret invalidates cached token and triggers a fresh exchange with the new secret
    const rev = (await owner.dashboard()).connections.find(c => c.name === "m2m-api")!.revision;
    expect(await connectionTool(token, "connections_manage", {
      name: "m2m-api", action: "rotate", revision: rev, secret: "m2m_secret_2",
    })).toMatchObject({ status: "applied" });
    nextExpiry = 10; // within the 60s refresh margin so the following call auto-refreshes
    expect((await db.planApiCall(bindingAuth, { host: "api.partner.example.org", path: "/v1/data", method: "GET" })).headers.Authorization)
      .toBe("Bearer m2m-tok-2");
    expect(tokenRequests[1]!.auth).toBe("Basic " + btoa("m2m_client:m2m_secret_2"));

    // Expiring token auto-refreshes before expiry
    nextExpiry = 3600;
    expect((await db.planApiCall(bindingAuth, { host: "api.partner.example.org", path: "/v1/data", method: "GET" })).headers.Authorization)
      .toBe("Bearer m2m-tok-3");
    expect(tokenCalls).toBe(3);
  } finally { restore(); }
});

it("discovers OIDC and RFC 8414 metadata safely and rejects SSRF issuers", async () => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const owner = await signIn("disc-owner", "org_connections_disc");
    const guest = await signIn("disc-guest", "org_connections_disc", ["guest"]);
    const token = fakeBouncer.signAccessToken({
      client_id: "flamingo-cli", jti: "disc-1", sub: "disc-owner", org_id: "org_connections_disc",
      roles: ["member"], scope: "connections:manage",
    });

    const fallback = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.url === "https://idp.example.org/.well-known/openid-configuration") {
        return Response.json({
          issuer: "https://idp.example.org",
          authorization_endpoint: "https://idp.example.org/authorize",
          token_endpoint: "https://idp.example.org/oauth/token",
          revocation_endpoint: "https://idp.example.org/oauth/revoke",
          userinfo_endpoint: "https://idp.example.org/userinfo",
          scopes_supported: ["openid", "profile", "email"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        });
      }
      if (req.url === "https://oauth-only.example.org/tenant/.well-known/openid-configuration") {
        return new Response("Not Found", { status: 404 });
      }
      if (req.url === "https://oauth-only.example.org/.well-known/oauth-authorization-server/tenant") {
        return Response.json({
          issuer: "https://oauth-only.example.org/tenant",
          token_endpoint: "https://oauth-only.example.org/tenant/token",
          scopes_supported: ["api:read"],
          grant_types_supported: ["client_credentials"],
        });
      }
      if (req.url === "https://redir.example.org/.well-known/openid-configuration" ||
          req.url === "https://redir.example.org/.well-known/oauth-authorization-server") {
        return Response.redirect("http://169.254.169.254/latest/meta-data/", 302);
      }
      return fallback(input, init);
    }) as typeof fetch;

    // 1. Standard OIDC discovery via MCP
    expect(await connectionTool(token, "connections_manage", {
      action: "discover", issuer: "https://idp.example.org",
    })).toMatchObject({
      issuer: "https://idp.example.org",
      authorizeUrl: "https://idp.example.org/authorize",
      tokenUrl: "https://idp.example.org/oauth/token",
      revocationUrl: "https://idp.example.org/oauth/revoke",
      userInfoUrl: "https://idp.example.org/userinfo",
      scopesSupported: ["openid", "profile", "email"],
      pkceSupported: true,
    });

    // 2. Fallback to RFC 8414 /.well-known/oauth-authorization-server via console POST
    const form = new FormData();
    form.set("uid", owner.uid);
    form.set("action", "discover");
    form.set("issuer", "https://oauth-only.example.org/tenant");
    const discRes = await SELF.fetch(owner.base + "/connections", {
      method: "POST", headers: { ...owner.headers, Accept: "application/json" }, body: form,
    });
    expect(await discRes.json()).toMatchObject({
      issuer: "https://oauth-only.example.org/tenant",
      authorizeUrl: null,
      tokenUrl: "https://oauth-only.example.org/tenant/token",
      scopesSupported: ["api:read"],
      pkceSupported: false,
    });

    // 3. Reject SSRF (private IPs, loopback, .internal, redirects) and guest access
    for (const badIssuer of [
      "https://127.0.0.1",
      "https://169.254.169.254",
      "https://localhost",
      "https://idp.internal",
      "https://idp.example.org:8443",
    ]) {
      expect(await connectionTool(token, "connections_manage", { action: "discover", issuer: badIssuer }))
        .toMatchObject({ error: { code: "INVALID_QUERY" } });
    }
    expect(await connectionTool(token, "connections_manage", { action: "discover", issuer: "https://redir.example.org" }))
      .toMatchObject({ error: { code: "UPSTREAM_UNAVAILABLE" } });
    expect((await guest.manage({ action: "discover", issuer: "https://idp.example.org" })).status).toBe(403);
  } finally { restore(); }
});

it("registers keyless aws_oidc with immutable subject fencing, STS caching, SigV4 signing, host enforcement, and GetCallerIdentity probe", async () => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const owner = await signIn("aws-owner", "org_connections_aws");
    const { api, db, grant } = await owner.createDatabase("AwsOps");
    const token = fakeBouncer.signAccessToken({
      client_id: "flamingo-cli", jti: "aws-1", sub: "aws-owner", org_id: "org_connections_aws",
      roles: ["member"], scope: "org:read connections:manage db:manage data:read data:write",
    });

    const roleArn = "arn:aws:iam::123456789012:role/flamingo-ops-readonly";

    // 1. Keyless creation via MCP requires no static secret and returns pinned OIDC trust policy metadata
    const created1 = await connectionTool(token, "connections_manage", {
      name: "aws-prod",
      action: "create",
      registration: {
        kind: "aws_oidc",
        preset: "aws",
        roleArn,
        region: "us-east-1",
        services: ["s3", "logs"],
        durationSeconds: 900,
      },
    });
    expect(created1).toMatchObject({
      action: "create",
      name: "aws-prod",
      status: "applied",
      awsOidc: {
        issuer: APP_ORIGIN,
        audience: "sts.amazonaws.com",
        subject: expect.stringMatching(new RegExp(`^org:${owner.auth.orgId}:connection:[0-9a-f-]+$`)),
      },
    });

    const dash1 = await owner.dashboard();
    const conn1 = dash1.connections.find(c => c.name === "aws-prod")!;
    expect(conn1.instanceId).toBeTruthy();
    expect(conn1.awsOidc?.subject).toBe(`org:${owner.auth.orgId}:connection:${conn1.instanceId}`);
    const policy1 = JSON.parse(conn1.awsOidc!.trustPolicyJson);
    expect(policy1).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { Federated: "arn:aws:iam::123456789012:oidc-provider/flamingo.test" },
          Action: "sts:AssumeRoleWithWebIdentity",
          Condition: {
            StringEquals: {
              "flamingo.test:aud": "sts.amazonaws.com",
              "flamingo.test:sub": conn1.awsOidc!.subject,
            },
          },
        },
      ],
    });

    // Reject rotating a keyless aws_oidc connection
    expect(await connectionTool(token, "connections_manage", {
      name: "aws-prod", action: "rotate", revision: conn1.revision, secret: "nope",
    })).toMatchObject({ error: { code: "INVALID_QUERY" } });

    // 2. Immutable subject fencing: deleting & recreating "aws-prod" produces a brand-new instanceId & subject
    expect(await connectionTool(token, "connections_manage", {
      name: "aws-prod", action: "delete", revision: conn1.revision,
    })).toMatchObject({ status: "applied" });

    // Recreate via Console form POST (zero secret)
    const recreateForm = new FormData();
    recreateForm.set("uid", owner.uid);
    recreateForm.set("action", "create");
    recreateForm.set("name", "aws-prod");
    recreateForm.set("kind", "aws_oidc");
    recreateForm.set("preset", "aws");
    recreateForm.set("roleArn", roleArn);
    recreateForm.set("region", "us-east-1");
    recreateForm.append("services", "s3");
    recreateForm.append("services", "logs");
    const recreateRes = await SELF.fetch(owner.base + "/connections", {
      method: "POST",
      headers: { ...owner.headers, Accept: "application/json" },
      body: recreateForm,
    });
    expect(await recreateRes.json()).toEqual({ ok: true });

    const conn2 = (await owner.dashboard()).connections.find(c => c.name === "aws-prod")!;
    expect(conn2.instanceId).toBeTruthy();
    expect(conn2.instanceId).not.toBe(conn1.instanceId);
    expect(conn2.awsOidc?.subject).toBe(`org:${owner.auth.orgId}:connection:${conn2.instanceId}`);
    expect(conn2.awsOidc?.subject).not.toBe(conn1.awsOidc?.subject);

    // 3. Cross-service and cross-region database requests are rejected at grant time
    await db.createRecord(owner.auth, "flamingo:apis", {
      hosts: ["ec2.us-east-1.amazonaws.com"], paths: ["/"], methods: ["POST"],
      auth: { type: "connection", name: "aws-prod" },
    }, { id: "bad-ec2" });
    await db.createRecord(owner.auth, "flamingo:apis", {
      hosts: ["s3.eu-west-1.amazonaws.com"], paths: ["/*"], methods: ["GET"],
      auth: { type: "connection", name: "aws-prod" },
    }, { id: "bad-region" });
    const badReqEc2 = (await owner.dashboard()).requests.find(r => r.alias === "bad-ec2")!;
    expect(await connectionTool(token, "connections_manage", {
      action: "grant", name: "aws-prod", revision: conn2.revision,
      databaseId: badReqEc2.db, api: "bad-ec2", generation: badReqEc2.generation, automated: true,
    })).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
    const badReqRegion = (await owner.dashboard()).requests.find(r => r.alias === "bad-region")!;
    expect(await connectionTool(token, "connections_manage", {
      action: "grant", name: "aws-prod", revision: conn2.revision,
      databaseId: badReqRegion.db, api: "bad-region", generation: badReqRegion.generation, automated: true,
    })).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

    // Install & grant valid S3 + CloudWatch Logs endpoints in us-east-1 (including virtual-hosted S3 bucket)
    await db.createRecord(owner.auth, "flamingo:apis", {
      hosts: ["s3.us-east-1.amazonaws.com", "my-ops-bucket.s3.us-east-1.amazonaws.com", "logs.us-east-1.amazonaws.com"],
      paths: ["/*"],
      methods: ["GET", "POST"],
      auth: { type: "connection", name: "aws-prod" },
    }, { id: "aws-ops" });
    await grant("aws-prod", "aws-ops", true);

    // Prepare JWKS verifier from Flamingo's own /.well-known/jwks.json
    const jwks = (await (await SELF.fetch(`${APP_ORIGIN}/.well-known/jwks.json`)).json()) as JSONWebKeySet;
    const jwkSet = createLocalJWKSet(jwks);

    let stsAssumeCalls = 0;
    let stsCallerCalls = 0;
    let nextExpiryOffsetMs = 900_000;
    const capturedAwsCalls: Array<{
      url: string;
      method: string;
      authorization: string | null;
      amzDate: string | null;
      securityToken: string | null;
      contentSha256: string | null;
      amzTarget: string | null;
    }> = [];

    const fallback = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const u = new URL(req.url);
      if (u.hostname === "sts.us-east-1.amazonaws.com") {
        const bodyText = await req.text();
        const form = new URLSearchParams(bodyText);
        const action = form.get("Action");
        if (action === "AssumeRoleWithWebIdentity") {
          stsAssumeCalls++;
          expect(form.get("RoleArn")).toBe(roleArn);
          expect(form.get("DurationSeconds")).toBe("900");
          const jwt = form.get("WebIdentityToken")!;
          const verified = await jwtVerify(jwt, jwkSet, {
            issuer: APP_ORIGIN,
            audience: "sts.amazonaws.com",
            subject: conn2.awsOidc!.subject,
          });
          expect(verified.payload.sub).toBe(conn2.awsOidc!.subject);
          expect(verified.payload.sub).not.toBe(conn1.awsOidc!.subject);
          const expIso = new Date(Date.now() + nextExpiryOffsetMs).toISOString();
          return new Response(
            `<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
              <AssumeRoleWithWebIdentityResult>
                <Credentials>
                  <AccessKeyId>ASIAEXAMPLE${stsAssumeCalls}</AccessKeyId>
                  <SecretAccessKey>secret-key-${stsAssumeCalls}</SecretAccessKey>
                  <SessionToken>session-token-${stsAssumeCalls}</SessionToken>
                  <Expiration>${expIso}</Expiration>
                </Credentials>
                <AssumedRoleUser>
                  <AssumedRoleId>AROAEXAMPLE:flamingo-aws-prod</AssumedRoleId>
                  <Arn>arn:aws:sts::123456789012:assumed-role/flamingo-ops-readonly/flamingo-aws-prod</Arn>
                </AssumedRoleUser>
              </AssumeRoleWithWebIdentityResult>
            </AssumeRoleWithWebIdentityResponse>`,
            { status: 200, headers: { "Content-Type": "text/xml" } },
          );
        }
        if (action === "GetCallerIdentity") {
          stsCallerCalls++;
          expect(req.headers.get("Authorization")).toMatch(
            new RegExp(`^AWS4-HMAC-SHA256 Credential=ASIAEXAMPLE\\d+/\\d{8}/us-east-1/sts/aws4_request, SignedHeaders=`),
          );
          expect(req.headers.get("X-Amz-Security-Token")).toBe(`session-token-${stsAssumeCalls}`);
          expect(req.headers.get("X-Amz-Date")).toMatch(/^\d{8}T\d{6}Z$/);
          return new Response(
            `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
              <GetCallerIdentityResult>
                <UserId>AROAEXAMPLE:flamingo-aws-prod</UserId>
                <Account>123456789012</Account>
                <Arn>arn:aws:sts::123456789012:assumed-role/flamingo-ops-readonly/flamingo-aws-prod</Arn>
              </GetCallerIdentityResult>
            </GetCallerIdentityResponse>`,
            { status: 200, headers: { "Content-Type": "text/xml" } },
          );
        }
      }
      if (u.hostname.endsWith(".amazonaws.com")) {
        capturedAwsCalls.push({
          url: req.url,
          method: req.method,
          authorization: req.headers.get("Authorization"),
          amzDate: req.headers.get("X-Amz-Date"),
          securityToken: req.headers.get("X-Amz-Security-Token"),
          contentSha256: req.headers.get("X-Amz-Content-Sha256"),
          amzTarget: req.headers.get("X-Amz-Target"),
        });
        return Response.json({ ok: true }, { headers: { "x-amzn-requestid": "req-123" } });
      }
      return fallback(input, init);
    }) as typeof fetch;

    // 4. Test probe runs AssumeRoleWithWebIdentity + signed sts:GetCallerIdentity and returns assumed IAM ARN & Account
    const probeRes = await connectionTool(token, "connections_manage", { name: "aws-prod", action: "test" });
    expect(probeRes).toMatchObject({
      ok: true,
      status: 200,
      account: "123456789012",
      arn: "arn:aws:sts::123456789012:assumed-role/flamingo-ops-readonly/flamingo-aws-prod",
      identity: "arn:aws:sts::123456789012:assumed-role/flamingo-ops-readonly/flamingo-aws-prod",
      latencyMs: expect.any(Number),
    });
    expect(JSON.stringify(probeRes)).not.toContain("secret-key-");
    expect(JSON.stringify(probeRes)).not.toContain("session-token-");
    expect(stsAssumeCalls).toBe(1);
    expect(stsCallerCalls).toBe(1);

    // 5. Granted proxy calls reuse cached STS credentials (no second STS call) and sign with SigV4
    const s3Res = await SELF.fetch(api + "/proxy/my-ops-bucket.s3.us-east-1.amazonaws.com/reports/latest.json?list-type=2", {
      method: "GET",
      headers: { ...owner.headers, "X-Amz-Date": "19990101T000000Z", "X-Amz-Security-Token": "spoofed" },
    });
    expect(s3Res.status).toBe(200);
    expect(s3Res.headers.get("x-amzn-requestid")).toBe("req-123");

    const logsRes = await SELF.fetch(api + "/proxy/logs.us-east-1.amazonaws.com/", {
      method: "POST",
      headers: {
        ...owner.headers,
        "Content-Type": "application/x-amz-json-1.1",
        "X-Amz-Target": "Logs_20140328.DescribeLogGroups",
      },
      body: JSON.stringify({ limit: 10 }),
    });
    expect(logsRes.status).toBe(200);
    expect(stsAssumeCalls).toBe(1); // Still cached!

    expect(capturedAwsCalls).toHaveLength(2);
    expect(capturedAwsCalls[0]).toMatchObject({
      url: "https://my-ops-bucket.s3.us-east-1.amazonaws.com/reports/latest.json?list-type=2",
      method: "GET",
      authorization: expect.stringMatching(/^AWS4-HMAC-SHA256 Credential=ASIAEXAMPLE1\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=/),
      securityToken: "session-token-1",
      contentSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    });
    expect(capturedAwsCalls[0]!.amzDate).not.toBe("19990101T000000Z");

    expect(capturedAwsCalls[1]).toMatchObject({
      url: "https://logs.us-east-1.amazonaws.com/",
      method: "POST",
      authorization: expect.stringMatching(/^AWS4-HMAC-SHA256 Credential=ASIAEXAMPLE1\/\d{8}\/us-east-1\/logs\/aws4_request, SignedHeaders=/),
      securityToken: "session-token-1",
      amzTarget: "Logs_20140328.DescribeLogGroups",
    });

    // 6. Suspending clears cached STS tokens; resuming + short-expiry credentials auto-refresh within the 120s margin
    const revBeforeSuspend = (await owner.dashboard()).connections.find(c => c.name === "aws-prod")!.revision;
    expect(await connectionTool(token, "connections_manage", {
      name: "aws-prod", action: "suspend", revision: revBeforeSuspend,
    })).toMatchObject({ status: "applied" });
    const revSuspended = (await owner.dashboard()).connections.find(c => c.name === "aws-prod")!.revision;
    expect(await connectionTool(token, "connections_manage", {
      name: "aws-prod", action: "resume", revision: revSuspended,
    })).toMatchObject({ status: "applied" });

    // Return credentials expiring in 60s (< 120s refresh margin), so the subsequent call auto-refreshes
    nextExpiryOffsetMs = 60_000;
    expect((await SELF.fetch(api + "/proxy/s3.us-east-1.amazonaws.com/check", { headers: owner.headers })).status).toBe(200);
    expect(stsAssumeCalls).toBe(2);
    expect(capturedAwsCalls[2]!.securityToken).toBe("session-token-2");

    nextExpiryOffsetMs = 900_000;
    expect((await SELF.fetch(api + "/proxy/s3.us-east-1.amazonaws.com/check2", { headers: owner.headers })).status).toBe(200);
    expect(stsAssumeCalls).toBe(3);
    expect(capturedAwsCalls[3]!.securityToken).toBe("session-token-3");
  } finally { restore(); }
});

it("applies default 300s TTL when client_credentials omits expires_in and retries once on upstream 401", async () => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const owner = await signIn("m2m-retry-owner", "org_connections_m2m_retry");
    const { api, db, grant } = await owner.createDatabase("M2MRetry");
    const token = fakeBouncer.signAccessToken({
      client_id: "flamingo-cli", jti: "m2m-retry-1", sub: "m2m-retry-owner", org_id: "org_connections_m2m_retry",
      roles: ["member"], scope: "connections:manage data:write",
    });

    expect(await connectionTool(token, "connections_manage", {
      name: "m2m-retry", action: "create",
      registration: {
        kind: "oauth2",
        host: "api.retry.example.org",
        clientId: "retry_client",
        grantType: "client_credentials",
        issuer: "https://auth.retry.example.org",
        tokenUrl: "https://auth.retry.example.org/oauth/token",
      },
      secret: "retry_secret",
    })).toMatchObject({ status: "applied" });

    await db.createRecord(owner.auth, "flamingo:apis", {
      hosts: ["api.retry.example.org"], paths: ["/v1/*"], methods: ["POST"],
      auth: { type: "connection", name: "m2m-retry" },
    }, { id: "retry-api" });
    await grant("m2m-retry", "retry-api", true);

    let tokenMints = 0;
    const upstreamCalls: Array<{ auth: string | null; body: string }> = [];
    let rejectAll = false;
    const fallback = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.url === "https://auth.retry.example.org/oauth/token") {
        tokenMints++;
        // Intentionally omit `expires_in` to verify bounded default 300s TTL caching
        return Response.json({ access_token: `tok-${tokenMints}` });
      }
      if (req.url === "https://api.retry.example.org/v1/sync") {
        const authHeader = req.headers.get("Authorization");
        const bodyText = await req.text();
        upstreamCalls.push({ auth: authHeader, body: bodyText });
        if (rejectAll || authHeader === "Bearer tok-1") {
          return Response.json({ error: "token_revoked" }, { status: 401 });
        }
        return Response.json({ ok: true, echoed: JSON.parse(bodyText) });
      }
      return fallback(input, init);
    }) as typeof fetch;

    // First call mints tok-1 (omitting expires_in), gets 401, invalidates cache, mints tok-2, retries POST once with identical body -> 200
    const payload = JSON.stringify({ batch: "alpha", count: 3 });
    const res1 = await SELF.fetch(api + "/proxy/api.retry.example.org/v1/sync", {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: payload,
    });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ ok: true, echoed: { batch: "alpha", count: 3 } });
    expect(tokenMints).toBe(2);
    expect(upstreamCalls).toEqual([
      { auth: "Bearer tok-1", body: payload },
      { auth: "Bearer tok-2", body: payload },
    ]);

    // Subsequent call reuses cached tok-2 (proving omitted expires_in still caches within 300s TTL)
    const res2 = await SELF.fetch(api + "/proxy/api.retry.example.org/v1/sync", {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: payload,
    });
    expect(res2.status).toBe(200);
    expect(tokenMints).toBe(2);

    // Persistent 401 retries at most once (bounded to 1 retry)
    rejectAll = true;
    const beforeCount = upstreamCalls.length;
    const res3 = await SELF.fetch(api + "/proxy/api.retry.example.org/v1/sync", {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: payload,
    });
    expect(res3.status).toBe(401);
    expect(tokenMints).toBe(3);
    expect(upstreamCalls.length - beforeCount).toBe(2);
  } finally { restore(); }
});

it("enforces read-only AWS operation allowlists on dynamodb-read and ec2-read bundles at proxy time", async () => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const owner = await signIn("aws-ro-owner", "org_connections_aws_ro");
    const { api, db, grant } = await owner.createDatabase("AwsReadOnly");
    const token = fakeBouncer.signAccessToken({
      client_id: "flamingo-cli", jti: "aws-ro-1", sub: "aws-ro-owner", org_id: "org_connections_aws_ro",
      roles: ["member"], scope: "org:read connections:manage db:manage data:read data:write",
    });

    expect(await connectionTool(token, "connections_manage", {
      name: "aws-ro",
      action: "create",
      registration: {
        kind: "aws_oidc",
        preset: "aws",
        roleArn: "arn:aws:iam::123456789012:role/readonly-ops",
        region: "us-east-1",
        services: ["dynamodb", "ec2"],
      },
    })).toMatchObject({ status: "applied" });

    const spec = expandPresetBundles("aws", ["dynamodb-read", "ec2-read"], {
      connectionName: "aws-ro",
      region: "us-east-1",
    });
    await db.createRecord(owner.auth, "flamingo:apis", spec, { id: "aws-read" });
    await grant("aws-ro", "aws-read", true);

    const upstreamOps: string[] = [];
    const fallback = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const u = new URL(req.url);
      if (u.hostname === "sts.us-east-1.amazonaws.com") {
        const expIso = new Date(Date.now() + 900_000).toISOString();
        return new Response(
          `<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
            <AssumeRoleWithWebIdentityResult>
              <Credentials>
                <AccessKeyId>ASIARO1</AccessKeyId>
                <SecretAccessKey>ro-secret</SecretAccessKey>
                <SessionToken>ro-session</SessionToken>
                <Expiration>${expIso}</Expiration>
              </Credentials>
            </AssumeRoleWithWebIdentityResult>
          </AssumeRoleWithWebIdentityResponse>`,
          { status: 200, headers: { "Content-Type": "text/xml" } },
        );
      }
      if (u.hostname === "dynamodb.us-east-1.amazonaws.com") {
        upstreamOps.push(`ddb:${req.headers.get("X-Amz-Target")}`);
        return Response.json({ Item: { id: { S: "1" } } });
      }
      if (u.hostname === "ec2.us-east-1.amazonaws.com") {
        const params = new URLSearchParams(await req.text());
        upstreamOps.push(`ec2:${params.get("Action")}`);
        return new Response("<DescribeInstancesResponse/>", { status: 200, headers: { "Content-Type": "text/xml" } });
      }
      return fallback(input, init);
    }) as typeof fetch;

    // Allowed DynamoDB read target passes
    const ddbOk = await SELF.fetch(api + "/proxy/dynamodb.us-east-1.amazonaws.com/", {
      method: "POST",
      headers: {
        ...owner.headers,
        "Content-Type": "application/x-amz-json-1.0",
        "X-Amz-Target": "DynamoDB_20120810.GetItem",
      },
      body: JSON.stringify({ TableName: "Orders", Key: { id: { S: "1" } } }),
    });
    expect(ddbOk.status).toBe(200);

    // Mutating DynamoDB targets are rejected with FORBIDDEN_SCOPE before reaching AWS
    for (const forbiddenTarget of ["DynamoDB_20120810.DeleteTable", "DynamoDB_20120810.PutItem"]) {
      const ddbBlocked = await SELF.fetch(api + "/proxy/dynamodb.us-east-1.amazonaws.com/", {
        method: "POST",
        headers: {
          ...owner.headers,
          "Content-Type": "application/x-amz-json-1.0",
          "X-Amz-Target": forbiddenTarget,
        },
        body: JSON.stringify({ TableName: "Orders" }),
      });
      expect(ddbBlocked.status).toBe(403);
      expect(await ddbBlocked.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
    }

    // Allowed EC2 Query RPC read action passes
    const ec2Ok = await SELF.fetch(api + "/proxy/ec2.us-east-1.amazonaws.com/", {
      method: "POST",
      headers: {
        ...owner.headers,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "Action=DescribeInstances&Version=2016-11-15",
    });
    expect(ec2Ok.status).toBe(200);

    // Mutating EC2 action is rejected with FORBIDDEN_SCOPE before reaching AWS
    const ec2Blocked = await SELF.fetch(api + "/proxy/ec2.us-east-1.amazonaws.com/", {
      method: "POST",
      headers: {
        ...owner.headers,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "Action=TerminateInstances&InstanceId.1=i-0123456789abcdef0&Version=2016-11-15",
    });
    expect(ec2Blocked.status).toBe(403);
    expect(await ec2Blocked.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

    expect(upstreamOps).toEqual(["ddb:DynamoDB_20120810.GetItem", "ec2:DescribeInstances"]);
  } finally { restore(); }
});
