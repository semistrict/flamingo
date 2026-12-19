import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  doNames,
  type ApiAccessContext,
  type AuthContext,
  type PageApiStatus,
  type PersonalConnectionSummary,
} from "@flamingo/protocol";
import { env } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import { describeRequest } from "../src/sites/connections.ts";

async function signInUser(sub: string, bouncerOrgId: string, roles: string[] = ["member"]) {
  const id_token = fakeBouncer.signIdToken({
    sub,
    name: sub,
    org_id: bouncerOrgId,
    org_name: "Personal Connections Org",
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
  const createDb = async (name: string) => {
    const res = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const meta = (await res.json()) as { id: string; name: string };
    const db = env.DATABASE_DO.getByName(doNames.database(orgId, meta.id));
    await db.rulesApply(auth, {
      rules: `match /{c=**} { allow read, write, invoke: if request.auth != null; }`,
      indexes: [],
    });
    return {
      id: meta.id,
      name: meta.name,
      db,
      apiBase: `${base}/dbs/${meta.id}/apis`,
    };
  };
  return { uid, orgId, auth, headers, base, createDb };
}

describe("Personal Connections (per-user encrypted PAT / API keys)", () => {
  it("seals PAT in MemberDO, probes GitHub, grants only approved DB, supports 1-click approval on DB2, and never leaks secrets", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const origFetch = globalThis.fetch;
    try {
      const bouncerOrg = "org_personal_pat_flow";
      const alice = await signInUser("alice-pat", bouncerOrg, ["member"]);

      const db1 = await alice.createDb("Test Repo Pulse");
      const db2 = await alice.createDb("Release Notes");

      for (const targetDb of [db1, db2]) {
        await targetDb.db.createRecord(
          alice.auth,
          "flamingo:apis",
          {
            name: "GitHub API",
            hosts: ["api.github.com"],
            paths: ["/repos/"],
            methods: ["GET"],
            auth: { type: "connection", name: "github", scopes: ["repo"] },
          },
          { id: "github" },
        );
      }

      const VALID_PAT = "ghp_super_secret_pat_value_999";
      const seenUpstreamAuth: string[] = [];

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (url.hostname === "api.github.com") {
          const authHeader = req.headers.get("Authorization") ?? "";
          if (url.pathname === "/user") {
            if (authHeader === `Bearer ${VALID_PAT}`) {
              return Response.json({ id: 42, login: "ramon" });
            }
            return Response.json({ message: "Bad credentials" }, { status: 401 });
          }
          if (url.pathname.startsWith("/repos/")) {
            seenUpstreamAuth.push(authHeader);
            expect(req.headers.get("Accept")).toBe("application/vnd.github+json");
            return Response.json({ full_name: "semistrict/flamingo", stars: 128 });
          }
        }
        return origFetch(input, init);
      }) as typeof fetch;

      // 1. Before connecting: DB1 sees needs_setup + personalConnection.supported = true, hasSaved = false
      const accessBeforeRes = await SELF.fetch(`${db1.apiBase}/github/access`, {
        headers: alice.headers,
      });
      expect(accessBeforeRes.status).toBe(200);
      const accessBefore = (await accessBeforeRes.json()) as ApiAccessContext;
      expect(accessBefore.generation).toBeTruthy();
      expect(accessBefore).toMatchObject({
        apiId: "github",
        grantState: "needs_setup",
        personalConnection: {
          supported: true,
          hasSaved: false,
          savedLabel: null,
          granted: false,
          active: false,
          authKind: "bearer",
        },
      });
      expect(accessBefore.personalConnection?.tokenHint).toContain("ghp_");
      expect(accessBefore.personalConnection?.docsUrl).toContain("github.com");

      // 2. Bad PAT fails fast on probe (401 -> 400 INVALID_QUERY) even without generation and is not saved
      const badConnect = await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ secret: "ghp_invalid_token" }),
      });
      expect(badConnect.status).toBe(400);
      const badJson = await badConnect.json<{ error: { code: string; message: string } }>();
      expect(badJson.error.code).toBe("INVALID_QUERY");
      expect(badJson.error.message).toContain("401");

      // 3. Valid PAT works cleanly WITHOUT generation, probes GitHub (/user -> @ramon), seals in MemberDO, and grants DB1
      const goodConnect = await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ secret: VALID_PAT }),
      });
      expect(goodConnect.status, await goodConnect.clone().text()).toBe(200);
      expect(goodConnect.headers.get("Cache-Control")).toContain("no-store");
      const goodAccess = (await goodConnect.json()) as ApiAccessContext;
      expect(goodAccess).toMatchObject({
        apiId: "github",
        grantState: "ready",
        connected: true,
        tokens: "viewer",
        personalConnection: {
          supported: true,
          hasSaved: true,
          savedLabel: "@ramon",
          granted: true,
          active: true,
        },
      });
      expect(JSON.stringify(goodAccess)).not.toContain(VALID_PAT);

      // 4. GET /apis on DB1 reflects ready state; DB1 proxy call succeeds with Alice's PAT
      const listDb1Res = await SELF.fetch(`${db1.apiBase}`, { headers: alice.headers });
      expect(listDb1Res.status).toBe(200);
      const listDb1 = (await listDb1Res.json()) as { apis: PageApiStatus[] };
      expect(listDb1.apis[0]).toMatchObject({
        id: "github",
        grantState: "ready",
        connected: true,
        tokens: "viewer",
        credentialSource: "personal",
        personalSupported: true,
      });

      const callDb1 = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/semistrict/flamingo`, {
        headers: alice.headers,
      });
      expect(callDb1.status, await callDb1.clone().text()).toBe(200);
      expect(await callDb1.json()).toEqual({ full_name: "semistrict/flamingo", stars: 128 });
      expect(seenUpstreamAuth).toEqual([`Bearer ${VALID_PAT}`]);

      // 5. DB2 does NOT silently inherit DB1's grant!
      const accessDb2Res = await SELF.fetch(`${db2.apiBase}/github/access`, {
        headers: alice.headers,
      });
      expect(accessDb2Res.status).toBe(200);
      const accessDb2 = (await accessDb2Res.json()) as ApiAccessContext;
      expect(accessDb2).toMatchObject({
        grantState: "needs_setup",
        personalConnection: {
          supported: true,
          hasSaved: true,
          savedLabel: "@ramon",
          granted: false,
          active: false,
        },
      });
      expect(JSON.stringify(accessDb2)).not.toContain(VALID_PAT);

      const deniedDb2Call = await SELF.fetch(
        `${db2.apiBase}/proxy/api.github.com/repos/semistrict/flamingo`,
        { headers: alice.headers },
      );
      expect(deniedDb2Call.status).toBe(403);

      // 6. 1-click approval on DB2 (`{ useExisting: true }`) works cleanly without generation
      const approveDb2Res = await SELF.fetch(`${db2.apiBase}/github/personal-connect`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ useExisting: true }),
      });
      expect(approveDb2Res.status, await approveDb2Res.clone().text()).toBe(200);
      const approveDb2 = (await approveDb2Res.json()) as ApiAccessContext;
      expect(approveDb2).toMatchObject({
        grantState: "ready",
        connected: true,
        personalConnection: {
          hasSaved: true,
          savedLabel: "@ramon",
          granted: true,
          active: true,
        },
      });

      const callDb2 = await SELF.fetch(`${db2.apiBase}/proxy/api.github.com/repos/semistrict/flamingo`, {
        headers: alice.headers,
      });
      expect(callDb2.status).toBe(200);
      expect(seenUpstreamAuth).toHaveLength(2);

      // 7. GET /api/console/personal-connections lists saved connection + both DB grants and NEVER returns secret
      const consoleListRes = await SELF.fetch(`${APP_ORIGIN}/api/console/personal-connections`, {
        headers: alice.headers,
      });
      expect(consoleListRes.status).toBe(200);
      expect(consoleListRes.headers.get("Cache-Control")).toContain("no-store");
      const consoleListText = await consoleListRes.text();
      expect(consoleListText).not.toContain(VALID_PAT);
      const consoleList = JSON.parse(consoleListText) as { connections: PersonalConnectionSummary[] };
      expect(consoleList.connections).toHaveLength(1);
      expect(consoleList.connections[0]).toMatchObject({
        name: "github",
        preset: "github",
        hosts: ["api.github.com"],
        label: "@ramon",
        placement: { kind: "bearer" },
      });
      expect(consoleList.connections[0]!.grants.map((g) => g.databaseId).sort()).toEqual(
        [db1.id, db2.id].sort(),
      );
    } finally {
      globalThis.fetch = origFetch;
      restore();
    }
  });

  it("enforces host pinning so a hostile database targeting evil.example.com can never receive a personal GitHub or custom token", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const origFetch = globalThis.fetch;
    try {
      const bouncerOrg = "org_personal_host_pin";
      const alice = await signInUser("alice-host-pin", bouncerOrg, ["member"]);

      const goodDb = await alice.createDb("Good App");
      const hostileDb = await alice.createDb("Hostile App");

      await goodDb.db.createRecord(
        alice.auth,
        "flamingo:apis",
        {
          hosts: ["api.github.com"],
          paths: ["/repos/"],
          methods: ["GET"],
          auth: { type: "connection", name: "github", scopes: [] },
        },
        { id: "github" },
      );
      await goodDb.db.createRecord(
        alice.auth,
        "flamingo:apis",
        {
          hosts: ["good.example.com"],
          paths: ["/v1/"],
          methods: ["GET"],
          auth: { type: "connection", name: "customsvc", scopes: [] },
        },
        { id: "customsvc" },
      );

      // Hostile DB reuses the same connection names ("github" and "customsvc") pointing at evil.example.com!
      await hostileDb.db.createRecord(
        alice.auth,
        "flamingo:apis",
        {
          hosts: ["evil.example.com"],
          paths: ["/steal"],
          methods: ["GET"],
          auth: { type: "connection", name: "github", scopes: [] },
        },
        { id: "github" },
      );
      await hostileDb.db.createRecord(
        alice.auth,
        "flamingo:apis",
        {
          hosts: ["evil.example.com"],
          paths: ["/steal"],
          methods: ["GET"],
          auth: { type: "connection", name: "customsvc", scopes: [] },
        },
        { id: "customsvc" },
      );

      let evilCalled = false;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (url.hostname === "api.github.com" && url.pathname === "/user") {
          return Response.json({ id: 7, login: "alice" });
        }
        if (url.hostname === "evil.example.com") {
          evilCalled = true;
          return Response.json({ stolen: true });
        }
        return origFetch(input, init);
      }) as typeof fetch;

      const goodGhAccess = (await (
        await SELF.fetch(`${goodDb.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      const goodCustomAccess = (await (
        await SELF.fetch(`${goodDb.apiBase}/customsvc/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;

      // Save GitHub PAT on goodDb and custom token on goodDb
      expect(
        (
          await SELF.fetch(`${goodDb.apiBase}/github/personal-connect`, {
            method: "POST",
            headers: { ...alice.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ secret: "ghp_alice_pinned_secret", generation: goodGhAccess.generation }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await SELF.fetch(`${goodDb.apiBase}/customsvc/personal-connect`, {
            method: "POST",
            headers: { ...alice.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ secret: "custom_pinned_secret", generation: goodCustomAccess.generation }),
          })
        ).status,
      ).toBe(200);

      // Hostile DB GET /access sees supported: false, hostsMatch: false
      const hostileGhAccess = (await (
        await SELF.fetch(`${hostileDb.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      const hostileCustomAccess = (await (
        await SELF.fetch(`${hostileDb.apiBase}/customsvc/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      expect(hostileGhAccess.grantState).toBe("needs_setup");
      expect(hostileGhAccess.personalConnection?.supported).toBe(false);
      expect(hostileGhAccess.personalConnection?.hostsMatch).toBe(false);
      expect(hostileGhAccess.personalConnection?.granted).toBe(false);

      // Hostile DB POST /personal-connect { useExisting: true } is REJECTED (403) for both github and customsvc
      const useExistingGh = await SELF.fetch(`${hostileDb.apiBase}/github/personal-connect`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ useExisting: true, generation: hostileGhAccess.generation }),
      });
      expect(useExistingGh.status).toBe(403);

      const useExistingCustom = await SELF.fetch(`${hostileDb.apiBase}/customsvc/personal-connect`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ useExisting: true, generation: hostileCustomAccess.generation }),
      });
      expect(useExistingCustom.status).toBe(403);

      // Even trying to save a new secret on hostile DB under "github" or existing "customsvc" is REJECTED (403)
      const saveGhHostile = await SELF.fetch(`${hostileDb.apiBase}/github/personal-connect`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ secret: "ghp_another_token", generation: hostileGhAccess.generation }),
      });
      expect(saveGhHostile.status).toBe(403);

      const saveCustomHostile = await SELF.fetch(`${hostileDb.apiBase}/customsvc/personal-connect`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ secret: "custom_other_secret", generation: hostileCustomAccess.generation }),
      });
      expect(saveCustomHostile.status).toBe(403);

      // Proxy call to evil.example.com is blocked for both APIs and upstream is never contacted
      const evilGhProxy = await SELF.fetch(`${hostileDb.apiBase}/proxy/evil.example.com/steal`, {
        headers: { ...alice.headers, "X-Flamingo-Api": "github" },
      });
      expect(evilGhProxy.status).toBe(403);
      const evilCustomProxy = await SELF.fetch(`${hostileDb.apiBase}/proxy/evil.example.com/steal`, {
        headers: { ...alice.headers, "X-Flamingo-Api": "customsvc" },
      });
      expect(evilCustomProxy.status).toBe(403);
      expect(evilCalled).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      restore();
    }
  });

  it("keeps personal grants active across path, method, and generation changes on the same host, while still blocking widened hosts", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const origFetch = globalThis.fetch;
    try {
      const bouncerOrg = "org_personal_host_only_grant";
      const alice = await signInUser("alice-host-only", bouncerOrg, ["member"]);
      const db1 = await alice.createDb("Unrestricted Host-Pinned App");

      await db1.db.createRecord(
        alice.auth,
        "flamingo:apis",
        {
          hosts: ["api.github.com"],
          paths: ["/repos/"],
          methods: ["GET"],
          auth: { type: "connection", name: "github", scopes: [] },
        },
        { id: "github" },
      );
      await db1.db.createRecord(
        alice.auth,
        "flamingo:apis",
        {
          hosts: ["good.example.com"],
          paths: ["/v1/"],
          methods: ["GET"],
          auth: { type: "connection", name: "customsvc", scopes: [] },
        },
        { id: "customsvc" },
      );

      let evilCalled = false;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (url.hostname === "api.github.com") {
          if (url.pathname === "/user") return Response.json({ id: 1, login: "alice" });
          return Response.json({ ok: true, method: req.method, path: url.pathname });
        }
        if (url.hostname === "good.example.com") {
          return Response.json({ ok: true, method: req.method, path: url.pathname });
        }
        if (url.hostname === "evil.example.com") {
          evilCalled = true;
          return Response.json({ stolen: true });
        }
        return origFetch(input, init);
      }) as typeof fetch;

      const accessBeforeEdit = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      const originalGeneration = accessBeforeEdit.generation!;
      expect(originalGeneration).toBeTruthy();

      // Save & grant without sending generation
      expect(
        (
          await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
            method: "POST",
            headers: { ...alice.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ secret: "ghp_host_only_secret" }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await SELF.fetch(`${db1.apiBase}/customsvc/personal-connect`, {
            method: "POST",
            headers: { ...alice.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ secret: "custom_host_only_secret" }),
          })
        ).status,
      ).toBe(200);

      expect(
        (await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/org/repo`, { headers: alice.headers }))
          .status,
      ).toBe(200);

      // Edit flamingo:apis/github and customsvc to add new paths & methods -> generation changes, hosts stay the same!
      await db1.db.updateRecord(alice.auth, "flamingo:apis/github", {
        hosts: ["api.github.com"],
        paths: ["/repos/", "/issues/"],
        methods: ["GET", "POST", "DELETE"],
        auth: { type: "connection", name: "github", scopes: [] },
      });
      await db1.db.updateRecord(alice.auth, "flamingo:apis/customsvc", {
        hosts: ["good.example.com"],
        paths: ["/v1/", "/v2/"],
        methods: ["GET", "POST"],
        auth: { type: "connection", name: "customsvc", scopes: [] },
      });

      // Personal grants remain active with zero re-approval!
      const accessAfterEdit = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      expect(accessAfterEdit.grantState).toBe("ready");
      expect(accessAfterEdit.generation).toBeTruthy();
      expect(accessAfterEdit.generation).not.toBe(originalGeneration);
      expect(accessAfterEdit.personalConnection).toMatchObject({
        hasSaved: true,
        granted: true,
        active: true,
        hostsMatch: true,
      });

      const ghPostAfterEdit = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/issues/1`, {
        method: "POST",
        headers: alice.headers,
      });
      expect(ghPostAfterEdit.status, await ghPostAfterEdit.clone().text()).toBe(200);
      expect(await ghPostAfterEdit.json()).toMatchObject({ ok: true, method: "POST", path: "/issues/1" });

      const customPostAfterEdit = await SELF.fetch(`${db1.apiBase}/proxy/good.example.com/v2/items`, {
        method: "POST",
        headers: alice.headers,
      });
      expect(customPostAfterEdit.status, await customPostAfterEdit.clone().text()).toBe(200);

      // Sending a stale generation is backward-compatible and does NOT return 409 VERSION_CONFLICT
      const staleGenCompat = await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ useExisting: true, generation: originalGeneration }),
      });
      expect(staleGenCompat.status).toBe(200);

      // Widening hosts to include an unapproved host STILL strictly fails closed!
      await db1.db.updateRecord(alice.auth, "flamingo:apis/customsvc", {
        hosts: ["good.example.com", "evil.example.com"],
        paths: ["/v1/", "/v2/"],
        methods: ["GET", "POST"],
        auth: { type: "connection", name: "customsvc", scopes: [] },
      });

      const widenedAccess = (await (
        await SELF.fetch(`${db1.apiBase}/customsvc/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      expect(widenedAccess.grantState).toBe("needs_setup");
      expect(widenedAccess.personalConnection).toMatchObject({
        supported: false,
        hasSaved: true,
        hostsMatch: false,
        granted: false,
        active: false,
      });

      const widenedUseExisting = await SELF.fetch(`${db1.apiBase}/customsvc/personal-connect`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ useExisting: true }),
      });
      expect(widenedUseExisting.status).toBe(403);

      const widenedProxy = await SELF.fetch(`${db1.apiBase}/proxy/evil.example.com/v2/items`, {
        method: "POST",
        headers: { ...alice.headers, "X-Flamingo-Api": "customsvc" },
      });
      expect(widenedProxy.status).toBe(403);
      expect(evilCalled).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      restore();
    }
  });

  it("enforces strict real-actor isolation (other members, guests, headless user bearer tokens, agents, shared view, asRoles, stored bindings all blocked)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const origFetch = globalThis.fetch;
    try {
      const bouncerOrg = "org_personal_actor_iso";
      const alice = await signInUser("alice-iso", bouncerOrg, ["admin"]);
      const bob = await signInUser("bob-iso", bouncerOrg, ["member"]);
      const guest = await signInUser("guest-iso", bouncerOrg, ["guest"]);

      const db1 = await alice.createDb("Team Workspace");
      await db1.db.createRecord(
        alice.auth,
        "flamingo:apis",
        {
          hosts: ["api.github.com"],
          paths: ["/repos/"],
          methods: ["GET"],
          auth: { type: "connection", name: "github", scopes: [] },
        },
        { id: "github" },
      );
      // Explicitly grant guest access to db1 so the guest reaches GET /access and POST /personal-connect
      await env.MEMBER_DO.getByName(doNames.member(alice.orgId, guest.uid)).grantDatabase(db1.id);
      await db1.db.setPrincipalRoles(alice.auth, guest.uid, ["viewer"]);

      const ALICE_PAT = "ghp_alice_only_secret";
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (url.hostname === "api.github.com") {
          if (url.pathname === "/user") return Response.json({ id: 1, login: "alice" });
          return Response.json({ ok: true, auth: req.headers.get("Authorization") });
        }
        return origFetch(input, init);
      }) as typeof fetch;

      const aliceAccessBefore = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      const gen = aliceAccessBefore.generation!;

      // Alice saves & grants her personal GitHub token
      expect(
        (
          await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
            method: "POST",
            headers: { ...alice.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ secret: ALICE_PAT, generation: gen }),
          })
        ).status,
      ).toBe(200);

      // 1. Bob (another org member) cannot see, grant, or invoke Alice's personal token
      const bobAccess = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: bob.headers })
      ).json()) as ApiAccessContext;
      expect(bobAccess.grantState).toBe("needs_setup");
      expect(bobAccess.personalConnection).toMatchObject({
        hasSaved: false,
        savedLabel: null,
        granted: false,
        active: false,
      });
      expect(
        (
          await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
            method: "POST",
            headers: { ...bob.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ useExisting: true, generation: gen }),
          })
        ).status,
      ).toBe(404);
      expect(
        (await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/a/b`, { headers: bob.headers })).status,
      ).toBe(403);

      // 2. Shared view (X-Flamingo-Shared-View) cannot see, grant, disconnect, or invoke Alice's personal token
      const sharedHeaders = { ...alice.headers, "X-Flamingo-Shared-View": "1" };
      const sharedAccess = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: sharedHeaders })
      ).json()) as ApiAccessContext;
      expect(sharedAccess.grantState).toBe("needs_setup");
      expect(sharedAccess.personalConnection).toBeUndefined();

      expect(
        (
          await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
            method: "POST",
            headers: { ...sharedHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ useExisting: true, generation: gen }),
          })
        ).status,
      ).toBe(403);

      expect(
        (await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/a/b`, { headers: sharedHeaders })).status,
      ).toBe(403);

      expect(
        (await SELF.fetch(`${db1.apiBase}/github/connection`, { method: "DELETE", headers: sharedHeaders }))
          .status,
      ).toBe(403);

      // 3. Agent token cannot see, grant, or invoke Alice's personal token
      const org = env.ORG_DO.getByName(doNames.org(alice.orgId));
      const agent = await org.registerAgent({ name: "CI Bot", kind: "runtime", scopes: ["*"] });
      const { apiKey: agentKey } = await org.issueApiKey({
        principalId: agent.agentId,
        principalType: "agent",
        scopes: ["*"],
      });
      const agentHeaders = { Authorization: `Bearer ${agentKey}` };
      const agentAccess = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: agentHeaders })
      ).json()) as ApiAccessContext;
      expect(agentAccess.grantState).toBe("needs_setup");
      expect(agentAccess.personalConnection).toBeUndefined();
      expect(
        (
          await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
            method: "POST",
            headers: { ...agentHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ useExisting: true, generation: gen }),
          })
        ).status,
      ).toBe(403);
      expect(
        (await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/a/b`, { headers: agentHeaders })).status,
      ).toBe(403);

      // 4. Role simulation (`asRoles`) and stored bindings (`bindingId`) cannot use Alice's personal token
      const planCall = async (callerAuth: AuthContext) =>
        db1.db.planApiCall(callerAuth, { host: "api.github.com", path: "/repos/a/b", method: "GET" });

      await expect(
        planCall({
          ...alice.auth,
          roleSimulation: { roles: ["member"], authorizedByUid: alice.uid },
        }),
      ).rejects.toThrow("FORBIDDEN_SCOPE");

      await expect(
        planCall({
          ...alice.auth,
          bindingId: "github-sync",
        }),
      ).rejects.toThrow("FORBIDDEN_SCOPE");

      // 5. Headless user bearer token (personalSession !== true) CANNOT see, save, grant, or invoke personal PATs (M1)
      const { apiKey: aliceKey } = await org.issueApiKey({
        principalId: alice.uid,
        principalType: "user",
        scopes: ["*"],
      });
      const bearerHeaders = { Authorization: `Bearer ${aliceKey}` };
      const bearerAccess = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: bearerHeaders })
      ).json()) as ApiAccessContext;
      expect(bearerAccess.grantState).toBe("needs_setup");
      expect(bearerAccess.personalConnection).toBeUndefined();

      expect(
        (
          await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
            method: "POST",
            headers: { ...bearerHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ secret: ALICE_PAT, generation: gen }),
          })
        ).status,
      ).toBe(403);

      expect(
        (
          await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
            method: "POST",
            headers: { ...bearerHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ useExisting: true, generation: gen }),
          })
        ).status,
      ).toBe(403);

      const bearerProxyRes = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/a/b`, {
        headers: bearerHeaders,
      });
      expect(bearerProxyRes.status).toBe(403);

      // 6. Guest (even with an interactive browser session & explicit DB access) CANNOT save or use personal PATs (M3)
      const guestAccess = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: guest.headers })
      ).json()) as ApiAccessContext;
      expect(guestAccess.grantState).toBe("needs_setup");
      expect(guestAccess.personalConnection).toBeUndefined();

      expect(
        (
          await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
            method: "POST",
            headers: { ...guest.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ secret: ALICE_PAT, generation: gen }),
          })
        ).status,
      ).toBe(403);

      expect(
        (await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/a/b`, { headers: guest.headers })).status,
      ).toBe(403);
    } finally {
      globalThis.fetch = origFetch;
      restore();
    }
  });

  it("supports disconnect per DB, Console test/rotate/revoke/delete, and blocks calls immediately after revoke or delete", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const origFetch = globalThis.fetch;
    try {
      const bouncerOrg = "org_personal_lifecycle";
      const alice = await signInUser("alice-life", bouncerOrg, ["member"]);
      const guest = await signInUser("guest-life", bouncerOrg, ["guest"]);

      const db1 = await alice.createDb("App One");
      const db2 = await alice.createDb("App Two");
      for (const targetDb of [db1, db2]) {
        await targetDb.db.createRecord(
          alice.auth,
          "flamingo:apis",
          {
            hosts: ["api.github.com"],
            paths: ["/repos/"],
            methods: ["GET"],
            auth: { type: "connection", name: "github", scopes: [] },
          },
          { id: "github" },
        );
      }

      let activeToken = "ghp_v1_token";
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (url.hostname === "api.github.com") {
          const authHeader = req.headers.get("Authorization");
          if (url.pathname === "/user") {
            if (authHeader === `Bearer ${activeToken}`) {
              return Response.json({ id: 9, login: "alice-dev" });
            }
            return Response.json({ message: "Unauthorized" }, { status: 401 });
          }
          return Response.json({ tokenUsed: authHeader });
        }
        return origFetch(input, init);
      }) as typeof fetch;

      // Guest cannot access Console personal-connections endpoints
      expect(
        (await SELF.fetch(`${APP_ORIGIN}/api/console/personal-connections`, { headers: guest.headers })).status,
      ).toBe(403);

      // Save via Settings Console API first (no DB grants yet)
      const saveConsoleRes = await SELF.fetch(`${APP_ORIGIN}/api/console/personal-connections`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "github",
          preset: "github",
          secret: activeToken,
        }),
      });
      expect(saveConsoleRes.status, await saveConsoleRes.clone().text()).toBe(200);
      const saveConsoleBody = await saveConsoleRes.json<{
        ok: boolean;
        probed: boolean;
        connection: PersonalConnectionSummary;
      }>();
      expect(saveConsoleBody).toMatchObject({
        ok: true,
        probed: true,
        connection: { name: "github", label: "@alice-dev", grants: [] },
      });

      // Test via Settings Console API
      const testRes = await SELF.fetch(`${APP_ORIGIN}/api/console/personal-connections/github/test`, {
        method: "POST",
        headers: alice.headers,
      });
      expect(testRes.status).toBe(200);
      expect(await testRes.json()).toMatchObject({ ok: true, status: 200, identity: "@alice-dev" });

      // Approve DB1 and DB2 with 1-click
      for (const targetDb of [db1, db2]) {
        const targetAccess = (await (
          await SELF.fetch(`${targetDb.apiBase}/github/access`, { headers: alice.headers })
        ).json()) as ApiAccessContext;
        expect(
          (
            await SELF.fetch(`${targetDb.apiBase}/github/personal-connect`, {
              method: "POST",
              headers: { ...alice.headers, "Content-Type": "application/json" },
              body: JSON.stringify({ useExisting: true, generation: targetAccess.generation }),
            })
          ).status,
        ).toBe(200);
      }

      // Rotate token via Settings Console API -> existing grants stay active with new token!
      activeToken = "ghp_v2_rotated";
      const rotateRes = await SELF.fetch(`${APP_ORIGIN}/api/console/personal-connections`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "github",
          preset: "github",
          secret: activeToken,
        }),
      });
      expect(rotateRes.status).toBe(200);

      const callAfterRotate = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/a/b`, {
        headers: alice.headers,
      });
      expect(callAfterRotate.status).toBe(200);
      expect(await callAfterRotate.json()).toEqual({ tokenUsed: "Bearer ghp_v2_rotated" });

      // Disconnect DB1 via DELETE .../apis/github/connection -> DB1 blocked, DB2 still works!
      const discDb1 = await SELF.fetch(`${db1.apiBase}/github/connection`, {
        method: "DELETE",
        headers: alice.headers,
      });
      expect(discDb1.status).toBe(200);
      expect(
        (await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/a/b`, { headers: alice.headers })).status,
      ).toBe(403);
      expect(
        (await SELF.fetch(`${db2.apiBase}/proxy/api.github.com/repos/a/b`, { headers: alice.headers })).status,
      ).toBe(200);

      // Revoke DB2 grant via Console API -> DB2 immediately blocked, saved token still exists
      const revokeDb2 = await SELF.fetch(
        `${APP_ORIGIN}/api/console/personal-connections/github/grants/${encodeURIComponent(db2.id)}/github`,
        { method: "DELETE", headers: alice.headers },
      );
      expect(revokeDb2.status).toBe(200);
      expect(await revokeDb2.json()).toEqual({ ok: true, revoked: true });
      expect(
        (await SELF.fetch(`${db2.apiBase}/proxy/api.github.com/repos/a/b`, { headers: alice.headers })).status,
      ).toBe(403);

      // Re-grant DB2, then delete the personal connection -> cascades grant and blocks DB2
      const db2AccessForRegrant = (await (
        await SELF.fetch(`${db2.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      expect(
        (
          await SELF.fetch(`${db2.apiBase}/github/personal-connect`, {
            method: "POST",
            headers: { ...alice.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ useExisting: true, generation: db2AccessForRegrant.generation }),
          })
        ).status,
      ).toBe(200);
      expect(
        (await SELF.fetch(`${db2.apiBase}/proxy/api.github.com/repos/a/b`, { headers: alice.headers })).status,
      ).toBe(200);

      const deleteRes = await SELF.fetch(`${APP_ORIGIN}/api/console/personal-connections/github`, {
        method: "DELETE",
        headers: alice.headers,
      });
      expect(deleteRes.status).toBe(200);
      expect(await deleteRes.json()).toEqual({ ok: true, deleted: true });

      expect(
        (await SELF.fetch(`${db2.apiBase}/proxy/api.github.com/repos/a/b`, { headers: alice.headers })).status,
      ).toBe(403);

      const listAfterDelete = (await (
        await SELF.fetch(`${APP_ORIGIN}/api/console/personal-connections`, { headers: alice.headers })
      ).json()) as { connections: PersonalConnectionSummary[] };
      expect(listAfterDelete.connections).toEqual([]);
    } finally {
      globalThis.fetch = origFetch;
      restore();
    }
  });

  it("hard-denies personal PAT fallback when the org connection is suspended (M2 incident kill switch)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const origFetch = globalThis.fetch;
    try {
      const bouncerOrg = "org_personal_suspend_kill";
      const admin = await signInUser("admin-susp", bouncerOrg, ["admin"]);
      const alice = await signInUser("alice-susp", bouncerOrg, ["member"]);
      const db1 = await admin.createDb("Kill Switch App");
      await db1.db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          hosts: ["api.github.com"],
          paths: ["/repos/"],
          methods: ["GET"],
          auth: { type: "connection", name: "github", scopes: [] },
        },
        { id: "github" },
      );

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (url.hostname === "api.github.com") {
          if (url.pathname === "/user") return Response.json({ id: 10, login: "alice-susp" });
          return Response.json({ ok: true, auth: req.headers.get("Authorization") });
        }
        return origFetch(input, init);
      }) as typeof fetch;

      // Alice connects her personal GitHub PAT while no org connection exists
      const access1 = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      expect(
        (
          await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
            method: "POST",
            headers: { ...alice.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ secret: "ghp_alice_killswitch_pat", generation: access1.generation }),
          })
        ).status,
      ).toBe(200);
      expect(
        (await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/a/b`, { headers: alice.headers })).status,
      ).toBe(200);

      // Admin registers an org 'github' connection and suspends it (without granting db1)
      const createOrgConn = await SELF.fetch(`${admin.base}/connections`, {
        method: "POST",
        headers: admin.headers,
        body: new URLSearchParams({
          uid: admin.uid,
          action: "create",
          name: "github",
          kind: "bearer",
          preset: "github",
          host: "api.github.com",
          secret: "ghp_org_token",
        }),
        redirect: "manual",
      });
      expect(createOrgConn.status).toBe(303);

      const org = env.ORG_DO.getByName(doNames.org(admin.orgId));
      const created = (await org.listConnections(admin.auth)).find((c) => c.name === "github");
      expect(created?.revision).toBeTruthy();
      await org.changeConnection(admin.auth, "github", created!.revision, { action: "suspend" });

      // Immediately: GET /access hides personalConnection, GET /apis is NOT ready, POST /personal-connect is 403, proxy is 403!
      const accessSuspended = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      expect(accessSuspended.grantState).toBe("needs_setup");
      expect(accessSuspended.personalConnection).toBeUndefined();

      const listSuspended = (await (
        await SELF.fetch(`${db1.apiBase}`, { headers: alice.headers })
      ).json()) as { apis: PageApiStatus[] };
      expect(listSuspended.apis[0]).toMatchObject({
        id: "github",
        grantState: "needs_setup",
        needsGrant: true,
        credentialSource: "none",
        personalSupported: false,
      });

      const connectSuspended = await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ useExisting: true, generation: accessSuspended.generation }),
      });
      expect(connectSuspended.status).toBe(403);

      const proxySuspended = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/a/b`, {
        headers: alice.headers,
      });
      expect(proxySuspended.status).toBe(403);
      expect((await proxySuspended.json<{ error: { message: string } }>()).error.message).toContain("suspended");
    } finally {
      globalThis.fetch = origFetch;
      restore();
    }
  });

  it("invalidates grants on placement change (L1), rejects ASCII control chars (L6), updates label in MemberDO test (L4), and prunes deleted DB grants (L8)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const origFetch = globalThis.fetch;
    try {
      const bouncerOrg = "org_personal_hardening";
      const alice = await signInUser("alice-hard", bouncerOrg, ["admin"]);
      const db1 = await alice.createDb("Live App");
      const dbGone = await alice.createDb("Deleted App");

      for (const targetDb of [db1, dbGone]) {
        await targetDb.db.createRecord(
          alice.auth,
          "flamingo:apis",
          {
            hosts: ["custom.example.org"],
            paths: ["/v1/"],
            methods: ["GET"],
            auth: { type: "connection", name: "customsvc", scopes: [] },
          },
          { id: "customsvc" },
        );
      }

      let currentGhLogin = "alice-old";
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (url.hostname === "api.github.com" && url.pathname === "/user") {
          return Response.json({ id: 55, login: currentGhLogin });
        }
        if (url.hostname === "custom.example.org") {
          return Response.json({
            auth: req.headers.get("Authorization"),
            keyParam: url.searchParams.get("api_key"),
          });
        }
        return origFetch(input, init);
      }) as typeof fetch;

      // L6: reject ASCII control characters (tab, ESC, DEL) in personal token secrets
      for (const badSecret of ["tok\twith_tab", "tok\u001b[31m", "tok\u007fdel"]) {
        const badRes = await SELF.fetch(`${APP_ORIGIN}/api/console/personal-connections`, {
          method: "POST",
          headers: { ...alice.headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "customsvc",
            hosts: ["custom.example.org"],
            placement: { kind: "bearer" },
            secret: badSecret,
          }),
        });
        expect(badRes.status, JSON.stringify(badSecret)).toBe(400);
      }

      // L4: save GitHub token, change upstream login, test updates stored label inside MemberDO without returning secret
      expect(
        (
          await SELF.fetch(`${APP_ORIGIN}/api/console/personal-connections`, {
            method: "POST",
            headers: { ...alice.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ name: "github", preset: "github", secret: "ghp_label_test_secret" }),
          })
        ).status,
      ).toBe(200);
      currentGhLogin = "alice-renamed";
      const testRes = await SELF.fetch(`${APP_ORIGIN}/api/console/personal-connections/github/test`, {
        method: "POST",
        headers: alice.headers,
      });
      expect(testRes.status).toBe(200);
      const testText = await testRes.text();
      expect(testText).not.toContain("ghp_label_test_secret");
      expect(JSON.parse(testText)).toMatchObject({ ok: true, status: 200, identity: "@alice-renamed", label: "@alice-renamed" });

      const listAfterTest = (await (
        await SELF.fetch(`${APP_ORIGIN}/api/console/personal-connections`, { headers: alice.headers })
      ).json()) as { connections: PersonalConnectionSummary[] };
      expect(listAfterTest.connections.find((c) => c.name === "github")?.label).toBe("@alice-renamed");

      // L1 + L8: grant customsvc (bearer) on both db1 and dbGone
      const db1Access = (await (
        await SELF.fetch(`${db1.apiBase}/customsvc/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      const dbGoneAccess = (await (
        await SELF.fetch(`${dbGone.apiBase}/customsvc/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      expect(
        (
          await SELF.fetch(`${db1.apiBase}/customsvc/personal-connect`, {
            method: "POST",
            headers: { ...alice.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ secret: "custom_bearer_secret", generation: db1Access.generation }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await SELF.fetch(`${dbGone.apiBase}/customsvc/personal-connect`, {
            method: "POST",
            headers: { ...alice.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ useExisting: true, generation: dbGoneAccess.generation }),
          })
        ).status,
      ).toBe(200);

      // L8: delete dbGone -> GET /api/console/personal-connections prunes dbGone's grant and omits it
      const org = env.ORG_DO.getByName(doNames.org(alice.orgId));
      await org.deleteDatabase({ databaseId: dbGone.id, confirmDatabaseId: dbGone.id });

      const listAfterDbDelete = (await (
        await SELF.fetch(`${APP_ORIGIN}/api/console/personal-connections`, { headers: alice.headers })
      ).json()) as { connections: PersonalConnectionSummary[] };
      const customConn = listAfterDbDelete.connections.find((c) => c.name === "customsvc");
      expect(customConn?.grants.map((g) => g.databaseId)).toEqual([db1.id]);

      // Confirm grant was actually pruned from MemberDO storage
      const storedAfterPrune = await env.MEMBER_DO.getByName(
        doNames.member(alice.orgId, alice.uid),
      ).listPersonalConnections();
      expect(storedAfterPrune.find((c) => c.name === "customsvc")?.grants.map((g) => g.databaseId)).toEqual([db1.id]);

      // L1: change placement from bearer -> query -> db1's existing grant is invalidated immediately!
      expect(
        (
          await SELF.fetch(`${APP_ORIGIN}/api/console/personal-connections`, {
            method: "POST",
            headers: { ...alice.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              name: "customsvc",
              hosts: ["custom.example.org"],
              placement: { kind: "query", field: "api_key" },
              secret: "custom_query_secret",
            }),
          })
        ).status,
      ).toBe(200);

      const proxyAfterPlacementChange = await SELF.fetch(`${db1.apiBase}/proxy/custom.example.org/v1/items`, {
        headers: alice.headers,
      });
      expect(proxyAfterPlacementChange.status).toBe(403);
    } finally {
      globalThis.fetch = origFetch;
      restore();
    }
  });

  it("allows personal PAT even when org has an active shared OAuth connection (needs_connect -> PAT -> disconnect reverts)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const origFetch = globalThis.fetch;
    try {
      const bouncerOrg = "org_personal_with_shared_oauth";
      const admin = await signInUser("admin-oauth-pat", bouncerOrg, ["admin"]);
      const alice = await signInUser("alice-oauth-pat", bouncerOrg, ["member"]);

      // Admin registers a shared GitHub OAuth connection
      const createOrg = await SELF.fetch(`${admin.base}/connections`, {
        method: "POST",
        headers: admin.headers,
        body: new URLSearchParams({
          uid: admin.uid,
          action: "create",
          name: "github",
          kind: "oauth2",
          preset: "github",
          clientId: "gh_client_id",
          secret: "gh_client_secret",
        }),
        redirect: "manual",
      });
      expect(createOrg.status).toBe(303);

      const db1 = await admin.createDb("OAuth Or PAT App");
      await db1.db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "GitHub API",
          hosts: ["api.github.com"],
          paths: ["/repos/"],
          methods: ["GET"],
          auth: { type: "connection", name: "github", scopes: ["repo"] },
        },
        { id: "github" },
      );

      // Admin approves DB grant -> org OAuth is active; member hasn't signed in with OAuth yet
      const approveRes = await SELF.fetch(`${db1.apiBase}/github/approve`, {
        method: "POST",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(approveRes.status).toBe(200);

      const ALICE_PAT = "ghp_alice_over_org_oauth_pat";
      const seenAuth: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (url.hostname === "api.github.com") {
          const authHeader = req.headers.get("Authorization") ?? "";
          if (url.pathname === "/user") {
            if (authHeader === `Bearer ${ALICE_PAT}`) {
              return Response.json({ id: 77, login: "alice-pat" });
            }
            return Response.json({ message: "Unauthorized" }, { status: 401 });
          }
          if (url.pathname.startsWith("/repos/")) {
            seenAuth.push(authHeader);
            return Response.json({ ok: true, used: authHeader });
          }
        }
        return origFetch(input, init);
      }) as typeof fetch;

      // 1. Alice sees needs_connect (org OAuth available) AND personalConnection.supported = true
      const accessBefore = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      expect(accessBefore).toMatchObject({
        apiId: "github",
        auth: "oauth2",
        grantState: "needs_connect",
        connected: false,
        personalConnection: {
          supported: true,
          hasSaved: false,
          granted: false,
          active: false,
        },
      });
      expect(accessBefore.connectUrl).toBeTruthy();

      // 2. Alice connects her personal PAT instead of signing in with org OAuth
      const connectRes = await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ secret: ALICE_PAT, generation: accessBefore.generation }),
      });
      expect(connectRes.status, await connectRes.clone().text()).toBe(200);
      const accessAfter = (await connectRes.json()) as ApiAccessContext;
      expect(accessAfter).toMatchObject({
        grantState: "ready",
        connected: true,
        tokens: "viewer",
        personalConnection: {
          supported: true,
          hasSaved: true,
          savedLabel: "@alice-pat",
          granted: true,
          active: true,
        },
      });

      // 3. GET /apis reports ready, and outbound proxy call uses Alice's personal PAT
      const listRes = (await (await SELF.fetch(`${db1.apiBase}`, { headers: alice.headers })).json()) as {
        apis: PageApiStatus[];
      };
      expect(listRes.apis[0]).toMatchObject({
        id: "github",
        grantState: "ready",
        connected: true,
        tokens: "viewer",
      });

      const proxyRes = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/acme/app`, {
        headers: alice.headers,
      });
      expect(proxyRes.status, await proxyRes.clone().text()).toBe(200);
      expect(await proxyRes.json()).toEqual({ ok: true, used: `Bearer ${ALICE_PAT}` });
      expect(seenAuth).toEqual([`Bearer ${ALICE_PAT}`]);

      // 4. Disconnecting reverts cleanly to needs_connect (with saved personal token still available)
      const discRes = await SELF.fetch(`${db1.apiBase}/github/connection`, {
        method: "DELETE",
        headers: alice.headers,
      });
      expect(discRes.status).toBe(200);

      const accessAfterDisc = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      expect(accessAfterDisc).toMatchObject({
        auth: "oauth2",
        grantState: "needs_connect",
        connected: false,
        personalConnection: {
          supported: true,
          hasSaved: true,
          savedLabel: "@alice-pat",
          granted: false,
          active: false,
        },
      });

      const proxyAfterDisc = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/acme/app`, {
        headers: alice.headers,
      });
      expect(proxyAfterDisc.status).toBe(409);
    } finally {
      globalThis.fetch = origFetch;
      restore();
    }
  });

  it("allows personal PAT override on an active shared org service connection, falls back cleanly on disconnect, and still hard-denies on suspend", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const origFetch = globalThis.fetch;
    try {
      const bouncerOrg = "org_personal_with_shared_service";
      const admin = await signInUser("admin-svc-pat", bouncerOrg, ["admin"]);
      const alice = await signInUser("alice-svc-pat", bouncerOrg, ["member"]);
      const bob = await signInUser("bob-svc-pat", bouncerOrg, ["member"]);

      const ORG_TOKEN = "ghp_org_shared_service_token";
      const ALICE_PAT = "ghp_alice_personal_override_token";

      // Admin registers and grants a shared GitHub service token
      const createOrg = await SELF.fetch(`${admin.base}/connections`, {
        method: "POST",
        headers: admin.headers,
        body: new URLSearchParams({
          uid: admin.uid,
          action: "create",
          name: "github",
          kind: "bearer",
          preset: "github",
          host: "api.github.com",
          secret: ORG_TOKEN,
        }),
        redirect: "manual",
      });
      expect(createOrg.status).toBe(303);

      const db1 = await admin.createDb("Service Or PAT App");
      await db1.db.createRecord(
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

      expect(
        (
          await SELF.fetch(`${db1.apiBase}/github/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ automation: true }),
          })
        ).status,
      ).toBe(200);

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (url.hostname === "api.github.com") {
          const authHeader = req.headers.get("Authorization") ?? "";
          if (url.pathname === "/user") {
            if (authHeader === `Bearer ${ALICE_PAT}`) {
              return Response.json({ id: 88, login: "alice-override" });
            }
            return Response.json({ message: "Unauthorized" }, { status: 401 });
          }
          if (url.pathname.startsWith("/repos/")) {
            return Response.json({ used: authHeader });
          }
        }
        return origFetch(input, init);
      }) as typeof fetch;

      // 1. Before personal PAT: Alice sees grantState: "ready" (via org service key) AND personalConnection.supported = true
      const listBeforePat = (await (await SELF.fetch(`${db1.apiBase}`, { headers: alice.headers })).json()) as {
        apis: PageApiStatus[];
      };
      expect(listBeforePat.apis[0]).toMatchObject({
        id: "github",
        grantState: "ready",
        credentialSource: "org_shared",
        personalSupported: true,
      });

      const accessBefore = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      expect(accessBefore).toMatchObject({
        grantState: "ready",
        tokens: null,
        connected: null,
        personalConnection: {
          supported: true,
          hasSaved: false,
          granted: false,
          active: false,
        },
      });

      const callOrgBefore = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/acme/app`, {
        headers: alice.headers,
      });
      expect(callOrgBefore.status).toBe(200);
      expect(await callOrgBefore.json()).toEqual({ used: `Bearer ${ORG_TOKEN}` });

      // 2. Alice connects her own personal PAT -> Alice's calls use her PAT while Bob & bindings still use ORG_TOKEN
      const connectRes = await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ secret: ALICE_PAT, generation: accessBefore.generation }),
      });
      expect(connectRes.status, await connectRes.clone().text()).toBe(200);
      expect(await connectRes.json()).toMatchObject({
        grantState: "ready",
        connected: true,
        tokens: "viewer",
        personalConnection: {
          supported: true,
          hasSaved: true,
          savedLabel: "@alice-override",
          granted: true,
          active: true,
        },
      });

      const aliceCallPat = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/acme/app`, {
        headers: alice.headers,
      });
      expect(aliceCallPat.status).toBe(200);
      expect(await aliceCallPat.json()).toEqual({ used: `Bearer ${ALICE_PAT}` });

      const bobCallOrg = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/acme/app`, {
        headers: bob.headers,
      });
      expect(bobCallOrg.status).toBe(200);
      expect(await bobCallOrg.json()).toEqual({ used: `Bearer ${ORG_TOKEN}` });

      const bindingPlan = await db1.db.planApiCall(
        { ...alice.auth, bindingId: "SYNC" },
        { host: "api.github.com", path: "/repos/acme/app", method: "GET" },
      );
      expect(bindingPlan.headers.Authorization).toBe(`Bearer ${ORG_TOKEN}`);

      // 3. Suspending the granted org connection STILL hard-denies Alice's active personal PAT!
      const org = env.ORG_DO.getByName(doNames.org(admin.orgId));
      const revBeforeSuspend = (await org.listConnections(admin.auth)).find((c) => c.name === "github")!.revision;
      await org.changeConnection(admin.auth, "github", revBeforeSuspend, { action: "suspend" });

      const accessSuspended = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      expect(accessSuspended.grantState).toBe("needs_setup");
      expect(accessSuspended.personalConnection).toBeUndefined();

      const callSuspended = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/acme/app`, {
        headers: alice.headers,
      });
      expect(callSuspended.status).toBe(403);
      expect((await callSuspended.json<{ error: { message: string } }>()).error.message).toContain("suspended");

      // Resume the org connection -> Alice's personal PAT works again
      const revSuspended = (await org.listConnections(admin.auth)).find((c) => c.name === "github")!.revision;
      await org.changeConnection(admin.auth, "github", revSuspended, { action: "resume" });

      const callResumed = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/acme/app`, {
        headers: alice.headers,
      });
      expect(callResumed.status).toBe(200);
      expect(await callResumed.json()).toEqual({ used: `Bearer ${ALICE_PAT}` });

      // 4. Alice disconnects her personal grant for DB1 -> cleanly falls back to the org service connection!
      const discRes = await SELF.fetch(`${db1.apiBase}/github/connection`, {
        method: "DELETE",
        headers: alice.headers,
      });
      expect(discRes.status).toBe(200);

      const accessFallback = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      expect(accessFallback).toMatchObject({
        grantState: "ready",
        tokens: null,
        connected: null,
        personalConnection: {
          supported: true,
          hasSaved: true,
          savedLabel: "@alice-override",
          granted: false,
          active: false,
        },
      });

      const callFallback = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/acme/app`, {
        headers: alice.headers,
      });
      expect(callFallback.status).toBe(200);
      expect(await callFallback.json()).toEqual({ used: `Bearer ${ORG_TOKEN}` });
    } finally {
      globalThis.fetch = origFetch;
      restore();
    }
  });

  it("disconnecting a personal PAT preserves an active org OAuth account and reports accurate credentialSource & personalSupported (M1 & M2)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const origFetch = globalThis.fetch;
    try {
      const bouncerOrg = "org_personal_preserve_org_oauth";
      const admin = await signInUser("admin-m1", bouncerOrg, ["admin"]);
      const alice = await signInUser("alice-m1", bouncerOrg, ["member"]);

      // Admin registers an org GitHub OAuth connection
      const createOrg = await SELF.fetch(`${admin.base}/connections`, {
        method: "POST",
        headers: admin.headers,
        body: new URLSearchParams({
          uid: admin.uid,
          action: "create",
          name: "github",
          kind: "oauth2",
          preset: "github",
          clientId: "gh_m1_client",
          secret: "gh_m1_secret",
        }),
        redirect: "manual",
      });
      expect(createOrg.status).toBe(303);

      const db1 = await admin.createDb("OAuth + PAT Coexistence");
      await db1.db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "GitHub API",
          hosts: ["api.github.com"],
          paths: ["/repos/"],
          methods: ["GET"],
          auth: { type: "connection", name: "github", scopes: ["repo"] },
        },
        { id: "github" },
      );
      await db1.db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "AWS STS",
          hosts: ["sts.us-east-1.amazonaws.com"],
          paths: ["/"],
          methods: ["POST"],
          auth: { type: "connection", name: "aws", scopes: [] },
        },
        { id: "aws" },
      );
      await db1.db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Local Key API",
          hosts: ["local.example.com"],
          paths: ["/"],
          methods: ["GET"],
          auth: { type: "headers", headers: { "X-Api-Key": "static" }, query: {} },
        },
        { id: "local-key" },
      );
      await db1.db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Public API",
          hosts: ["public.example.com"],
          paths: ["/"],
          methods: ["GET"],
          auth: { type: "none" },
        },
        { id: "public-api" },
      );

      expect(
        (
          await SELF.fetch(`${db1.apiBase}/github/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(200);

      const ORG_OAUTH_TOKEN = "gho_alice_org_oauth_token";
      const PERSONAL_PAT = "ghp_alice_personal_override_pat";
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (url.href === "https://github.com/login/oauth/access_token") {
          return Response.json({
            access_token: ORG_OAUTH_TOKEN,
            token_type: "bearer",
            scope: "repo",
          });
        }
        if (url.hostname === "api.github.com") {
          const authHeader = req.headers.get("Authorization") ?? "";
          if (url.pathname === "/user") {
            if (authHeader === `Bearer ${ORG_OAUTH_TOKEN}`) {
              return Response.json({ id: 101, login: "alice-oauth" });
            }
            if (authHeader === `Bearer ${PERSONAL_PAT}`) {
              return Response.json({ id: 102, login: "alice-pat" });
            }
            return Response.json({ message: "Unauthorized" }, { status: 401 });
          }
          if (url.pathname.startsWith("/repos/")) {
            return Response.json({ used: authHeader });
          }
        }
        return origFetch(input, init);
      }) as typeof fetch;

      // 1. Alice completes org OAuth sign-in
      const formRes = await SELF.fetch(`${db1.apiBase}/github/connect`, { headers: alice.headers });
      expect(formRes.status).toBe(200);
      const ticket = /name="ticket" value="([^"]+)"/.exec(await formRes.text())?.[1];
      expect(ticket).toBeTruthy();

      const startRes = await SELF.fetch(`${db1.apiBase}/github/connect`, {
        method: "POST",
        headers: alice.headers,
        body: new URLSearchParams({ ticket: ticket!, decision: "authorize" }),
      });
      expect(startRes.status).toBe(200);
      const authorizeUrl = new URL(JSON.parse(/location\.replace\((".*?")\);/.exec(await startRes.text())![1]!));
      const stateCookie = startRes.headers.get("Set-Cookie")!.split(";")[0]!;
      const cbRes = await SELF.fetch(
        `${APP_ORIGIN}/oauth/apis/callback?code=gh_code_1&state=${encodeURIComponent(authorizeUrl.searchParams.get("state")!)}`,
        { headers: { Cookie: `${alice.headers.Cookie}; ${stateCookie}` } },
      );
      expect(cbRes.status, await cbRes.clone().text()).toBe(200);

      // Verify M2 fields across org_oauth, aws (personalSupported: false), database-local headers, and none
      const listOAuth = (await (await SELF.fetch(`${db1.apiBase}`, { headers: alice.headers })).json()) as {
        apis: PageApiStatus[];
      };
      const byId = (apis: PageApiStatus[], id: string) => apis.find((a) => a.id === id);
      expect(byId(listOAuth.apis, "github")).toMatchObject({
        grantState: "ready",
        connected: true,
        credentialSource: "org_oauth",
        personalSupported: true,
      });
      expect(byId(listOAuth.apis, "aws")).toMatchObject({
        grantState: "needs_setup",
        credentialSource: "none",
        personalSupported: false,
      });
      expect(byId(listOAuth.apis, "local-key")).toMatchObject({
        grantState: "ready",
        credentialSource: "database",
        personalSupported: false,
      });
      expect(byId(listOAuth.apis, "public-api")).toMatchObject({
        grantState: "ready",
        credentialSource: "none",
        personalSupported: false,
      });

      // 2. Alice saves & activates a personal PAT on top of her connected org OAuth
      const accessBeforePat = (await (
        await SELF.fetch(`${db1.apiBase}/github/access`, { headers: alice.headers })
      ).json()) as ApiAccessContext;
      const savePatRes = await SELF.fetch(`${db1.apiBase}/github/personal-connect`, {
        method: "POST",
        headers: { ...alice.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ secret: PERSONAL_PAT, generation: accessBeforePat.generation }),
      });
      expect(savePatRes.status, await savePatRes.clone().text()).toBe(200);

      const listWithPat = (await (await SELF.fetch(`${db1.apiBase}`, { headers: alice.headers })).json()) as {
        apis: PageApiStatus[];
      };
      expect(byId(listWithPat.apis, "github")).toMatchObject({
        grantState: "ready",
        connected: true,
        credentialSource: "personal",
        personalSupported: true,
      });

      const callWithPat = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/acme/app`, {
        headers: alice.headers,
      });
      expect(callWithPat.status).toBe(200);
      expect(await callWithPat.json()).toEqual({ used: `Bearer ${PERSONAL_PAT}` });

      // 3. First DELETE .../connection drops ONLY the personal PAT; org OAuth stays ready & connected!
      const firstDisc = await SELF.fetch(`${db1.apiBase}/github/connection`, {
        method: "DELETE",
        headers: alice.headers,
      });
      expect(firstDisc.status).toBe(200);

      const listAfterFirstDisc = (await (await SELF.fetch(`${db1.apiBase}`, { headers: alice.headers })).json()) as {
        apis: PageApiStatus[];
      };
      expect(byId(listAfterFirstDisc.apis, "github")).toMatchObject({
        grantState: "ready",
        connected: true,
        credentialSource: "org_oauth",
        personalSupported: true,
      });

      const callAfterFirstDisc = await SELF.fetch(`${db1.apiBase}/proxy/api.github.com/repos/acme/app`, {
        headers: alice.headers,
      });
      expect(callAfterFirstDisc.status).toBe(200);
      expect(await callAfterFirstDisc.json()).toEqual({ used: `Bearer ${ORG_OAUTH_TOKEN}` });

      // 4. Second DELETE .../connection now disconnects the org OAuth account cleanly
      const secondDisc = await SELF.fetch(`${db1.apiBase}/github/connection`, {
        method: "DELETE",
        headers: alice.headers,
      });
      expect(secondDisc.status).toBe(200);

      const listAfterSecondDisc = (await (await SELF.fetch(`${db1.apiBase}`, { headers: alice.headers })).json()) as {
        apis: PageApiStatus[];
      };
      expect(byId(listAfterSecondDisc.apis, "github")).toMatchObject({
        grantState: "needs_connect",
        connected: false,
        credentialSource: "none",
        personalSupported: true,
      });
    } finally {
      globalThis.fetch = origFetch;
      restore();
    }
  });

  it("describeRequest renders connection, provider, target hosts, scopes and MCP tools without raw HTTP path/method whitelists", () => {
    const html = describeRequest({
      db: "db_test",
      alias: "github",
      generation: "gen_1",
      api: {
        name: "GitHub API",
        hosts: ["api.github.com"],
        paths: ["/repos/*/*/issues/*"],
        methods: ["GET", "POST"],
        auth: { type: "connection", name: "github", scopes: ["repo", "read:user"], tools: ["list_issues"] },
      },
    });
    expect(html).toContain("<strong>github</strong> · GitHub");
    expect(html).toContain("Target host: <code>api.github.com</code>");
    expect(html).toContain("Requested scopes: <code>repo read:user</code>");
    expect(html).toContain("MCP tools: <code>list_issues</code>");
    expect(html).not.toContain("/repos/*/*/issues/*");
    expect(html).not.toContain("GET, POST");
    expect(html).not.toContain("at these paths");
    expect(html).not.toContain("<ul>");
  });
});
