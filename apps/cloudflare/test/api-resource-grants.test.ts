import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  doNames,
  expandPresetBundles,
  type ApiAccessContext,
  type ApiResourcesDiscoveryResponse,
  type AuditLogQueryResponse,
  type AuthContext,
  type PageApiStatus,
} from "@flamingo/protocol";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import { env } from "./env.ts";
import { decodeXmlEntities } from "../src/sites/api-resources.ts";

const ALLOW_INVOKE_RULES = `
match /{document=**} {
  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
match /flamingo:apis/{api} {
  allow invoke: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
`;

async function signIn(sub: string, bouncerOrgId: string, roles: string[] = ["member"]) {
  const id_token = fakeBouncer.signIdToken({
    sub,
    name: sub,
    org_id: bouncerOrgId,
    org_name: "Resource Grants Org",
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
    member: { id: "mem_" + orgId + ":" + uid, roles, dbGrants: ["*"] },
    dbRoles: [],
    principalType: "user",
    claims: { name: sub },
    session: null,
    agent: null,
    scopes: ["*"],
    issuer: null,
    personalSession: true,
  };
  const org = env.ORG_DO.getByName(doNames.org(orgId));
  const base = APP_ORIGIN + "/v1/orgs/" + orgId;
  const manage = (fields: Record<string, string>) =>
    SELF.fetch(base + "/connections", {
      headers,
      method: "POST",
      body: new URLSearchParams({ uid, ...fields }),
      redirect: "manual",
    });

  async function createDatabase(name: string) {
    const { id } = await org.createDatabase({ name, ownerId: uid });
    const db = env.DATABASE_DO.getByName(doNames.database(orgId, id));
    await db.rulesApply(auth, { rules: ALLOW_INVOKE_RULES, indexes: [] });
    const api = base + "/dbs/" + id + "/apis";
    return { id, db, api };
  }

  return { headers, org, uid, orgId, auth, base, manage, createDatabase };
}

async function authorizeOAuthAccount(connectUrl: string, headers: Record<string, string>) {
  const formHtml = await (await SELF.fetch(connectUrl, { headers })).text();
  const ticketMatch = /name="ticket" value="([^"]+)"/.exec(formHtml);
  expect(ticketMatch).not.toBeNull();
  const start = await SELF.fetch(connectUrl, {
    method: "POST",
    headers,
    body: new URLSearchParams({ ticket: ticketMatch![1]!, decision: "authorize" }),
  });
  expect(start.status).toBe(200);
  const locMatch = /location\.replace\((".*?")\);/.exec(await start.text());
  expect(locMatch).not.toBeNull();
  const authorize = new URL(JSON.parse(locMatch![1]!));
  const stateCookie = start.headers.get("Set-Cookie")!.split(";")[0]!;
  const callback = await SELF.fetch(
    `${APP_ORIGIN}/oauth/apis/callback?code=test-code&state=${encodeURIComponent(authorize.searchParams.get("state")!)}`,
    { headers: { Cookie: `${headers.Cookie}; ${stateCookie}` } },
  );
  expect(callback.status, await callback.text()).toBe(200);
}

