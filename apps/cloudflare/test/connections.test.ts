import type { ConnectionsDashboard } from "../src/sites/connections.ts";
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { doNames, type AuthContext } from "@flamingo/protocol";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import { env } from "./env.ts";

async function signIn(sub: string) {
  const id_token = fakeBouncer.signIdToken({
    sub, name: sub, org_id: "org_connections", org_name: "Connections", roles: ["member"], permissions: ["db:manage"],
  });
  const cookie = await fakeBouncer.signIn({ id_token });
  const headers = { Cookie: cookie, Origin: APP_ORIGIN, "X-Flamingo-Site": "1" };
  const me = await (await SELF.fetch(APP_ORIGIN + "/auth/me", { headers })).json<{ user: { id: string }; org: { orgId: string } }>();
  const uid = me.user.id;
  const orgId = me.org.orgId;
  const auth: AuthContext = {
    uid, orgId, member: { id: "mem_" + orgId + ":" + uid, roles: ["member"], dbGrants: ["*"] },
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
    expect(legacy.headers.get("Location")).toBe(APP_ORIGIN + "/settings?tab=connections");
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
      if (req.url === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json({ sub: "account1", email: "alice@example.org" });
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
    expect(browser.headers.get("Location")).toContain("/settings?tab=connections#draft=");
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
