import { runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { doNames } from "@flamingo/protocol";
import { env } from "./env.ts";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";
import { deployTestSiteDo } from "./git-site-helper.ts";
import {
  clearBouncerIdentityCaches,
  invalidateBouncerOrgSlugCache,
  provisionBouncerIdentity,
  resolveBouncerOrgSlug,
  setCachedBouncerOrgSlug,
  syncBouncerIdentityToDos,
} from "../src/bouncer/identity.ts";
import { deriveOrgId, deriveUserId } from "../src/identity-ids.ts";
import {
  createBouncerOrg,
  deleteBouncerOrgAsApp,
  updateBouncerOrg,
} from "../src/bouncer/orgs.ts";
import { clearOrgSlugCache, resolveOrgIdBySlug } from "../src/sites/routing.ts";
import { formatSiteUrl, resolveDatabaseSiteUrl } from "../src/lib/site-url.ts";
import type { Env } from "../src/env.ts";

function sameOriginHeaders(cookie: string, withJson = false): Record<string, string> {
  return {
    Cookie: cookie,
    Origin: APP_ORIGIN,
    ...(withJson ? { "Content-Type": "application/json" } : {}),
  };
}

afterEach(() => {
  clearBouncerIdentityCaches();
  clearOrgSlugCache();
});

describe("Nice site URLs — root /index.html normalization", () => {
  it("normalizes /index.html and index.html root siteRoute to a crisp trailing slash", () => {
    const base = {
      origin: "https://flamingo.semistrict.com",
      orgId: "org_abc",
      orgSlug: "acme",
      databaseId: "db_123",
      databaseSlug: "tracker",
      hasSite: true as const,
    };

    expect(resolveDatabaseSiteUrl({ ...base, siteRoute: "/" })).toBe(
      "https://flamingo.semistrict.com/s/acme/tracker/",
    );
    expect(resolveDatabaseSiteUrl({ ...base, siteRoute: "/index.html" })).toBe(
      "https://flamingo.semistrict.com/s/acme/tracker/",
    );
    expect(resolveDatabaseSiteUrl({ ...base, siteRoute: "index.html" })).toBe(
      "https://flamingo.semistrict.com/s/acme/tracker/",
    );
    expect(resolveDatabaseSiteUrl({ ...base, siteRoute: "/dashboard" })).toBe(
      "https://flamingo.semistrict.com/s/acme/tracker/dashboard",
    );
    expect(resolveDatabaseSiteUrl({ ...base, siteRoute: "/foo/index.html" })).toBe(
      "https://flamingo.semistrict.com/s/acme/tracker/foo/",
    );
    expect(resolveDatabaseSiteUrl({ ...base, siteRoute: "/docs/index.html" })).toBe(
      "https://flamingo.semistrict.com/s/acme/tracker/docs/",
    );
    expect(resolveDatabaseSiteUrl({ ...base, siteRoute: "/docs/guide/index.html" })).toBe(
      "https://flamingo.semistrict.com/s/acme/tracker/docs/guide/",
    );
    expect(resolveDatabaseSiteUrl({ ...base, siteRoute: "/my-index.html" })).toBe(
      "https://flamingo.semistrict.com/s/acme/tracker/my-index.html",
    );

    expect(
      formatSiteUrl(
        {
          SITE_SUBDOMAIN_BASE: "flamingo.semistrict.com",
          PUBLIC_ORIGIN: "https://flamingo.semistrict.com",
        },
        {
          orgId: "org_abc",
          orgSlug: "acme",
          databaseId: "db_123",
          dbSlug: "tracker",
          route: "/index.html",
        },
      ),
    ).toBe("https://acme.flamingo.semistrict.com/tracker/");
  });
});

describe("Auto-synced Bouncer orgSlug provisioning & console org updates", () => {
  it("resolves orgSlug from Bouncer getOrg on sign-in, caches warm hits, and produces /s/<orgSlug>/<dbSlug>/ URLs", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const bouncerOrgId = "org_autosync_acme";
      let getOrgCalls = 0;
      fakeBouncer.onApi("GET", `/api/v1/orgs/${bouncerOrgId}`, () => {
        getOrgCalls++;
        return Response.json({
          object: "organization",
          id: bouncerOrgId,
          name: "Acme Corp",
          slug: "acme-corp",
          domains: [],
          auto_join_domains: false,
          auto_domain_org: false,
          metadata: {},
          created_at: 1_700_000_000,
          updated_at: 1_700_000_000,
          membership: null,
        });
      });

      const cookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_autosync_1",
          name: "Alice",
          org_id: bouncerOrgId,
          org_name: "Acme Corp",
          role: "admin",
          roles: ["admin"],
          permissions: ["site:manage"],
        }),
      });

      // Creating a database runs readBouncerSession -> provisionBouncerIdentity -> getOrg once
      const createRes = await SELF.fetch(`${APP_ORIGIN}/api/console/sites`, {
        method: "POST",
        headers: sameOriginHeaders(cookie, true),
        body: JSON.stringify({ name: "Issue Tracker" }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { id: string; orgId: string; slug: string };
      expect(getOrgCalls).toBe(1);

      // Verify OrgDO persisted org_slug automatically
      const orgStub = env.ORG_DO.getByName(doNames.org(created.orgId));
      expect(await orgStub.getOrgSlug()).toBe("acme-corp");

      // Slug endpoint returns nice /s/acme-corp/<dbSlug>/ URL
      const slugRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/sites/${encodeURIComponent(created.id)}/slug`,
        { headers: sameOriginHeaders(cookie) },
      );
      expect(slugRes.status).toBe(200);
      const slugInfo = (await slugRes.json()) as {
        orgSlug: string | null;
        slug: string | null;
        canonicalUrl: string;
      };
      expect(slugInfo.orgSlug).toBe("acme-corp");
      expect(slugInfo.canonicalUrl).toBe(`${APP_ORIGIN}/s/acme-corp/${created.slug}/`);

      // Warm subsequent request must hit isolate cache and make ZERO additional getOrg calls
      expect(getOrgCalls).toBe(1);
    } finally {
      restore();
    }
  });

  it("uses org_slug directly from claims when present without calling Bouncer getOrg", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const bouncerOrgId = "org_claim_slug_1";
      const nowSec = Math.floor(Date.now() / 1000);
      const session = await syncBouncerIdentityToDos(
        env,
        {
          iss: BOUNCER_ISSUER,
          sub: "usr_claim_slug_1",
          aud: APP_ORIGIN,
          exp: nowSec + 3600,
          iat: nowSec,
          role: "admin",
          roles: ["admin"],
          org_id: bouncerOrgId,
          org_name: "Claimed Slug Org",
          org_slug: "claimed-slug",
        },
        APP_ORIGIN,
      );

      expect(session.orgSlug).toBe("claimed-slug");
      expect(fakeBouncer.apiCalls).toEqual([]);
      expect(await env.ORG_DO.getByName(doNames.org(session.orgId)).getOrgSlug()).toBe(
        "claimed-slug",
      );
    } finally {
      restore();
    }
  });

  it("fails open gracefully when Bouncer getOrg is unavailable and skips lookup for temporary/personal orgs", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      // 1. Offline / 404 org does not throw and caches miss for warm calls
      const bouncerOrgId = "org_missing_slug";
      const orgId = await deriveOrgId(BOUNCER_ISSUER, `org|${bouncerOrgId}`);
      const session = {
        userId: "usr_offline_1",
        orgId,
        issuer: BOUNCER_ISSUER,
        bouncerSub: "sub_offline_1",
        name: "Offline User",
        username: null,
        roles: ["admin", "member"],
        permissions: [],
        bouncerOrgId,
        orgName: "Offline Org",
        orgSlug: null,
        appAdmin: false,
        sessionId: null,
        impersonating: null,
        temporary: false,
        temporaryExpiresAt: null,
      };
      await provisionBouncerIdentity(env, session, APP_ORIGIN);
      const callsAfterFirst = fakeBouncer.apiCalls.length;
      expect(callsAfterFirst).toBe(1);

      // Second call hits negative cache -> zero additional API calls
      await provisionBouncerIdentity(env, session, APP_ORIGIN);
      expect(fakeBouncer.apiCalls.length).toBe(callsAfterFirst);

      // 2. Temporary org skips getOrg completely
      fakeBouncer.apiCalls.length = 0;
      await provisionBouncerIdentity(
        env,
        {
          ...session,
          userId: "usr_temp_1",
          orgId: await deriveOrgId(BOUNCER_ISSUER, "org|org_temp_burner"),
          bouncerOrgId: "org_temp_burner",
          temporary: true,
          temporaryExpiresAt: Math.floor(Date.now() / 1000) + 3600,
        },
        APP_ORIGIN,
      );
      expect(fakeBouncer.apiCalls).toEqual([]);

      // 3. Personal workspace (bouncerOrgId: null) skips getOrg completely
      await provisionBouncerIdentity(
        env,
        {
          ...session,
          userId: "usr_personal_1",
          orgId: await deriveOrgId(BOUNCER_ISSUER, "personal|sub_personal_1"),
          bouncerOrgId: null,
          temporary: false,
        },
        APP_ORIGIN,
      );
      expect(fakeBouncer.apiCalls).toEqual([]);
    } finally {
      restore();
    }
  });

  it("mirrors slug updates from PATCH /api/console/orgs/:id into OrgDO and refreshes routing slug cache", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const bouncerOrgId = "org_rename_slug_test";
      let currentSlug = "old-team";

      fakeBouncer.onApi("GET", "/api/v1/orgs", () =>
        Response.json({
          object: "list",
          data: [
            {
              organization: {
                object: "organization",
                id: bouncerOrgId,
                name: "Rename Team",
                slug: currentSlug,
                domains: [],
                auto_join_domains: false,
                auto_domain_org: false,
                metadata: {},
                created_at: 1_700_000_000,
                updated_at: 1_700_000_000,
              },
              membership: null,
            },
          ],
        }),
      );
      fakeBouncer.onApi("GET", `/api/v1/orgs/${bouncerOrgId}`, () =>
        Response.json({
          object: "organization",
          id: bouncerOrgId,
          name: "Rename Team",
          slug: currentSlug,
          domains: [],
          auto_join_domains: false,
          auto_domain_org: false,
          metadata: {},
          created_at: 1_700_000_000,
          updated_at: 1_700_000_000,
          membership: null,
        }),
      );
      fakeBouncer.onApi("PATCH", `/api/v1/orgs/${bouncerOrgId}`, (call) => {
        const body = call.body as { slug?: string; name?: string };
        if (body.slug) currentSlug = body.slug;
        return Response.json({
          object: "organization",
          id: bouncerOrgId,
          name: body.name ?? "Rename Team",
          slug: currentSlug,
          domains: [],
          auto_join_domains: false,
          auto_domain_org: false,
          metadata: {},
          created_at: 1_700_000_000,
          updated_at: 1_700_000_001,
        });
      });

      const cookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: "usr_rename_admin",
          name: "Admin",
          org_id: bouncerOrgId,
          org_name: "Rename Team",
          role: "admin",
          roles: ["admin"],
          permissions: ["site:manage"],
        }),
      });

      const flamingoOrgId = await deriveOrgId(BOUNCER_ISSUER, `org|${bouncerOrgId}`);

      // Trigger initial provisioning -> mirrors `old-team`
      const createDbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/sites`, {
        method: "POST",
        headers: sameOriginHeaders(cookie, true),
        body: JSON.stringify({ name: "Ops Board" }),
      });
      expect(createDbRes.status).toBe(201);
      const dbMeta = (await createDbRes.json()) as { id: string; slug: string };
      expect(await env.ORG_DO.getByName(doNames.org(flamingoOrgId)).getOrgSlug()).toBe("old-team");

      // Deploy a root page via Git so `/s/<orgSlug>/<dbSlug>/` serves 200 end-to-end
      const ownerUid = await deriveUserId(BOUNCER_ISSUER, "usr_rename_admin");
      await deployTestSiteDo(
        env.DATABASE_DO.getByName(doNames.site(flamingoOrgId, dbMeta.id)),
        {
          orgId: flamingoOrgId,
          principalType: "user",
          uid: ownerUid,
          issuer: BOUNCER_ISSUER,
          member: { id: `mem_${flamingoOrgId}:${ownerUid}`, roles: ["admin"], siteGrants: ["*"] },
          siteRoles: ["owner"],
          agent: null,
          session: null,
          claims: { name: "Admin" },
          scopes: ["*"],
        },
        { "index.html": "<!doctype html><h1>Ops Board</h1>" },
      );

      // `/s/old-team/<dbSlug>/` resolves immediately from the primed Worker routing cache (zero listOrgs calls)
      const oldSiteRes = await SELF.fetch(`${APP_ORIGIN}/s/old-team/${dbMeta.slug}/`, {
        headers: { Cookie: cookie },
      });
      expect(oldSiteRes.status).toBe(200);

      // Update org slug via Console API -> mirrors `new-team` to OrgDO and refreshes Worker routing cache
      const patchRes = await SELF.fetch(`${APP_ORIGIN}/api/console/orgs/${bouncerOrgId}`, {
        method: "PATCH",
        headers: sameOriginHeaders(cookie, true),
        body: JSON.stringify({ slug: "new-team" }),
      });
      expect(patchRes.status).toBe(200);

      expect(await env.ORG_DO.getByName(doNames.org(flamingoOrgId)).getOrgSlug()).toBe("new-team");

      // New short URL resolves immediately; old slug no longer resolves from stale cache
      const newSiteRes = await SELF.fetch(`${APP_ORIGIN}/s/new-team/${dbMeta.slug}/`, {
        headers: { Cookie: cookie },
      });
      expect(newSiteRes.status).toBe(200);
      const staleSiteRes = await SELF.fetch(`${APP_ORIGIN}/s/old-team/${dbMeta.slug}/`, {
        headers: { Cookie: cookie },
      });
      expect(staleSiteRes.status).toBe(404);

      // Database slug API immediately reflects the new org slug
      const slugRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/sites/${encodeURIComponent(dbMeta.id)}/slug`,
        { headers: sameOriginHeaders(cookie) },
      );
      expect(slugRes.status).toBe(200);
      const slugInfo = (await slugRes.json()) as { orgSlug: string | null; canonicalUrl: string };
      expect(slugInfo.orgSlug).toBe("new-team");
      expect(slugInfo.canonicalUrl).toBe(`${APP_ORIGIN}/s/new-team/${dbMeta.slug}/`);

      // Direct in-isolate check: updateBouncerOrg invalidates stale cache and primes the new slug
      const directSession = {
        userId: "usr_rename_direct",
        orgId: flamingoOrgId,
        issuer: BOUNCER_ISSUER,
        bouncerSub: "usr_rename_admin",
        name: "Admin",
        username: null,
        roles: ["admin", "member"],
        permissions: ["site:manage"],
        bouncerOrgId,
        orgName: "Rename Team",
        orgSlug: "new-team",
        appAdmin: false,
        sessionId: null,
        impersonating: null,
        temporary: false,
        temporaryExpiresAt: null,
      };
      await updateBouncerOrg(env, APP_ORIGIN, directSession, bouncerOrgId, { slug: "final-team" });
      expect(await env.ORG_DO.getByName(doNames.org(flamingoOrgId)).getOrgSlug()).toBe("final-team");
      expect(
        await resolveOrgIdBySlug(env, "final-team", APP_ORIGIN, { listOrgs: async () => [] }),
      ).toBe(flamingoOrgId);
      // Isolates that know nothing find the rename in the slugs' own lookup objects.
      const lookup = (slug: string) => env.USER_DO.getByName(doNames.orgSlug(slug)).resolveOrgSlug();
      expect(await lookup("final-team")).toBe(flamingoOrgId);
      expect(await lookup("new-team")).toBeNull();
      expect(
        await resolveOrgIdBySlug(env, "new-team", APP_ORIGIN, { listOrgs: async () => [] }),
      ).toBeNull();
    } finally {
      restore();
    }
  });

  it("skips getOrg completely on warm-path provisionBouncerIdentity even after slug cache expiry (M1/M2)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const bouncerOrgId = "org_warm_zero_getorg";
      const orgId = await deriveOrgId(BOUNCER_ISSUER, `org|${bouncerOrgId}`);
      let getOrgCalls = 0;
      fakeBouncer.onApi("GET", `/api/v1/orgs/${bouncerOrgId}`, () => {
        getOrgCalls++;
        return Response.json({
          object: "organization",
          id: bouncerOrgId,
          name: "Warm Org",
          slug: "warm-org",
          domains: [],
          auto_join_domains: false,
          auto_domain_org: false,
          metadata: {},
          created_at: 1_700_000_000,
          updated_at: 1_700_000_000,
          membership: null,
        });
      });

      const session = {
        userId: "usr_warm_1",
        orgId,
        issuer: BOUNCER_ISSUER,
        bouncerSub: "sub_warm_1",
        name: "Warm User",
        username: null,
        roles: ["admin", "member"],
        permissions: [],
        bouncerOrgId,
        orgName: "Warm Org",
        orgSlug: null,
        appAdmin: false,
        sessionId: null,
        impersonating: null,
        temporary: false,
        temporaryExpiresAt: null,
      };

      // Cold isolate provisions once and calls getOrg once
      await provisionBouncerIdentity(env, session, APP_ORIGIN);
      expect(getOrgCalls).toBe(1);
      expect(await env.ORG_DO.getByName(doNames.org(orgId)).getOrgSlug()).toBe("warm-org");

      // Even if the org-slug cache is invalidated/expired, warm provisionBouncerIdentity returns
      // immediately BEFORE calling resolveBouncerOrgSlug -> ZERO getOrg calls!
      invalidateBouncerOrgSlugCache(BOUNCER_ISSUER, bouncerOrgId);
      await provisionBouncerIdentity(env, session, APP_ORIGIN);
      expect(getOrgCalls).toBe(1);

      // Transient getOrg failure in resolveBouncerOrgSlug preserves a previously cached valid slug
      setCachedBouncerOrgSlug(BOUNCER_ISSUER, bouncerOrgId, "warm-org", -1);
      fakeBouncer.onApi("GET", `/api/v1/orgs/${bouncerOrgId}`, () => {
        getOrgCalls++;
        return new Response("upstream unavailable", { status: 503 });
      });
      const preserved = await resolveBouncerOrgSlug(env, BOUNCER_ISSUER, bouncerOrgId, APP_ORIGIN);
      expect(preserved).toBe("warm-org");
      expect(getOrgCalls).toBe(2);
    } finally {
      restore();
    }
  });

  it("never overwrites an existing slug on stale-isolate provisioning, never primes routing from provision, and never promotes temp orgs (M3/L1)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const bouncerOrgId = "org_stale_isolate";
      const orgId = await deriveOrgId(BOUNCER_ISSUER, `org|${bouncerOrgId}`);
      const orgStub = env.ORG_DO.getByName(doNames.org(orgId));

      // Uninitialized OrgDO returns updated: false without creating a row
      expect(await orgStub.setOrgSlug("ghost-slug")).toEqual({ updated: false, orgSlug: null });

      // Initialize org with authoritative renamed slug `renamed-org`
      await orgStub.initOrg({
        orgId,
        name: "Renamed Org",
        slug: "renamed-org",
        opsLimit: 100_000,
        bouncerOrgId,
      });

      // Invalid slug is rejected without overwriting
      expect(await orgStub.setOrgSlug("www", { onlyIfMissing: false })).toEqual({
        updated: false,
        orgSlug: "renamed-org",
      });

      // onlyIfMissing: true refuses to overwrite an existing slug
      expect(await orgStub.setOrgSlug("stale-old-slug", { onlyIfMissing: true })).toEqual({
        updated: false,
        orgSlug: "renamed-org",
      });

      // Stale isolate provisioning with an old claim orgSlug neither overwrites OrgDO nor primes routing cache
      clearBouncerIdentityCaches();
      clearOrgSlugCache();
      await provisionBouncerIdentity(
        env,
        {
          userId: "usr_stale_1",
          orgId,
          issuer: BOUNCER_ISSUER,
          bouncerSub: "sub_stale_1",
          name: "Stale User",
          username: null,
          roles: ["member"],
          permissions: [],
          bouncerOrgId,
          orgName: "Renamed Org",
          orgSlug: "stale-old-slug",
          appAdmin: false,
          sessionId: null,
          impersonating: null,
          temporary: false,
          temporaryExpiresAt: null,
        },
        APP_ORIGIN,
      );
      expect(await orgStub.getOrgSlug()).toBe("renamed-org");
      expect(
        await resolveOrgIdBySlug(env, "stale-old-slug", APP_ORIGIN, { listOrgs: async () => [] }),
      ).toBeNull();

      // Temporary org stays temporary when setOrgSlug is called (L1)
      const tempOrgId = await deriveOrgId(BOUNCER_ISSUER, "org|org_temp_slug_safe");
      const tempStub = env.ORG_DO.getByName(doNames.org(tempOrgId));
      const initTemp = await tempStub.initOrg({
        orgId: tempOrgId,
        name: "Temp Workspace",
        temporary: true,
        temporaryExpiresAt: Date.now() + 3_600_000,
      });
      expect(initTemp.temporary).toBe(true);
      expect(await tempStub.setOrgSlug("temp-slug", { onlyIfMissing: false })).toEqual({
        updated: true,
        orgSlug: "temp-slug",
      });
      const tempRow = await runInDurableObject(tempStub, (_instance, state) =>
        state.storage.sql
          .exec<{ temporary: number; plan: string; org_slug: string | null }>(
            "SELECT temporary, plan, org_slug FROM _org_meta LIMIT 1",
          )
          .toArray()[0]!,
      );
      expect(tempRow).toEqual({ temporary: 1, plan: "temporary", org_slug: "temp-slug" });
    } finally {
      restore();
    }
  });

  it("swallows OrgDO mirror errors on createBouncerOrg/updateBouncerOrg (M4) and clears org_slug on deleteBouncerOrgAsApp (L2)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const bouncerOrgId = "org_mirror_resilient";
      const flamingoOrgId = await deriveOrgId(BOUNCER_ISSUER, `org|${bouncerOrgId}`);
      const orgStub = env.ORG_DO.getByName(doNames.org(flamingoOrgId));
      await orgStub.initOrg({
        orgId: flamingoOrgId,
        name: "Resilient Org",
        slug: "initial-slug",
        opsLimit: 100_000,
        bouncerOrgId,
      });

      fakeBouncer.onApi("POST", "/api/v1/orgs", () =>
        Response.json({
          object: "organization",
          id: bouncerOrgId,
          name: "Resilient Org",
          slug: "created-slug",
          domains: [],
          auto_join_domains: false,
          auto_domain_org: false,
          metadata: {},
          created_at: 1_700_000_000,
          updated_at: 1_700_000_000,
        }),
      );
      fakeBouncer.onApi("PATCH", `/api/v1/orgs/${bouncerOrgId}`, () =>
        Response.json({
          object: "organization",
          id: bouncerOrgId,
          name: "Resilient Org",
          slug: "updated-slug",
          domains: [],
          auto_join_domains: false,
          auto_domain_org: false,
          metadata: {},
          created_at: 1_700_000_000,
          updated_at: 1_700_000_001,
        }),
      );
      fakeBouncer.onApi("DELETE", `/api/v1/orgs/${bouncerOrgId}`, () =>
        Response.json({ deleted: true, id: bouncerOrgId }),
      );

      // Wrap env with a failing ORG_DO.setOrgSlug to prove Bouncer create/update never fail on DO error (M4)
      const failingOrgEnv: Env = {
        ...env,
        ORG_DO: {
          getByName: () => ({
            setOrgSlug: async () => {
              throw new Error("simulated DO outage");
            },
          }),
        } as unknown as Env["ORG_DO"],
      };

      const session = {
        userId: "usr_resilient_1",
        orgId: flamingoOrgId,
        issuer: BOUNCER_ISSUER,
        bouncerSub: "sub_resilient_1",
        name: "Resilient Admin",
        username: null,
        roles: ["admin", "member"],
        permissions: [],
        bouncerOrgId,
        orgName: "Resilient Org",
        orgSlug: "initial-slug",
        appAdmin: true,
        sessionId: null,
        impersonating: null,
        temporary: false,
        temporaryExpiresAt: null,
      };

      const created = await createBouncerOrg(failingOrgEnv, APP_ORIGIN, session, {
        name: "Resilient Org",
        slug: "created-slug",
      });
      expect(created.slug).toBe("created-slug");

      const updated = await updateBouncerOrg(failingOrgEnv, APP_ORIGIN, session, bouncerOrgId, {
        slug: "updated-slug",
      });
      expect(updated.slug).toBe("updated-slug");

      // Normal deleteBouncerOrgAsApp clears org_slug in OrgDO (L2)
      expect(await orgStub.getOrgSlug()).toBe("initial-slug");
      const deleted = await deleteBouncerOrgAsApp(env, APP_ORIGIN, bouncerOrgId);
      expect(deleted).toEqual({ deleted: true, id: bouncerOrgId });
      expect(await orgStub.getOrgSlug()).toBeNull();
    } finally {
      restore();
    }
  });
});
