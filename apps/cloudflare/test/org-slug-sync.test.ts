import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { doNames } from "@flamingo/protocol";
import { env } from "./env.ts";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";
import {
  clearBouncerIdentityCaches,
  deriveOrgId,
  provisionBouncerIdentity,
  syncBouncerIdentityToDos,
} from "../src/bouncer/identity.ts";
import { updateBouncerOrg } from "../src/bouncer/orgs.ts";
import { clearOrgSlugCache, resolveOrgIdBySlug } from "../src/sites/routing.ts";
import { formatSiteUrl, resolveDatabaseSiteUrl } from "../src/lib/site-url.ts";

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
      orgId: "tnt_abc",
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
    expect(resolveDatabaseSiteUrl({ ...base, siteRoute: "/docs/index.html" })).toBe(
      "https://flamingo.semistrict.com/s/acme/tracker/docs/index.html",
    );

    expect(
      formatSiteUrl(
        {
          SITE_SUBDOMAIN_BASE: "flamingo.semistrict.com",
          PUBLIC_ORIGIN: "https://flamingo.semistrict.com",
        },
        {
          orgId: "tnt_abc",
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
          permissions: ["db:manage"],
        }),
      });

      // Creating a database runs readBouncerSession -> provisionBouncerIdentity -> getOrg once
      const createRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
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
        `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(created.id)}/slug`,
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
          permissions: ["db:manage"],
        }),
      });

      const flamingoOrgId = await deriveOrgId(BOUNCER_ISSUER, `org|${bouncerOrgId}`);

      // Trigger initial provisioning -> mirrors `old-team`
      const createDbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
        method: "POST",
        headers: sameOriginHeaders(cookie, true),
        body: JSON.stringify({ name: "Ops Board" }),
      });
      expect(createDbRes.status).toBe(201);
      const dbMeta = (await createDbRes.json()) as { id: string; slug: string };
      expect(await env.ORG_DO.getByName(doNames.org(flamingoOrgId)).getOrgSlug()).toBe("old-team");

      // Publish a root page so `/s/<orgSlug>/<dbSlug>/` serves 200 end-to-end
      const pageRes = await SELF.fetch(
        `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/pages`,
        {
          method: "POST",
          headers: sameOriginHeaders(cookie, true),
          body: JSON.stringify({
            route: "/index.html",
            contentType: "text/html; charset=utf-8",
            body: "<!doctype html><h1>Ops Board</h1>",
          }),
        },
      );
      expect(pageRes.status).toBe(201);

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
        `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/slug`,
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
        permissions: ["db:manage"],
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
      expect(
        await resolveOrgIdBySlug(env, "new-team", APP_ORIGIN, { listOrgs: async () => [] }),
      ).toBeNull();
    } finally {
      restore();
    }
  });
});
