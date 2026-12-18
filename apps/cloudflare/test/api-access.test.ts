import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { doNames, type ApiAccessContext, type AuthContext } from "@flamingo/protocol";
import { env } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";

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
    await db.rulesApply(auth, {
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
      const admin = await signInUser("access-admin", bouncerOrg, ["admin"]);
      const member = await signInUser("access-member", bouncerOrg, ["member"]);

      const { id: dbId, db, apiBase } = await admin.createDb("Ops Tracker");
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "GitHub API",
          hosts: ["api.github.com"],
          paths: ["/repos/"],
          methods: ["GET"],
          auth: { type: "connection", name: "github", scopes: [] },
        },
        { id: "github" },
      );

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
      await dbA.db.createRecord(owner.auth, "flamingo:apis", apiSpec, { id: "gcal" });
      await dbB.db.createRecord(owner.auth, "flamingo:apis", apiSpec, { id: "gcal" });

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
});