describe("API sub-account resource grants, discovery, and in-place shell approval", () => {
  it("reports accurate grantState across needs_setup, needs_grant, needs_connect, and ready", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("state-admin", "org_resource_states", ["admin"]);
      const { db, api } = await admin.createDatabase("State App");

      const ghSpec = expandPresetBundles("github", ["repos-read"], {
        connectionName: "gh-oauth",
        kind: "oauth2",
      });
      await db.createRecord(admin.auth, "flamingo:apis", { ...ghSpec, name: "GitHub" }, { id: "gh" });

      // 1. No org connection yet -> needs_setup
      const s1Res = await SELF.fetch(`${api}/gh/access`, { headers: admin.headers });
      expect(s1Res.status).toBe(200);
      const s1 = await s1Res.json<ApiAccessContext>();
      expect(s1).toMatchObject({
        apiId: "gh",
        apiName: "GitHub",
        provider: "github",
        providerName: "GitHub",
        connectionName: "gh-oauth",
        grantState: "needs_setup",
        canSetup: true,
        canApprove: false,
        canEditResources: false,
        setupUrl: "/settings/connections?setup=github",
        databaseTitle: "State App",
        resources: [],
      });
      expect(s1.availableResourceTypes.map((r) => r.kind)).toEqual(["repo"]);
      expect(s1.availableResourceTypes[0]?.enforced).toBe(true);

      // List endpoint reflects needs_setup too
      const list1 = await (await SELF.fetch(api, { headers: admin.headers })).json<{ apis: PageApiStatus[] }>();
      expect(list1.apis[0]).toMatchObject({
        id: "gh",
        connectionName: "gh-oauth",
        grantState: "needs_setup",
        needsGrant: true,
        resources: [],
        availableResourceTypes: ["repo"],
      });

      // 2. Create org OAuth connection (not yet granted to DB) -> needs_grant
      const created = await admin.manage({
        action: "create",
        name: "gh-oauth",
        kind: "oauth2",
        preset: "github",
        clientId: "gh-client-id",
        secret: "gh-client-secret",
      });
      expect(created.status).toBe(303);

      const s2 = await (await SELF.fetch(`${api}/gh/access`, { headers: admin.headers })).json<ApiAccessContext>();
      expect(s2).toMatchObject({
        grantState: "needs_grant",
        canSetup: true,
        canApprove: true,
        canEditResources: false,
      });

      // 3. Approve grant in-place -> OAuth viewer not connected yet -> needs_connect
      const approvedRes = await SELF.fetch(`${api}/gh/approve`, {
        method: "POST",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(approvedRes.status).toBe(200);
      const approved = await approvedRes.json<{ ok: boolean; access: ApiAccessContext; status: PageApiStatus }>();
      expect(approved.ok).toBe(true);
      expect(approved.access).toMatchObject({
        grantState: "needs_connect",
        auth: "oauth2",
        tokens: "viewer",
        connected: false,
        canEditResources: true,
      });
      expect(approved.access.connectUrl).toBe(`${api}/gh/connect`);
      expect(approved.status.grantState).toBe("needs_connect");

      // 4. Connect viewer's OAuth account -> ready
      const bouncerFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.url === "https://github.com/login/oauth/access_token") {
          return Response.json({ access_token: "gho_viewer_token", token_type: "bearer", scope: "repo" });
        }
        if (req.url === "https://api.github.com/user") {
          return Response.json({ id: 42, login: "octocat" });
        }
        return bouncerFetch(input, init);
      }) as typeof fetch;

      await authorizeOAuthAccount(`${api}/gh/connect`, admin.headers);

      const s4 = await (await SELF.fetch(`${api}/gh/access`, { headers: admin.headers })).json<ApiAccessContext>();
      expect(s4).toMatchObject({
        grantState: "ready",
        connected: true,
        canEditResources: true,
      });

      const list4 = await (await SELF.fetch(api, { headers: admin.headers })).json<{ apis: PageApiStatus[] }>();
      expect(list4.apis[0]).toMatchObject({
        id: "gh",
        grantState: "ready",
        connected: true,
      });
    } finally {
      restore();
    }
  });

  it("allows org admins to approve in-place while rejecting regular members with 403 FORBIDDEN_SCOPE", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("approve-admin", "org_approve_check", ["admin"]);
      const member = await signIn("approve-member", "org_approve_check", ["member"]);
      const { db, api } = await admin.createDatabase("Approval DB");

      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-svc",
            kind: "bearer",
            preset: "github",
            host: "api.github.com",
            secret: "ghp_org_service_token",
          })
        ).status,
      ).toBe(303);

      const spec = expandPresetBundles("github", ["repos-read"], {
        connectionName: "gh-svc",
        kind: "bearer",
      });
      await db.createRecord(admin.auth, "flamingo:apis", spec, { id: "gh-svc" });

      // Regular member sees canApprove: false and gets 403 FORBIDDEN_SCOPE on POST /approve
      const memberAccess = await (
        await SELF.fetch(`${api}/gh-svc/access`, { headers: member.headers })
      ).json<ApiAccessContext>();
      expect(memberAccess).toMatchObject({
        grantState: "needs_grant",
        canApprove: false,
        canSetup: false,
        canEditResources: false,
      });

      const memberApprove = await SELF.fetch(`${api}/gh-svc/approve`, {
        method: "POST",
        headers: { ...member.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ automation: true }),
      });
      expect(memberApprove.status).toBe(403);
      expect(await memberApprove.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

      // Org admin succeeds and saves initial granted resources atomically
      const adminApprove = await SELF.fetch(`${api}/gh-svc/approve`, {
        method: "POST",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          automation: true,
          resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
        }),
      });
      expect(adminApprove.status).toBe(200);
      const result = await adminApprove.json<{ ok: boolean; access: ApiAccessContext; status: PageApiStatus }>();
      expect(result.ok).toBe(true);
      expect(result.access).toMatchObject({
        grantState: "ready",
        requestedAutomation: true,
        resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
      });
      expect(result.status).toMatchObject({
        grantState: "ready",
        resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
      });
    } finally {
      restore();
    }
  });

  it("notifies org admins in Inbox when POST /apis/:apiId/request-admin is called", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("inbox-admin", "org_req_admin", ["admin"]);
      const member = await signIn("inbox-member", "org_req_admin", ["member"]);
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_req_admin/members", () =>
        Response.json({
          object: "list",
          data: [
            { id: "mem_1", user_sub: "inbox-admin", status: "active", role: { slug: "admin" }, roles: [{ slug: "admin" }], created_at: 1 },
            { id: "mem_2", user_sub: "inbox-member", status: "active", role: { slug: "member" }, roles: [{ slug: "member" }], created_at: 2 },
          ],
        }),
      );
      const { db, api, id: dbId } = await admin.createDatabase("Ops Portal");

      const spec = expandPresetBundles("cloudflare", ["workers-read"], {
        connectionName: "cf-prod",
        kind: "bearer",
      });
      await db.createRecord(admin.auth, "flamingo:apis", spec, { id: "cf-prod" });

      const reqRes = await SELF.fetch(`${api}/cf-prod/request-admin`, {
        method: "POST",
        headers: { ...member.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Need read-only Workers status on our team dashboard." }),
      });
      expect(reqRes.status).toBe(200);
      const body = await reqRes.json<{ ok: boolean; notifiedCount: number }>();
      expect(body.ok).toBe(true);
      expect(body.notifiedCount).toBeGreaterThanOrEqual(1);

      const adminMember = env.MEMBER_DO.getByName(doNames.member(admin.orgId, admin.uid));
      const unread = await adminMember.queryInbox({ filter: "unread" });
      expect(unread.unreadCount).toBeGreaterThanOrEqual(1);
      const ev = unread.events.find((e) => e.kind === "connection.manage" && e.databaseId === dbId);
      expect(ev).toBeDefined();
      expect(ev?.href).toBe("/settings/connections");
      expect(ev?.body).toContain("Need read-only Workers status");
      expect(ev?.details).toMatchObject({ apiId: "cf-prod", connectionName: "cf-prod", providerId: "cloudflare" });
    } finally {
      restore();
    }
  });

  it("discovers static AWS regions, live resources, validates & saves resources, and exposes them in GET /apis", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("res-admin", "org_resource_crud", ["admin"]);
      const { db, api } = await admin.createDatabase("Multi-Provider App");

      // 1. AWS static region discovery (works without external network I/O)
      const awsSpec = expandPresetBundles("aws", ["s3-read"], {
        connectionName: "aws-main",
        kind: "aws_oidc",
        region: "us-east-1",
      });
      await db.createRecord(admin.auth, "flamingo:apis", awsSpec, { id: "aws-s3" });

      const regionsRes = await SELF.fetch(`${api}/aws-s3/resources?kind=region`, {
        headers: admin.headers,
      });
      expect(regionsRes.status).toBe(200);
      const regionsBody = await regionsRes.json<ApiResourcesDiscoveryResponse>();
      expect(regionsBody.kind).toBe("region");
      expect(regionsBody.enforced).toBe(true);
      expect(regionsBody.items.some((r) => r.id === "us-east-1")).toBe(true);
      expect(regionsBody.items.some((r) => r.id === "eu-west-1")).toBe(true);
      expect(regionsBody.selected).toEqual([]);

      // 2. GitHub service connection + live discovery + PUT /resources
      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-res",
            kind: "bearer",
            preset: "github",
            host: "api.github.com",
            secret: "ghp_secret_never_leak",
          })
        ).status,
      ).toBe(303);
      const ghSpec = expandPresetBundles("github", ["repos-read"], {
        connectionName: "gh-res",
        kind: "bearer",
      });
      await db.createRecord(admin.auth, "flamingo:apis", ghSpec, { id: "gh-res" });
      expect(
        (
          await SELF.fetch(`${api}/gh-res/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ automation: true }),
          })
        ).status,
      ).toBe(200);

      // 3. Cloudflare service connection + PUT /resources for cloudflare:account
      expect(
        (
          await admin.manage({
            action: "create",
            name: "cf-res",
            kind: "bearer",
            preset: "cloudflare",
            host: "api.cloudflare.com",
            secret: "cfat_secret_never_leak",
          })
        ).status,
      ).toBe(303);
      const cfSpec = expandPresetBundles("cloudflare", ["workers-read"], {
        connectionName: "cf-res",
        kind: "bearer",
      });
      await db.createRecord(admin.auth, "flamingo:apis", cfSpec, { id: "cf-res" });
      expect(
        (
          await SELF.fetch(`${api}/cf-res/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ automation: true }),
          })
        ).status,
      ).toBe(200);

      // Mock GitHub live repo discovery + verify upstream error never leaks secret
      const fallback = globalThis.fetch;
      let failDiscovery = false;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.url.startsWith("https://api.github.com/user/repos")) {
          expect(req.headers.get("Authorization")).toBe("Bearer ghp_secret_never_leak");
          if (failDiscovery) {
            return new Response("Forbidden token ghp_secret_never_leak", { status: 403 });
          }
          return Response.json([
            { full_name: "semistrict/flamingo", description: "Reactive BaaS" },
            { full_name: "semistrict/other-repo", description: "Other" },
          ]);
        }
        return fallback(input, init);
      }) as typeof fetch;

      const ghDisc = await (
        await SELF.fetch(`${api}/gh-res/resources?kind=repo`, { headers: admin.headers })
      ).json<{ items: Array<{ id: string; label: string; subtitle?: string }>; error?: string }>();
      expect(ghDisc.error).toBeUndefined();
      expect(ghDisc.items).toEqual([
        { id: "semistrict/flamingo", label: "semistrict/flamingo", subtitle: "Reactive BaaS" },
        { id: "semistrict/other-repo", label: "semistrict/other-repo", subtitle: "Other" },
      ]);

      failDiscovery = true;
      const ghErrText = await (await SELF.fetch(`${api}/gh-res/resources?kind=repo`, { headers: admin.headers })).text();
      expect(ghErrText).not.toContain("ghp_secret_never_leak");
      expect(JSON.parse(ghErrText)).toMatchObject({ items: [], error: expect.stringContaining("403") });
      failDiscovery = false;

      // Reject invalid resource ID (path traversal)
      const invalidPut = await SELF.fetch(`${api}/gh-res/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "repo",
          resources: [{ kind: "repo", id: "../evil/repo", label: "Evil" }],
        }),
      });
      expect(invalidPut.status).toBe(400);
      expect(await invalidPut.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });

      // Save valid github:repo resource
      const saveGh = await SELF.fetch(`${api}/gh-res/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "repo",
          resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
        }),
      });
      expect(saveGh.status).toBe(200);
      expect(await saveGh.json()).toMatchObject({
        ok: true,
        resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
      });

      // Save valid cloudflare:account resource (32 hex chars)
      const cfAccountId = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
      const saveCf = await SELF.fetch(`${api}/cf-res/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "account",
          resources: [{ kind: "account", id: cfAccountId, label: "Production Account" }],
        }),
      });
      expect(saveCf.status).toBe(200);
      expect(await saveCf.json()).toMatchObject({
        ok: true,
        resources: [{ kind: "account", id: cfAccountId, label: "Production Account" }],
      });

      // Verify GET /apis exposes saved resources on PageApiStatus
      const list = await (await SELF.fetch(api, { headers: admin.headers })).json<{ apis: PageApiStatus[] }>();
      const ghStatus = list.apis.find((a) => a.id === "gh-res");
      const cfStatus = list.apis.find((a) => a.id === "cf-res");
      expect(ghStatus?.resources).toEqual([
        { kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" },
      ]);
      expect(cfStatus?.resources).toEqual([
        { kind: "account", id: cfAccountId, label: "Production Account" },
      ]);
    } finally {
      restore();
    }
  });

  it("enforces granted resource constraints server-side in proxy and planApiCall", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("enforce-admin", "org_resource_enforce", ["admin"]);
      const { db, api } = await admin.createDatabase("Repo Pulse");

      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-enforced",
            kind: "bearer",
            preset: "github",
            host: "api.github.com",
            secret: "ghp_enforced_token",
          })
        ).status,
      ).toBe(303);

      // Install GitHub API allowing /repos/*/*/* and /repos/*/* so resource constraints do the narrowing
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          hosts: ["api.github.com"],
          paths: ["/repos/*/*/*", "/repos/*/*"],
          methods: ["GET"],
          auth: { type: "connection", name: "gh-enforced", scopes: [], tools: [] },
        },
        { id: "github" },
      );

      // Approve with NO resources first -> backwards compatible, any allowed repo path works
      expect(
        (
          await SELF.fetch(`${api}/github/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ automation: true }),
          })
        ).status,
      ).toBe(200);

      const upstreamHits: string[] = [];
      const fallback = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (new URL(req.url).hostname === "api.github.com") {
          upstreamHits.push(new URL(req.url).pathname);
          return Response.json({ ok: true, path: new URL(req.url).pathname });
        }
        return fallback(input, init);
      }) as typeof fetch;

      const beforeNarrow = await SELF.fetch(`${api}/proxy/api.github.com/repos/semistrict/other-repo/pulls`, {
        headers: admin.headers,
      });
      expect(beforeNarrow.status).toBe(200);
      expect(upstreamHits).toEqual(["/repos/semistrict/other-repo/pulls"]);
      upstreamHits.length = 0;

      // Narrow grant to ONLY semistrict/flamingo
      expect(
        (
          await SELF.fetch(`${api}/github/resources`, {
            method: "PUT",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              kind: "repo",
              resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
            }),
          })
        ).status,
      ).toBe(200);

      // Allowed repo passes through to upstream
      const allowed = await SELF.fetch(`${api}/proxy/api.github.com/repos/semistrict/flamingo/pulls`, {
        headers: admin.headers,
      });
      expect(allowed.status).toBe(200);
      expect(upstreamHits).toEqual(["/repos/semistrict/flamingo/pulls"]);
      upstreamHits.length = 0;

      // Disallowed repo is blocked with 403 FORBIDDEN_SCOPE before reaching upstream
      const disallowed = await SELF.fetch(`${api}/proxy/api.github.com/repos/semistrict/other-repo/pulls`, {
        headers: admin.headers,
      });
      expect(disallowed.status).toBe(403);
      expect(await disallowed.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      expect(upstreamHits).toEqual([]);

      // Traversal attempts (literal .. and percent-encoded %2e%2e) are rejected with 403 FORBIDDEN_SCOPE
      for (const badPath of [
        "/repos/semistrict/flamingo/../other",
        "/repos/semistrict/flamingo/%2e%2e/other",
      ]) {
        const res = await SELF.fetch(`${api}/proxy/api.github.com${badPath}`, {
          headers: admin.headers,
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      }
      expect(upstreamHits).toEqual([]);

      // Server-side binding path (planApiCall) enforces the exact same resource check
      let planErr: unknown = null;
      try {
        await db.planApiCall({ ...admin.auth, bindingId: "SYNC" }, {
          host: "api.github.com",
          path: "/repos/semistrict/other-repo/pulls",
          method: "GET",
          api: "github",
        });
      } catch (err) {
        planErr = err;
      }
      expect(planErr).toBeInstanceOf(Error);
      expect(String(planErr)).toContain("FORBIDDEN_SCOPE");

      const bindingPlan = await db.planApiCall({ ...admin.auth, bindingId: "SYNC" }, {
        host: "api.github.com",
        path: "/repos/semistrict/flamingo/pulls",
        method: "GET",
        api: "github",
      });
      expect(bindingPlan.headers.Authorization).toBe("Bearer ghp_enforced_token");
      expect(bindingPlan.resources).toEqual([
        { kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" },
      ]);
    } finally {
      restore();
    }
  });

  it("blocks X-Flamingo-Shared-View from browsing resources or mutating grants", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("shared-view-admin", "org_shared_view_block", ["admin"]);
      const { db, api } = await admin.createDatabase("Shared View DB");

      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-sv",
            kind: "bearer",
            preset: "github",
            host: "api.github.com",
            secret: "ghp_sv_token",
          })
        ).status,
      ).toBe(303);

      const ghSpec = expandPresetBundles("github", ["repos-read"], {
        connectionName: "gh-sv",
        kind: "bearer",
      });
      await db.createRecord(admin.auth, "flamingo:apis", ghSpec, { id: "gh-sv" });
      await SELF.fetch(`${api}/gh-sv/approve`, {
        method: "POST",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ automation: true }),
      });

      const sharedViewHeaders = { ...admin.headers, "X-Flamingo-Shared-View": "1" };

      // GET /access under shared view reports read-only capabilities
      const access = await (
        await SELF.fetch(`${api}/gh-sv/access`, { headers: sharedViewHeaders })
      ).json<ApiAccessContext>();
      expect(access.canSetup).toBe(false);
      expect(access.canApprove).toBe(false);
      expect(access.canEditResources).toBe(false);

      // GET /resources discovery is blocked
      const discoverRes = await SELF.fetch(`${api}/gh-sv/resources?kind=repo`, {
        headers: sharedViewHeaders,
      });
      expect(discoverRes.status).toBe(403);
      expect(await discoverRes.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

      // PUT /resources mutation is blocked
      const putRes = await SELF.fetch(`${api}/gh-sv/resources`, {
        method: "PUT",
        headers: { ...sharedViewHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "repo",
          resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
        }),
      });
      expect(putRes.status).toBe(403);
      expect(await putRes.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

      // POST /approve and POST /request-admin are blocked
      const approveRes = await SELF.fetch(`${api}/gh-sv/approve`, {
        method: "POST",
        headers: { ...sharedViewHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(approveRes.status).toBe(403);

      const reqAdminRes = await SELF.fetch(`${api}/gh-sv/request-admin`, {
        method: "POST",
        headers: { ...sharedViewHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Blocked" }),
      });
      expect(reqAdminRes.status).toBe(403);
    } finally {
      restore();
    }
  });

  it("isolates per-viewer OAuth resource selections across members in the same database", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("oauth-res-admin", "org_viewer_resources", ["admin"]);
      const alice = await signIn("oauth-res-alice", "org_viewer_resources", ["member"]);
      const bob = await signIn("oauth-res-bob", "org_viewer_resources", ["member"]);
      const { db, api } = await admin.createDatabase("Shared Repo App");

      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-viewer",
            kind: "oauth2",
            preset: "github",
            clientId: "gh-cid",
            secret: "gh-csec",
          })
        ).status,
      ).toBe(303);

      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          hosts: ["api.github.com"],
          paths: ["/repos/*/*/*"],
          methods: ["GET"],
          auth: { type: "connection", name: "gh-viewer", scopes: ["repo"], tools: [] },
        },
        { id: "gh-viewer" },
      );

      expect(
        (
          await SELF.fetch(`${api}/gh-viewer/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(200);

      const fallback = globalThis.fetch;
      let tokenCounter = 0;
      const proxyCalls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.url === "https://github.com/login/oauth/access_token") {
          tokenCounter += 1;
          return Response.json({ access_token: `gho_user_${tokenCounter}`, token_type: "bearer", scope: "repo" });
        }
        if (req.url === "https://api.github.com/user") {
          const authHeader = req.headers.get("Authorization");
          return Response.json({ id: authHeader === "Bearer gho_user_1" ? 101 : 102, login: authHeader });
        }
        if (new URL(req.url).hostname === "api.github.com") {
          proxyCalls.push(`${req.headers.get("Authorization")}:${new URL(req.url).pathname}`);
          return Response.json({ ok: true });
        }
        return fallback(input, init);
      }) as typeof fetch;

      await authorizeOAuthAccount(`${api}/gh-viewer/connect`, alice.headers);
      await authorizeOAuthAccount(`${api}/gh-viewer/connect`, bob.headers);

      // Alice narrows her own viewer selection to semistrict/flamingo
      const aliceSave = await SELF.fetch(`${api}/gh-viewer/resources`, {
        method: "PUT",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "repo",
          resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
        }),
      });
      expect(aliceSave.status).toBe(200);

      // Bob sees empty viewer resources; Alice sees semistrict/flamingo
      const bobAccess = await (
        await SELF.fetch(`${api}/gh-viewer/access`, { headers: bob.headers })
      ).json<ApiAccessContext>();
      expect(bobAccess.resources).toEqual([]);
      expect(bobAccess.canEditResources).toBe(true);

      // Alice is blocked from other-repo; Bob is not constrained by Alice's selection
      const aliceBlocked = await SELF.fetch(`${api}/proxy/api.github.com/repos/semistrict/other-repo/pulls`, {
        headers: alice.headers,
      });
      expect(aliceBlocked.status).toBe(403);

      const bobAllowed = await SELF.fetch(`${api}/proxy/api.github.com/repos/semistrict/other-repo/pulls`, {
        headers: bob.headers,
      });
      expect(bobAllowed.status).toBe(200);
      expect(proxyCalls).toEqual(["Bearer gho_user_2:/repos/semistrict/other-repo/pulls"]);
    } finally {
      restore();
    }
  });

  it("enforces org ceiling intersection and rejects widening viewer PUT /resources (H1)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("ceiling-admin", "org_ceiling_h1", ["admin"]);
      const alice = await signIn("ceiling-alice", "org_ceiling_h1", ["member"]);
      const { db, api } = await admin.createDatabase("Ceiling App");

      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-ceiling",
            kind: "oauth2",
            preset: "github",
            clientId: "gh-cid",
            secret: "gh-csec",
          })
        ).status,
      ).toBe(303);

      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          hosts: ["api.github.com"],
          paths: ["/repos/*/*/*"],
          methods: ["GET"],
          auth: { type: "connection", name: "gh-ceiling", scopes: ["repo"], tools: [] },
        },
        { id: "gh-ceiling" },
      );

      // Admin approves with org-level ceiling of two repos
      const approveRes = await SELF.fetch(`${api}/gh-ceiling/approve`, {
        method: "POST",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          resources: [
            { kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" },
            { kind: "repo", id: "semistrict/bouncer", label: "semistrict/bouncer" },
          ],
        }),
      });
      expect(approveRes.status).toBe(200);

      const fallback = globalThis.fetch;
      const upstreamPaths: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.url === "https://github.com/login/oauth/access_token") {
          return Response.json({ access_token: "gho_alice_ceiling", token_type: "bearer", scope: "repo" });
        }
        if (req.url === "https://api.github.com/user") {
          return Response.json({ id: 701, login: "alice-ceiling" });
        }
        if (new URL(req.url).hostname === "api.github.com") {
          upstreamPaths.push(new URL(req.url).pathname);
          return Response.json({ ok: true });
        }
        return fallback(input, init);
      }) as typeof fetch;

      await authorizeOAuthAccount(`${api}/gh-ceiling/connect`, alice.headers);

      // Viewer cannot widen past org ceiling -> 403 FORBIDDEN_SCOPE
      const widenRes = await SELF.fetch(`${api}/gh-ceiling/resources`, {
        method: "PUT",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "repo",
          resources: [{ kind: "repo", id: "evil/outside-repo", label: "evil/outside-repo" }],
        }),
      });
      expect(widenRes.status).toBe(403);
      expect(await widenRes.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

      // Empty array without clear: true is rejected by ApiResourcesPutBodySchema
      const emptyRes = await SELF.fetch(`${api}/gh-ceiling/resources`, {
        method: "PUT",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "repo", resources: [] }),
      });
      expect(emptyRes.status).toBe(400);

      // Viewer can narrow within org ceiling to a subset
      const narrowRes = await SELF.fetch(`${api}/gh-ceiling/resources`, {
        method: "PUT",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "repo",
          resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
        }),
      });
      expect(narrowRes.status).toBe(200);
      expect(await narrowRes.json()).toMatchObject({
        ok: true,
        resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
      });

      // Narrowed viewer can access semistrict/flamingo, blocked from semistrict/bouncer & outside-repo
      expect(
        (await SELF.fetch(`${api}/proxy/api.github.com/repos/semistrict/flamingo/pulls`, { headers: alice.headers })).status,
      ).toBe(200);
      expect(
        (await SELF.fetch(`${api}/proxy/api.github.com/repos/semistrict/bouncer/pulls`, { headers: alice.headers })).status,
      ).toBe(403);
      expect(
        (await SELF.fetch(`${api}/proxy/api.github.com/repos/evil/outside-repo/pulls`, { headers: alice.headers })).status,
      ).toBe(403);
      expect(upstreamPaths).toEqual(["/repos/semistrict/flamingo/pulls"]);

      // Viewer clearing their narrowing with { kind, clear: true } falls back to the org ceiling (never unrestricted!)
      const clearRes = await SELF.fetch(`${api}/gh-ceiling/resources`, {
        method: "PUT",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "repo", clear: true }),
      });
      expect(clearRes.status).toBe(200);
      expect(await clearRes.json()).toMatchObject({
        ok: true,
        resources: [
          { kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" },
          { kind: "repo", id: "semistrict/bouncer", label: "semistrict/bouncer" },
        ],
      });

      // After clearing viewer narrowing, org ceiling still permits bouncer and blocks outside-repo
      expect(
        (await SELF.fetch(`${api}/proxy/api.github.com/repos/semistrict/bouncer/pulls`, { headers: alice.headers })).status,
      ).toBe(200);
      expect(
        (await SELF.fetch(`${api}/proxy/api.github.com/repos/evil/outside-repo/pulls`, { headers: alice.headers })).status,
      ).toBe(403);
    } finally {
      restore();
    }
  });

  it("blocks /client/v4/graphql under a Cloudflare account-scoped grant (H2)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("cf-gql-admin", "org_cf_gql_h2", ["admin"]);
      const { db, api } = await admin.createDatabase("CF Analytics");

      expect(
        (
          await admin.manage({
            action: "create",
            name: "cf-gql",
            kind: "bearer",
            preset: "cloudflare",
            host: "api.cloudflare.com",
            secret: "cfat_gql_token",
          })
        ).status,
      ).toBe(303);

      const cfAccountId = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          hosts: ["api.cloudflare.com"],
          paths: ["/client/v4/accounts/*/workers/scripts/*", "/client/v4/graphql"],
          methods: ["GET", "POST"],
          auth: { type: "connection", name: "cf-gql", scopes: [], tools: [] },
        },
        { id: "cf-gql" },
      );

      expect(
        (
          await SELF.fetch(`${api}/cf-gql/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              automation: true,
              resources: [{ kind: "account", id: cfAccountId, label: "Prod Account" }],
            }),
          })
        ).status,
      ).toBe(200);

      const fallback = globalThis.fetch;
      const upstreamHits: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (new URL(req.url).hostname === "api.cloudflare.com") {
          upstreamHits.push(new URL(req.url).pathname);
          return Response.json({ success: true, result: {} });
        }
        return fallback(input, init);
      }) as typeof fetch;

      // Granted account endpoint succeeds
      const okRes = await SELF.fetch(
        `${api}/proxy/api.cloudflare.com/client/v4/accounts/${cfAccountId}/workers/scripts/my-worker`,
        { headers: admin.headers },
      );
      expect(okRes.status).toBe(200);
      expect(upstreamHits).toEqual([`/client/v4/accounts/${cfAccountId}/workers/scripts/my-worker`]);
      upstreamHits.length = 0;

      // GraphQL endpoint is blocked with 403 FORBIDDEN_SCOPE under account-scoped grant
      const gqlRes = await SELF.fetch(`${api}/proxy/api.cloudflare.com/client/v4/graphql`, {
        method: "POST",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ query: "{ viewer { accounts { accountTag } } }" }),
      });
      expect(gqlRes.status).toBe(403);
      expect(await gqlRes.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      expect(upstreamHits).toEqual([]);
    } finally {
      restore();
    }
  });

  it("scopes Google Calendar grants to Calendar paths while allowing Gmail (M3)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("gws-admin", "org_gws_m3", ["admin"]);
      const { db, api } = await admin.createDatabase("Workspace App");

      expect(
        (
          await admin.manage({
            action: "create",
            name: "gws-oauth",
            kind: "oauth2",
            preset: "google-workspace",
            clientId: "gws-cid",
            secret: "gws-csec",
          })
        ).status,
      ).toBe(303);

      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          hosts: ["www.googleapis.com", "gmail.googleapis.com"],
          paths: ["/calendar/v3/calendars/*/events", "/gmail/v1/users/me/messages"],
          methods: ["GET"],
          auth: {
            type: "connection",
            name: "gws-oauth",
            scopes: [
              "https://www.googleapis.com/auth/calendar.readonly",
              "https://www.googleapis.com/auth/gmail.readonly",
            ],
            tools: [],
          },
        },
        { id: "gws" },
      );

      expect(
        (
          await SELF.fetch(`${api}/gws/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              resources: [{ kind: "calendar", id: "team@group.calendar.google.com", label: "Team Calendar" }],
            }),
          })
        ).status,
      ).toBe(200);

      const fallback = globalThis.fetch;
      const upstreamUrls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.url === "https://oauth2.googleapis.com/token") {
          return Response.json({
            access_token: "ya29_gws_token",
            token_type: "Bearer",
            expires_in: 3600,
            scope:
              "openid email https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/gmail.readonly",
          });
        }
        if (req.url === "https://www.googleapis.com/oauth2/v3/userinfo") {
          return Response.json({ sub: "gws-sub-1", email: "admin@example.com" });
        }
        const host = new URL(req.url).hostname;
        if (host === "www.googleapis.com" || host === "gmail.googleapis.com") {
          upstreamUrls.push(req.url);
          return Response.json({ ok: true });
        }
        return fallback(input, init);
      }) as typeof fetch;

      await authorizeOAuthAccount(`${api}/gws/connect`, admin.headers);

      // Granted calendar succeeds
      const okCal = await SELF.fetch(
        `${api}/proxy/www.googleapis.com/calendar/v3/calendars/team@group.calendar.google.com/events`,
        { headers: admin.headers },
      );
      expect(okCal.status).toBe(200);

      // Different calendar is blocked with 403 FORBIDDEN_SCOPE
      const otherCal = await SELF.fetch(
        `${api}/proxy/www.googleapis.com/calendar/v3/calendars/private@group.calendar.google.com/events`,
        { headers: admin.headers },
      );
      expect(otherCal.status).toBe(403);
      expect(await otherCal.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

      // Gmail host is NOT blocked by the calendar grant
      const okGmail = await SELF.fetch(`${api}/proxy/gmail.googleapis.com/gmail/v1/users/me/messages`, {
        headers: admin.headers,
      });
      expect(okGmail.status).toBe(200);
      expect(upstreamUrls).toEqual([
        "https://www.googleapis.com/calendar/v3/calendars/team@group.calendar.google.com/events",
        "https://gmail.googleapis.com/gmail/v1/users/me/messages",
      ]);
    } finally {
      restore();
    }
  });

  it("preserves grant_key and automated flag when re-approving with unchanged policy (M5)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("preserve-admin", "org_preserve_m5", ["admin"]);
      const { db, api } = await admin.createDatabase("Preserve Grant DB");

      // 1. Service connection: automated: true is preserved when omitted on re-approve, and grant_key is preserved
      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-preserve-svc",
            kind: "bearer",
            preset: "github",
            host: "api.github.com",
            secret: "ghp_preserve_svc",
          })
        ).status,
      ).toBe(303);
      const svcSpec = expandPresetBundles("github", ["repos-read"], {
        connectionName: "gh-preserve-svc",
        kind: "bearer",
      });
      await db.createRecord(admin.auth, "flamingo:apis", svcSpec, { id: "gh-svc" });

      const firstApprove = await SELF.fetch(`${api}/gh-svc/approve`, {
        method: "POST",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ automation: true }),
      });
      expect(firstApprove.status).toBe(200);
      const beforeList = await admin.org.listConnections(admin.auth);
      const beforeSvcGrant = beforeList.find((c) => c.name === "gh-preserve-svc")!.grants[0]!;
      expect(beforeSvcGrant.automated).toBe(1);

      // Re-approve with updated resources and NO automation field -> preserves grant_key & automated: true
      const secondApprove = await SELF.fetch(`${api}/gh-svc/approve`, {
        method: "POST",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
        }),
      });
      expect(secondApprove.status).toBe(200);
      const secondBody = await secondApprove.json<{ ok: boolean; access: ApiAccessContext }>();
      expect(secondBody.access.requestedAutomation).toBe(true);

      const afterList = await admin.org.listConnections(admin.auth);
      const afterSvcGrant = afterList.find((c) => c.name === "gh-preserve-svc")!.grants[0]!;
      expect(afterSvcGrant.grant_key).toBe(beforeSvcGrant.grant_key);
      expect(afterSvcGrant.automated).toBe(1);

      // 2. OAuth connection: re-approving with unchanged policy keeps connected viewers connected
      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-preserve-oauth",
            kind: "oauth2",
            preset: "github",
            clientId: "gh-cid",
            secret: "gh-csec",
          })
        ).status,
      ).toBe(303);
      const oauthSpec = expandPresetBundles("github", ["repos-read"], {
        connectionName: "gh-preserve-oauth",
        kind: "oauth2",
      });
      await db.createRecord(admin.auth, "flamingo:apis", oauthSpec, { id: "gh-oauth" });

      expect(
        (
          await SELF.fetch(`${api}/gh-oauth/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(200);

      const fallback = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.url === "https://github.com/login/oauth/access_token") {
          return Response.json({ access_token: "gho_preserve_oauth", token_type: "bearer", scope: "repo" });
        }
        if (req.url === "https://api.github.com/user") {
          return Response.json({ id: 505, login: "preserve-user" });
        }
        return fallback(input, init);
      }) as typeof fetch;

      await authorizeOAuthAccount(`${api}/gh-oauth/connect`, admin.headers);
      const oauthBefore = (await admin.org.listConnections(admin.auth)).find((c) => c.name === "gh-preserve-oauth")!.grants[0]!;

      const reapproveOauth = await SELF.fetch(`${api}/gh-oauth/approve`, {
        method: "POST",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
        }),
      });
      expect(reapproveOauth.status).toBe(200);
      const reapproveOauthBody = await reapproveOauth.json<{ ok: boolean; access: ApiAccessContext }>();
      expect(reapproveOauthBody.access.connected).toBe(true);
      expect(reapproveOauthBody.access.grantState).toBe("ready");

      const oauthAfter = (await admin.org.listConnections(admin.auth)).find((c) => c.name === "gh-preserve-oauth")!.grants[0]!;
      expect(oauthAfter.grant_key).toBe(oauthBefore.grant_key);
    } finally {
      restore();
    }
  });

  it("throttles repeated POST /request-admin within cooldown without duplicating audit rows (M7)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("throttle-admin", "org_throttle_m7", ["admin"]);
      const member = await signIn("throttle-member", "org_throttle_m7", ["member"]);
      let bouncerMemberCalls = 0;
      fakeBouncer.onApi("GET", "/api/v1/orgs/org_throttle_m7/members", () => {
        bouncerMemberCalls += 1;
        return Response.json({
          object: "list",
          data: [
            { id: "mem_1", user_sub: "throttle-admin", status: "active", role: { slug: "admin" }, roles: [{ slug: "admin" }], created_at: 1 },
            { id: "mem_2", user_sub: "throttle-member", status: "active", role: { slug: "member" }, roles: [{ slug: "member" }], created_at: 2 },
          ],
        });
      });

      const { db, api } = await admin.createDatabase("Throttle Portal");
      const spec = expandPresetBundles("cloudflare", ["workers-read"], {
        connectionName: "cf-throttle",
        kind: "bearer",
      });
      await db.createRecord(admin.auth, "flamingo:apis", spec, { id: "cf-throttle" });

      // First request succeeds, calls Bouncer once, notifies admin, writes 1 audit row
      const firstRes = await SELF.fetch(`${api}/cf-throttle/request-admin`, {
        method: "POST",
        headers: { ...member.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Initial request" }),
      });
      expect(firstRes.status).toBe(200);
      expect(await firstRes.json()).toEqual({ ok: true, notifiedCount: 1 });
      expect(bouncerMemberCalls).toBe(1);

      const auditAfterFirst = (await admin.org.queryAuditLog({
        action: "connection.manage",
      })) as unknown as AuditLogQueryResponse;
      const firstRequestEntries = auditAfterFirst.entries.filter(
        (e) => (e.details as Record<string, unknown> | null)?.action === "request_access",
      );
      expect(firstRequestEntries).toHaveLength(1);

      // Immediate second request is throttled without calling Bouncer or adding audit entries
      const secondRes = await SELF.fetch(`${api}/cf-throttle/request-admin`, {
        method: "POST",
        headers: { ...member.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Spam retry" }),
      });
      expect(secondRes.status).toBe(200);
      expect(await secondRes.json()).toEqual({ ok: true, notifiedCount: 0, rateLimited: true });
      expect(bouncerMemberCalls).toBe(1);

      const auditAfterSecond = (await admin.org.queryAuditLog({
        action: "connection.manage",
      })) as unknown as AuditLogQueryResponse;
      const secondRequestEntries = auditAfterSecond.entries.filter(
        (e) => (e.details as Record<string, unknown> | null)?.action === "request_access",
      );
      expect(secondRequestEntries).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("discovers Notion databases and Linear teams via POST JSON/GraphQL and enforces Notion database grants server-side", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("post-disc-admin", "org_post_discovery", ["admin"]);
      const { db, api } = await admin.createDatabase("Product Hub");

      // 1. Create Notion and Linear service connections
      expect(
        (
          await admin.manage({
            action: "create",
            name: "notion-svc",
            kind: "bearer",
            preset: "notion",
            host: "api.notion.com",
            secret: "ntn_secret_never_leak",
          })
        ).status,
      ).toBe(303);

      expect(
        (
          await admin.manage({
            action: "create",
            name: "linear-svc",
            kind: "header",
            preset: "linear",
            host: "api.linear.app",
            field: "Authorization",
            secret: "lin_api_never_leak",
          })
        ).status,
      ).toBe(303);

      const notionSpec = expandPresetBundles("notion", ["databases", "pages-read"], {
        connectionName: "notion-svc",
        kind: "bearer",
      });
      await db.createRecord(admin.auth, "flamingo:apis", { ...notionSpec, name: "Notion" }, { id: "notion" });

      const linearSpec = expandPresetBundles("linear", ["read"], {
        connectionName: "linear-svc",
        kind: "header",
      });
      await db.createRecord(admin.auth, "flamingo:apis", { ...linearSpec, name: "Linear" }, { id: "linear" });

      expect(
        (
          await SELF.fetch(`${api}/notion/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ automation: true }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await SELF.fetch(`${api}/linear/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ automation: true }),
          })
        ).status,
      ).toBe(200);

      const dbAllowed = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
      const dbAllowedCompact = "a1b2c3d4e5f67890abcdef1234567890";
      const dbUntitled = "11111111-2222-3333-4444-555555555555";
      const dbBlocked = "99999999-8888-7777-6666-555555555555";
      const teamEng = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

      const upstreamHits: string[] = [];
      let failLinearGraphql = false;
      const fallback = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const target = new URL(req.url);

        if (target.hostname === "api.notion.com" && target.pathname === "/v1/search") {
          expect(req.method).toBe("POST");
          expect(req.headers.get("Authorization")).toBe("Bearer ntn_secret_never_leak");
          expect(req.headers.get("Content-Type")).toContain("application/json");
          expect(req.headers.get("Notion-Version")).toBe("2022-06-28");
          expect(await req.json()).toEqual({
            filter: { value: "database", property: "object" },
            page_size: 50,
          });
          return Response.json({
            results: [
              {
                id: dbAllowed,
                title: [{ plain_text: "Roadmap DB" }],
                url: `https://www.notion.so/${dbAllowedCompact}`,
              },
              {
                id: dbUntitled,
                title: [],
                url: "https://www.notion.so/untitled",
              },
            ],
          });
        }

        if (target.hostname === "api.notion.com") {
          upstreamHits.push(`${req.method} ${target.pathname}`);
          return Response.json({ object: "list", results: [] });
        }

        if (target.hostname === "api.linear.app" && target.pathname === "/graphql") {
          expect(req.method).toBe("POST");
          expect(req.headers.get("Authorization")).toBe("lin_api_never_leak");
          expect(req.headers.get("Content-Type")).toContain("application/json");
          expect(await req.json()).toEqual({ query: "{ teams { nodes { id name key } } }" });
          if (failLinearGraphql) {
            return Response.json({ errors: [{ message: "Invalid key lin_api_never_leak" }] });
          }
          return Response.json({
            data: {
              teams: {
                nodes: [
                  { id: teamEng, name: "Engineering", key: "ENG" },
                  { id: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff", name: "Design", key: "DES" },
                ],
              },
            },
          });
        }

        return fallback(input, init);
      }) as typeof fetch;

      // 2. Discover Notion databases via POST /v1/search (including dotted title.0.plain_text & untitled fallback)
      const notionDiscRes = await SELF.fetch(`${api}/notion/resources?kind=database`, { headers: admin.headers });
      expect(notionDiscRes.status).toBe(200);
      const notionDisc = await notionDiscRes.json<ApiResourcesDiscoveryResponse>();
      expect(notionDisc).toMatchObject({
        kind: "database",
        label: "Notion Database",
        pluralLabel: "Notion Databases",
        enforced: true,
        items: [
          { id: dbAllowed, label: "Roadmap DB", subtitle: `https://www.notion.so/${dbAllowedCompact}` },
          { id: dbUntitled, label: dbUntitled, subtitle: "https://www.notion.so/untitled" },
        ],
        selected: [],
      });

      // 3. Discover Linear teams via POST /graphql (marked advisory: enforced: false)
      const linearDiscRes = await SELF.fetch(`${api}/linear/resources?kind=team`, { headers: admin.headers });
      expect(linearDiscRes.status).toBe(200);
      const linearDisc = await linearDiscRes.json<ApiResourcesDiscoveryResponse>();
      expect(linearDisc).toMatchObject({
        kind: "team",
        label: "Linear Team",
        pluralLabel: "Linear Teams",
        enforced: false,
        items: [
          { id: teamEng, label: "Engineering", subtitle: "ENG" },
          { id: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff", label: "Design", subtitle: "DES" },
        ],
        selected: [],
      });

      // GraphQL errors return a safe error message without leaking secrets
      failLinearGraphql = true;
      const linearErrText = await (
        await SELF.fetch(`${api}/linear/resources?kind=team`, { headers: admin.headers })
      ).text();
      expect(linearErrText).not.toContain("lin_api_never_leak");
      expect(JSON.parse(linearErrText)).toMatchObject({ items: [], error: expect.stringContaining("Linear") });
      failLinearGraphql = false;

      // 4. Narrow Notion grant to dbAllowed and verify server-side proxy enforcement
      const saveNotion = await SELF.fetch(`${api}/notion/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "database",
          resources: [{ kind: "database", id: dbAllowed, label: "Roadmap DB" }],
        }),
      });
      expect(saveNotion.status).toBe(200);

      // Approved database works with both hyphenated and compact UUIDs
      expect(
        (
          await SELF.fetch(`${api}/proxy/api.notion.com/v1/databases/${dbAllowed}/query`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await SELF.fetch(`${api}/proxy/api.notion.com/v1/databases/${dbAllowedCompact}/query`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(200);
      // Unrelated Notion pages endpoint remains unaffected
      expect(
        (await SELF.fetch(`${api}/proxy/api.notion.com/v1/pages/page-123`, { headers: admin.headers })).status,
      ).toBe(200);
      expect(upstreamHits).toEqual([
        `POST /v1/databases/${dbAllowed}/query`,
        `POST /v1/databases/${dbAllowedCompact}/query`,
        "GET /v1/pages/page-123",
      ]);
      upstreamHits.length = 0;

      // Unapproved Notion database is blocked with 403 FORBIDDEN_SCOPE before reaching upstream
      const blockedNotion = await SELF.fetch(`${api}/proxy/api.notion.com/v1/databases/${dbBlocked}/query`, {
        method: "POST",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(blockedNotion.status).toBe(403);
      expect(await blockedNotion.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      expect(upstreamHits).toEqual([]);
    } finally {
      restore();
    }
  });

  it("discovers Cloudflare D1, R2, and Workers with generic {parent} resolution and blocks unapproved D1 databases server-side", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("cf-sub-admin", "org_cf_sub_resources", ["admin"]);
      const { db, api } = await admin.createDatabase("Cloudflare Ops");

      expect(
        (
          await admin.manage({
            action: "create",
            name: "cf-sub",
            kind: "bearer",
            preset: "cloudflare",
            host: "api.cloudflare.com",
            secret: "cfat_sub_secret_token",
          })
        ).status,
      ).toBe(303);

      const cfSpec = expandPresetBundles("cloudflare", ["d1-read", "d1-query", "r2-read", "workers-read"], {
        connectionName: "cf-sub",
        kind: "bearer",
      });
      await db.createRecord(admin.auth, "flamingo:apis", { ...cfSpec, name: "Cloudflare" }, { id: "cf" });

      expect(
        (
          await SELF.fetch(`${api}/cf/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ automation: true }),
          })
        ).status,
      ).toBe(200);

      const autoAccountId = "11111111111111111111111111111111";
      const grantedAccountId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const otherAccountId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      const d1Allowed = "11111111-2222-3333-4444-555555555555";
      const d1Blocked = "99999999-8888-7777-6666-555555555555";

      const cfRequests: string[] = [];
      const fallback = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const target = new URL(req.url);
        if (target.hostname === "api.cloudflare.com") {
          expect(req.headers.get("Authorization")).toBe("Bearer cfat_sub_secret_token");
          cfRequests.push(`${req.method} ${target.pathname}${target.search}`);

          if (target.pathname === "/client/v4/accounts" && target.search === "?per_page=50") {
            return Response.json({
              success: true,
              result: [{ id: autoAccountId, name: "Auto Default Account" }],
            });
          }
          if (target.pathname === `/client/v4/accounts/${autoAccountId}/r2/buckets`) {
            return Response.json({
              success: true,
              result: {
                buckets: [
                  { name: "prod-assets" },
                  { name: "staging-assets" },
                ],
              },
            });
          }
          if (target.pathname === `/client/v4/accounts/${grantedAccountId}/d1/database`) {
            return Response.json({
              success: true,
              result: [
                { uuid: d1Allowed, name: "analytics-db" },
                { uuid: d1Blocked, name: "billing-db" },
              ],
            });
          }
          if (target.pathname === `/client/v4/accounts/${grantedAccountId}/workers/scripts`) {
            return Response.json({
              success: true,
              result: [{ id: "edge-router" }, { id: "cron-worker" }],
            });
          }
          return Response.json({ success: true, result: [] });
        }
        return fallback(input, init);
      }) as typeof fetch;

      // 1. Before any cloudflare:account is picked, R2 discovery auto-resolves {parent} via cloudflare:account discovery
      const r2DiscRes = await SELF.fetch(`${api}/cf/resources?kind=r2_bucket`, { headers: admin.headers });
      expect(r2DiscRes.status).toBe(200);
      const r2Disc = await r2DiscRes.json<ApiResourcesDiscoveryResponse>();
      expect(r2Disc).toMatchObject({
        kind: "r2_bucket",
        label: "R2 Bucket",
        pluralLabel: "R2 Buckets",
        enforced: true,
        items: [
          { id: `${autoAccountId}/prod-assets`, label: "prod-assets", subtitle: "Auto Default Account" },
          { id: `${autoAccountId}/staging-assets`, label: "staging-assets", subtitle: "Auto Default Account" },
        ],
      });
      expect(cfRequests).toEqual([
        "GET /client/v4/accounts?per_page=50",
        `GET /client/v4/accounts/${autoAccountId}/r2/buckets`,
      ]);
      cfRequests.length = 0;

      // 2. Grant a specific cloudflare:account -> D1 and Worker discovery use the granted account without calling /accounts
      expect(
        (
          await SELF.fetch(`${api}/cf/resources`, {
            method: "PUT",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              kind: "account",
              resources: [{ kind: "account", id: grantedAccountId, label: "Prod Account" }],
            }),
          })
        ).status,
      ).toBe(200);

      const d1DiscRes = await SELF.fetch(`${api}/cf/resources?kind=d1`, { headers: admin.headers });
      expect(d1DiscRes.status).toBe(200);
      const d1Disc = await d1DiscRes.json<ApiResourcesDiscoveryResponse>();
      expect(d1Disc).toMatchObject({
        kind: "d1",
        label: "D1 Database",
        pluralLabel: "D1 Databases",
        enforced: true,
        items: [
          { id: d1Allowed, label: "analytics-db", subtitle: d1Allowed },
          { id: d1Blocked, label: "billing-db", subtitle: d1Blocked },
        ],
      });

      const workerDiscRes = await SELF.fetch(`${api}/cf/resources?kind=worker`, { headers: admin.headers });
      expect(workerDiscRes.status).toBe(200);
      const workerDisc = await workerDiscRes.json<ApiResourcesDiscoveryResponse>();
      expect(workerDisc.items).toEqual([
        { id: `${grantedAccountId}/edge-router`, label: "edge-router", subtitle: "Prod Account" },
        { id: `${grantedAccountId}/cron-worker`, label: "cron-worker", subtitle: "Prod Account" },
      ]);

      expect(cfRequests).toEqual([
        `GET /client/v4/accounts/${grantedAccountId}/d1/database`,
        `GET /client/v4/accounts/${grantedAccountId}/workers/scripts`,
      ]);
      cfRequests.length = 0;

      // 3. Narrow grant to d1Allowed alongside grantedAccountId and enforce server-side
      expect(
        (
          await SELF.fetch(`${api}/cf/resources`, {
            method: "PUT",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              kind: "d1",
              resources: [{ kind: "d1", id: d1Allowed, label: "analytics-db" }],
            }),
          })
        ).status,
      ).toBe(200);

      // Approved D1 database on granted account succeeds
      expect(
        (
          await SELF.fetch(
            `${api}/proxy/api.cloudflare.com/client/v4/accounts/${grantedAccountId}/d1/database/${d1Allowed}/query`,
            {
              method: "POST",
              headers: { ...admin.headers, "Content-Type": "application/json" },
              body: JSON.stringify({ sql: "SELECT 1" }),
            },
          )
        ).status,
      ).toBe(200);

      // Unrelated Workers endpoint on granted account remains allowed
      expect(
        (
          await SELF.fetch(
            `${api}/proxy/api.cloudflare.com/client/v4/accounts/${grantedAccountId}/workers/scripts/edge-router`,
            { headers: admin.headers },
          )
        ).status,
      ).toBe(200);
      expect(cfRequests).toEqual([
        `POST /client/v4/accounts/${grantedAccountId}/d1/database/${d1Allowed}/query`,
        `GET /client/v4/accounts/${grantedAccountId}/workers/scripts/edge-router`,
      ]);
      cfRequests.length = 0;

      // Unapproved D1 database on granted account is blocked with 403 FORBIDDEN_SCOPE
      const blockedD1 = await SELF.fetch(
        `${api}/proxy/api.cloudflare.com/client/v4/accounts/${grantedAccountId}/d1/database/${d1Blocked}/query`,
        {
          method: "POST",
          headers: { ...admin.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ sql: "SELECT * FROM secrets" }),
        },
      );
      expect(blockedD1.status).toBe(403);
      expect(await blockedD1.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

      // Approved D1 database on a DIFFERENT account is also blocked by the account constraint
      const blockedOtherAccount = await SELF.fetch(
        `${api}/proxy/api.cloudflare.com/client/v4/accounts/${otherAccountId}/d1/database/${d1Allowed}/query`,
        {
          method: "POST",
          headers: { ...admin.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ sql: "SELECT 1" }),
        },
      );
      expect(blockedOtherAccount.status).toBe(403);
      expect(await blockedOtherAccount.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      expect(cfRequests).toEqual([]);
    } finally {
      restore();
    }
  });

  it("merges multi-account Cloudflare workers and R2 buckets with <accountId>/<name> IDs and enforces account-scoped proxy checks (H1, H2, M3)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("cf-multi-admin", "org_cf_multi_m3", ["admin"]);
      const { db, api } = await admin.createDatabase("Multi-Account CF");

      expect(
        (
          await admin.manage({
            action: "create",
            name: "cf-multi",
            kind: "bearer",
            preset: "cloudflare",
            host: "api.cloudflare.com",
            secret: "cfat_multi_token",
          })
        ).status,
      ).toBe(303);

      const cfSpec = expandPresetBundles("cloudflare", ["workers-read", "r2-read"], {
        connectionName: "cf-multi",
        kind: "bearer",
      });
      await db.createRecord(admin.auth, "flamingo:apis", { ...cfSpec, name: "Cloudflare" }, { id: "cf-multi" });

      expect(
        (
          await SELF.fetch(`${api}/cf-multi/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ automation: true }),
          })
        ).status,
      ).toBe(200);

      const acctA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const acctB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      const upstreamHits: string[] = [];
      const fallback = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const target = new URL(req.url);
        if (target.hostname === "api.cloudflare.com") {
          if (target.pathname === "/client/v4/accounts" && target.search === "?per_page=50") {
            return Response.json({
              success: true,
              result: [
                { id: acctA, name: "Prod Account" },
                { id: acctB, name: "Staging Account" },
              ],
            });
          }
          if (target.pathname === `/client/v4/accounts/${acctA}/workers/scripts`) {
            return Response.json({ success: true, result: [{ id: "api" }, { id: "edge" }] });
          }
          if (target.pathname === `/client/v4/accounts/${acctB}/workers/scripts`) {
            return Response.json({ success: true, result: [{ id: "api" }, { id: "preview" }] });
          }
          if (target.pathname === `/client/v4/accounts/${acctA}/r2/buckets`) {
            return Response.json({ success: true, result: { buckets: [{ name: "logs" }] } });
          }
          if (target.pathname === `/client/v4/accounts/${acctB}/r2/buckets`) {
            return Response.json({ success: true, result: { buckets: [{ name: "logs" }, { name: "staging-logs" }] } });
          }
          upstreamHits.push(target.pathname);
          return Response.json({ success: true, result: {} });
        }
        return fallback(input, init);
      }) as typeof fetch;

      // 1. M3: Auto-discover across both accounts merges workers & R2 buckets with <accountId>/<name> IDs
      const workerDisc = await (
        await SELF.fetch(`${api}/cf-multi/resources?kind=worker`, { headers: admin.headers })
      ).json<ApiResourcesDiscoveryResponse>();
      expect(workerDisc.items).toEqual([
        { id: `${acctA}/api`, label: "api", subtitle: "Prod Account" },
        { id: `${acctA}/edge`, label: "edge", subtitle: "Prod Account" },
        { id: `${acctB}/api`, label: "api", subtitle: "Staging Account" },
        { id: `${acctB}/preview`, label: "preview", subtitle: "Staging Account" },
      ]);

      const r2Disc = await (
        await SELF.fetch(`${api}/cf-multi/resources?kind=r2_bucket`, { headers: admin.headers })
      ).json<ApiResourcesDiscoveryResponse>();
      expect(r2Disc.items).toEqual([
        { id: `${acctA}/logs`, label: "logs", subtitle: "Prod Account" },
        { id: `${acctB}/logs`, label: "logs", subtitle: "Staging Account" },
        { id: `${acctB}/staging-logs`, label: "staging-logs", subtitle: "Staging Account" },
      ]);

      // 2. Grant account-scoped worker <acctA>/api and r2_bucket <acctA>/logs
      expect(
        (
          await SELF.fetch(`${api}/cf-multi/resources`, {
            method: "PUT",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              kind: "worker",
              resources: [{ kind: "worker", id: `${acctA}/api`, label: "api", subtitle: "Prod Account" }],
            }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await SELF.fetch(`${api}/cf-multi/resources`, {
            method: "PUT",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              kind: "r2_bucket",
              resources: [{ kind: "r2_bucket", id: `${acctA}/logs`, label: "logs", subtitle: "Prod Account" }],
            }),
          })
        ).status,
      ).toBe(200);

      // H1: scripts, services, and workers endpoints for <acctA>/api succeed
      for (const okPath of [
        `/client/v4/accounts/${acctA}/workers/scripts/api`,
        `/client/v4/accounts/${acctA}/workers/services/api/environments/production`,
        `/client/v4/accounts/${acctA}/workers/workers/api`,
        `/client/v4/accounts/${acctA}/r2/buckets/logs`,
      ]) {
        const res = await SELF.fetch(`${api}/proxy/api.cloudflare.com${okPath}`, { headers: admin.headers });
        expect(res.status, `expected ${okPath} to succeed`).toBe(200);
      }
      expect(upstreamHits).toEqual([
        `/client/v4/accounts/${acctA}/workers/scripts/api`,
        `/client/v4/accounts/${acctA}/workers/services/api/environments/production`,
        `/client/v4/accounts/${acctA}/workers/workers/api`,
        `/client/v4/accounts/${acctA}/r2/buckets/logs`,
      ]);
      upstreamHits.length = 0;

      // H1 & H2: other workers on services/workers AND same names on acctB are denied with 403 FORBIDDEN_SCOPE
      for (const blockedPath of [
        `/client/v4/accounts/${acctA}/workers/services/other/environments/production`,
        `/client/v4/accounts/${acctA}/workers/workers/other`,
        `/client/v4/accounts/${acctB}/workers/scripts/api`,
        `/client/v4/accounts/${acctB}/r2/buckets/logs`,
      ]) {
        const res = await SELF.fetch(`${api}/proxy/api.cloudflare.com${blockedPath}`, { headers: admin.headers });
        expect(res.status, `expected ${blockedPath} to be blocked`).toBe(403);
        expect(await res.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      }
      expect(upstreamHits).toEqual([]);
    } finally {
      restore();
    }
  });

  it("decodes XML entities in single pass without double-decoding &amp;lt; and does not fall back to curated providers for custom OAuth registrations (L1 & L3)", async () => {
    // L1: &amp;lt; decodes to &lt; rather than <, and numeric entities decode safely
    expect(decodeXmlEntities("&amp;lt;")).toBe("&lt;");
    expect(decodeXmlEntities("&amp;gt;&amp;quot;&amp;apos;&amp;amp;")).toBe("&gt;&quot;&apos;&amp;");
    expect(decodeXmlEntities("&#38;lt;")).toBe("&lt;");
    expect(decodeXmlEntities("&lt;tag&gt; &quot;a&quot; &apos;b&apos; &amp; &#65; &#x42;")).toBe(
      "<tag> \"a\" 'b' & A B",
    );

    // L3: Custom OAuth registration targeting a curated host must not fall back to curated provider
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("custom-oauth-admin", "org_custom_oauth_l3", ["admin"]);
      const { db, api } = await admin.createDatabase("Custom OAuth DB");

      expect(
        (
          await admin.manage({
            action: "create",
            name: "custom-gh",
            kind: "oauth2",
            preset: "custom",
            host: "api.github.com",
            authorizeUrl: "https://api.github.com/oauth/authorize",
            tokenUrl: "https://api.github.com/oauth/token",
            clientId: "custom-cid",
            secret: "custom-csec",
          })
        ).status,
      ).toBe(303);

      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          hosts: ["api.github.com"],
          paths: ["/repos/*/*"],
          methods: ["GET"],
          auth: { type: "connection", name: "custom-gh", scopes: ["read"], tools: [] },
        },
        { id: "custom-gh" },
      );

      const access = await (
        await SELF.fetch(`${api}/custom-gh/access`, { headers: admin.headers })
      ).json<ApiAccessContext>();
      expect(access.provider).toBeNull();
      expect(access.availableResourceTypes).toEqual([]);

      const discRes = await SELF.fetch(`${api}/custom-gh/resources?kind=repo`, { headers: admin.headers });
      expect(discRes.status).toBe(400);
      expect(await discRes.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });
    } finally {
      restore();
    }
  });

  it("removes a single resource atomically with { kind, removeId } without clobbering concurrent additions (L1)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("atomic-rem-admin", "org_atomic_remove_l1", ["admin"]);
      const { db, api, id: dbId } = await admin.createDatabase("Atomic Remove DB");

      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-atomic",
            kind: "bearer",
            preset: "github",
            host: "api.github.com",
            secret: "ghp_atomic_token",
          })
        ).status,
      ).toBe(303);

      const ghSpec = expandPresetBundles("github", ["repos-read"], {
        connectionName: "gh-atomic",
        kind: "bearer",
      });
      await db.createRecord(admin.auth, "flamingo:apis", { ...ghSpec, name: "GitHub" }, { id: "gh-atomic" });

      expect(
        (
          await SELF.fetch(`${api}/gh-atomic/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              automation: true,
              resources: [
                { kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" },
                { kind: "repo", id: "semistrict/other-repo", label: "semistrict/other-repo" },
              ],
            }),
          })
        ).status,
      ).toBe(200);

      // Simulate another admin concurrently adding a third repository before this tab removes the first
      await admin.org.setGrantResources(
        admin.auth,
        "gh-atomic",
        dbId,
        "repo",
        [
          { kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" },
          { kind: "repo", id: "semistrict/other-repo", label: "semistrict/other-repo" },
          { kind: "repo", id: "semistrict/concurrent-repo", label: "semistrict/concurrent-repo" },
        ],
        undefined,
        "gh-atomic",
      );

      // Atomic removeId removes ONLY semistrict/flamingo and preserves the concurrently added repo
      const rem1 = await SELF.fetch(`${api}/gh-atomic/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "repo", removeId: "semistrict/flamingo" }),
      });
      expect(rem1.status).toBe(200);
      expect(await rem1.json()).toMatchObject({
        ok: true,
        resources: [
          { kind: "repo", id: "semistrict/other-repo", label: "semistrict/other-repo" },
          { kind: "repo", id: "semistrict/concurrent-repo", label: "semistrict/concurrent-repo" },
        ],
      });

      // Removing a missing ID is a safe idempotent no-op
      const remMissing = await SELF.fetch(`${api}/gh-atomic/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "repo", removeId: "semistrict/does-not-exist" }),
      });
      expect(remMissing.status).toBe(200);
      expect(await remMissing.json()).toMatchObject({
        ok: true,
        resources: [
          { kind: "repo", id: "semistrict/other-repo", label: "semistrict/other-repo" },
          { kind: "repo", id: "semistrict/concurrent-repo", label: "semistrict/concurrent-repo" },
        ],
      });

      // Interactive OAuth viewer narrowing also supports atomic { kind, removeId }
      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-oauth-atomic",
            kind: "oauth2",
            preset: "github",
            clientId: "gh-atomic-cid",
            secret: "gh-atomic-csec",
          })
        ).status,
      ).toBe(303);
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          hosts: ["api.github.com"],
          paths: ["/repos/*/*/*"],
          methods: ["GET"],
          auth: { type: "connection", name: "gh-oauth-atomic", scopes: ["repo"], tools: [] },
        },
        { id: "gh-oauth-atomic" },
      );
      expect(
        (
          await SELF.fetch(`${api}/gh-oauth-atomic/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await SELF.fetch(`${api}/gh-oauth-atomic/resources`, {
            method: "PUT",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              kind: "repo",
              resources: [
                { kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" },
                { kind: "repo", id: "semistrict/other-repo", label: "semistrict/other-repo" },
              ],
            }),
          })
        ).status,
      ).toBe(200);

      const remViewer = await SELF.fetch(`${api}/gh-oauth-atomic/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "repo", removeId: "semistrict/flamingo" }),
      });
      expect(remViewer.status).toBe(200);
      expect(await remViewer.json()).toMatchObject({
        ok: true,
        resources: [{ kind: "repo", id: "semistrict/other-repo", label: "semistrict/other-repo" }],
      });
    } finally {
      restore();
    }
  });

  it("allows a non-admin connection maintainer without allow invoke to remove or clear org grant resources while rejecting unrelated members with 403 (M5)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("maint-admin", "org_maintainer_m5", ["admin"]);
      const maintainer = await signIn("maint-user", "org_maintainer_m5", ["member"]);
      const outsider = await signIn("outsider-user", "org_maintainer_m5", ["member"]);

      const { db, api } = await admin.createDatabase("Restricted Ops DB");

      // Restrict allow invoke exclusively to the admin so neither maintainer nor outsider can invoke
      await db.rulesApply(admin.auth, {
        rules: `
match /flamingo:apis/{api} {
  allow invoke: if request.auth != null && request.auth.uid == "${admin.uid}";
}
`,
        indexes: [],
      });

      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-maint",
            kind: "bearer",
            preset: "github",
            host: "api.github.com",
            secret: "ghp_maint_secret",
          })
        ).status,
      ).toBe(303);

      // Add non-admin member as a named maintainer of gh-maint
      const [createdConn] = await admin.org.listConnections(admin.auth);
      expect(createdConn?.name).toBe("gh-maint");
      await admin.org.changeConnection(admin.auth, "gh-maint", createdConn!.revision, {
        action: "maintainers",
        members: [admin.uid, maintainer.uid],
      });

      const ghSpec = expandPresetBundles("github", ["repos-read"], {
        connectionName: "gh-maint",
        kind: "bearer",
      });
      await db.createRecord(admin.auth, "flamingo:apis", { ...ghSpec, name: "GitHub" }, { id: "gh-maint" });

      expect(
        (
          await SELF.fetch(`${api}/gh-maint/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              automation: true,
              resources: [
                { kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" },
                { kind: "repo", id: "semistrict/other-repo", label: "semistrict/other-repo" },
              ],
            }),
          })
        ).status,
      ).toBe(200);

      // Confirm maintainer does NOT have allow invoke on flamingo:apis/gh-maint
      const maintAccess = await SELF.fetch(`${api}/gh-maint/access`, { headers: maintainer.headers });
      expect(maintAccess.status).toBe(403);
      expect(await maintAccess.json()).toMatchObject({ error: { code: "RULE_DENIED" } });

      // Unrelated non-maintainer member gets 403 for both removeId and clear
      const outsiderRemove = await SELF.fetch(`${api}/gh-maint/resources`, {
        method: "PUT",
        headers: { ...outsider.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "repo", removeId: "semistrict/flamingo" }),
      });
      expect(outsiderRemove.status).toBe(403);

      const outsiderClear = await SELF.fetch(`${api}/gh-maint/resources`, {
        method: "PUT",
        headers: { ...outsider.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "repo", clear: true }),
      });
      expect(outsiderClear.status).toBe(403);

      // Named connection maintainer can remove a single org grant resource without allow invoke
      const maintRemove = await SELF.fetch(`${api}/gh-maint/resources`, {
        method: "PUT",
        headers: { ...maintainer.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "repo", removeId: "semistrict/flamingo" }),
      });
      expect(maintRemove.status).toBe(200);
      const remBody = await maintRemove.json<{ ok: boolean; resources: unknown[]; status?: unknown }>();
      expect(remBody).toEqual({
        ok: true,
        resources: [{ kind: "repo", id: "semistrict/other-repo", label: "semistrict/other-repo" }],
      });
      expect(remBody.status).toBeUndefined();

      // Named connection maintainer can also clear the remaining org grant limit
      const maintClear = await SELF.fetch(`${api}/gh-maint/resources`, {
        method: "PUT",
        headers: { ...maintainer.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "repo", clear: true }),
      });
      expect(maintClear.status).toBe(200);
      expect(await maintClear.json()).toEqual({ ok: true, resources: [] });

      // Admin's access view confirms the org grant limit was cleared
      const adminAfter = await (
        await SELF.fetch(`${api}/gh-maint/access`, { headers: admin.headers })
      ).json<ApiAccessContext>();
      expect(adminAfter.resources).toEqual([]);
    } finally {
      restore();
    }
  });
});
