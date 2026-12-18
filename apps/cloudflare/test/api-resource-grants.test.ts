import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  doNames,
  expandPresetBundles,
  type AuthContext,
  type PageApiStatus,
} from "@flamingo/protocol";
import type { ApiAccessContext } from "../src/sites/api-resources.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import { env } from "./env.ts";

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
      const regionsBody = await regionsRes.json<{
        kind: string;
        label: string;
        pluralLabel: string;
        items: Array<{ id: string; label: string; subtitle?: string }>;
        selected: unknown[];
      }>();
      expect(regionsBody.kind).toBe("region");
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
      await expect(
        db.planApiCall({ ...admin.auth, bindingId: "SYNC" }, {
          host: "api.github.com",
          path: "/repos/semistrict/other-repo/pulls",
          method: "GET",
          api: "github",
        }),
      ).rejects.toThrow("FORBIDDEN_SCOPE");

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
});
