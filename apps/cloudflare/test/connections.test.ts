import type { ConnectionsDashboard } from "../src/sites/connections.ts";
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";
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
