import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendSlugSuffix,
  createId,
  doNames,
  isReservedSubdomain,
  isValidSlug,
  MAX_SLUG_LENGTH,
  slugifyName,
} from "@flamingo/protocol";
import {
  buildSubdomainSetCookies,
  formatSiteUrl,
  normalizeSubdomainBase,
  parseSubdomainHost,
  resolveSessionCookieDomain,
  scopeSetCookieToDomain,
  withSubdomainSessionCookie,
} from "../src/lib/site-url.ts";
import {
  clearOrgSlugCache,
  parseSiteRoute,
  primeOrgSlugCache,
  resolveOrgIdBySlug,
} from "../src/sites/routing.ts";
import { handleSitePageRequest } from "../src/sites/pages.ts";
import type { ShellConfig } from "../src/sites/shell-config.ts";
import type { Env } from "../src/env.ts";
import { env } from "./env.ts";
import { failure, setup } from "./code-setup.ts";

function parseShellConfig(html: string): ShellConfig {
  const match = /<script type="application\/json" id="flamingo-shell-config">(.*?)<\/script>/.exec(html);
  if (!match) throw new Error("Missing flamingo-shell-config script tag");
  return JSON.parse(match[1]!) as ShellConfig;
}

async function publishSimpleSite(
  label: string,
  opts?: { orgSlug?: string; dbName?: string; dbSlug?: string; heading?: string },
) {
  const t = await setup(label);
  const orgId = t.owner.orgId;
  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  if (opts?.orgSlug) {
    await orgStub.setOrgSlug(opts.orgSlug);
  }
  const db = opts?.dbName
    ? await orgStub.createDatabase({ name: opts.dbName, ownerId: t.owner.uid, ...(opts.dbSlug ? { slug: opts.dbSlug } : {}) })
    : { id: t.databaseId, name: `code-${label}` };
  if (!opts?.dbName && opts?.dbSlug) {
    await orgStub.setDatabaseSlug(db.id, opts.dbSlug);
  }
  const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, db.id));
  await dbStub.createRecord(
    t.owner,
    "flamingo:pages",
    {
      route: "/",
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><h1>${opts?.heading ?? label}</h1>`,
    },
    { id: "index" },
  );
  const { apiKey } = await orgStub.issueApiKey({
    principalId: t.member.uid!,
    principalType: "user",
    scopes: ["data:read", "data:write"],
  });
  const dbSlug = (await orgStub.getDatabaseSlug(db.id))!;
  return { ...t, orgId, orgStub, databaseId: db.id, dbStub, dbSlug, apiKey };
}

afterEach(() => {
  clearOrgSlugCache();
});

describe("slug primitives (@flamingo/protocol)", () => {
  it("normalizes arbitrary names into lowercase DNS-safe slugs", () => {
    expect(slugifyName("Issue Tracker")).toBe("issue-tracker");
    expect(slugifyName("  Café & Über App!!  ")).toBe("cafe-uber-app");
    expect(slugifyName("Q4_2026 / Roadmap")).toBe("q4-2026-roadmap");
    expect(slugifyName("___---___")).toBe("site");
    expect(slugifyName("🎉🚀")).toBe("site");

    const veryLong = slugifyName("a".repeat(80));
    expect(veryLong.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(isValidSlug(veryLong)).toBe(true);

    const hyphenAtBoundary = slugifyName(`${"a".repeat(47)} bbb`);
    expect(hyphenAtBoundary.endsWith("-")).toBe(false);
    expect(isValidSlug(hyphenAtBoundary)).toBe(true);
  });

  it("blocks reserved subdomains, system paths, and punycode labels", () => {
    const reserved = [
      "www",
      "api",
      "app",
      "console",
      "auth",
      "admin",
      "sync",
      "mcp",
      "docs",
      "static",
      "assets",
      "cdn",
      "status",
      "mail",
      "staging",
      "preview",
      "dev",
      "test",
      "rpc",
      "sites",
      "sandbox",
      "s",
      "v1",
      "settings",
      "templates",
      "inbox",
      "databases",
      "folders",
      "secrets",
      "xn--bcher-kva",
    ];
    for (const name of reserved) {
      expect(isReservedSubdomain(name), `expected '${name}' to be reserved`).toBe(true);
      expect(isValidSlug(name), `expected '${name}' to be rejected by isValidSlug`).toBe(false);
      const safe = slugifyName(name);
      expect(isValidSlug(safe), `expected slugifyName('${name}') -> '${safe}' to be valid`).toBe(true);
      expect(isReservedSubdomain(safe)).toBe(false);
    }
  });

  it("validates format constraints and suffix truncation", () => {
    expect(isValidSlug("acme")).toBe(true);
    expect(isValidSlug("acme-corp-1")).toBe(true);
    expect(isValidSlug("x")).toBe(true);
    expect(isValidSlug("My-App")).toBe(false);
    expect(isValidSlug("-leading")).toBe(false);
    expect(isValidSlug("trailing-")).toBe(false);
    expect(isValidSlug("has_underscore")).toBe(false);
    expect(isValidSlug("has.dot")).toBe(false);
    expect(isValidSlug("a".repeat(MAX_SLUG_LENGTH + 1))).toBe(false);

    const suffixed = appendSlugSuffix("a".repeat(MAX_SLUG_LENGTH), 42);
    expect(suffixed.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(suffixed.endsWith("-42")).toBe(true);
    expect(isValidSlug(suffixed)).toBe(true);
  });
});

describe("formatSiteUrl, subdomain host parser, and cookie domain safety", () => {
  it("formats subdomain, short-path, and canonical fallback URLs", () => {
    const ids = { orgId: "tnt_abc123", databaseId: "db_01MA3G2N7B0CBY2BMBSY5ZJ111" };

    // 1. Subdomain mode when SITE_SUBDOMAIN_BASE and both slugs are present
    expect(
      formatSiteUrl(
        { SITE_SUBDOMAIN_BASE: "flamingo.semistrict.com", PUBLIC_ORIGIN: "https://flamingo.semistrict.com" },
        { ...ids, orgSlug: "acme", dbSlug: "tracker" },
      ),
    ).toBe("https://acme.flamingo.semistrict.com/tracker/");

    expect(
      formatSiteUrl(
        { SITE_SUBDOMAIN_BASE: "flamingo.semistrict.com" },
        { ...ids, orgSlug: "acme", dbSlug: "tracker", route: "/issues/42" },
      ),
    ).toBe("https://acme.flamingo.semistrict.com/tracker/issues/42");

    // 2. Zero-config /s/ short-path fallback when no SITE_SUBDOMAIN_BASE is configured
    expect(
      formatSiteUrl(
        {},
        { origin: "http://localhost:8787", ...ids, orgSlug: "acme", dbSlug: "tracker" },
      ),
    ).toBe("http://localhost:8787/s/acme/tracker/");

    expect(
      formatSiteUrl(
        { PUBLIC_ORIGIN: "https://selfhosted.example.com" },
        { ...ids, orgSlug: "acme", dbSlug: "tracker", route: "dashboard" },
      ),
    ).toBe("https://selfhosted.example.com/s/acme/tracker/dashboard");

    // 3. Canonical immutable fallback when slugs are missing or reserved
    expect(
      formatSiteUrl(
        { SITE_SUBDOMAIN_BASE: "flamingo.semistrict.com", PUBLIC_ORIGIN: "https://flamingo.semistrict.com" },
        { ...ids, orgSlug: "acme" },
      ),
    ).toBe("https://flamingo.semistrict.com/sites/tnt_abc123/db_01MA3G2N7B0CBY2BMBSY5ZJ111/");

    expect(
      formatSiteUrl(
        { SITE_SUBDOMAIN_BASE: "flamingo.semistrict.com", PUBLIC_ORIGIN: "https://flamingo.semistrict.com" },
        { ...ids, orgSlug: "www", dbSlug: "tracker" },
      ),
    ).toBe("https://flamingo.semistrict.com/sites/tnt_abc123/db_01MA3G2N7B0CBY2BMBSY5ZJ111/");
  });

  it("validates subdomain bases and rejects localhost, IPs, and public suffixes", () => {
    expect(normalizeSubdomainBase("flamingo.semistrict.com")).toBe("flamingo.semistrict.com");
    expect(normalizeSubdomainBase("https://Flamingo.Semistrict.com/")).toBe("flamingo.semistrict.com");
    expect(normalizeSubdomainBase(".flamingo.semistrict.com")).toBe("flamingo.semistrict.com");

    expect(normalizeSubdomainBase("localhost")).toBeNull();
    expect(normalizeSubdomainBase("app.localhost")).toBeNull();
    expect(normalizeSubdomainBase("127.0.0.1")).toBeNull();
    expect(normalizeSubdomainBase("[::1]")).toBeNull();
    expect(normalizeSubdomainBase("com")).toBeNull();
    expect(normalizeSubdomainBase("workers.dev")).toBeNull();
    expect(normalizeSubdomainBase("pages.dev")).toBeNull();
    expect(normalizeSubdomainBase("co.uk")).toBeNull();
    expect(normalizeSubdomainBase("vercel.app")).toBeNull();
  });

  it("parses valid org subdomains while ignoring apex, nested, and reserved subdomains", () => {
    expect(parseSubdomainHost("acme.flamingo.semistrict.com", "flamingo.semistrict.com")).toEqual({
      orgSlug: "acme",
      baseHost: "flamingo.semistrict.com",
    });
    expect(parseSubdomainHost("flamingo.semistrict.com", "flamingo.semistrict.com")).toBeNull();
    expect(parseSubdomainHost("www.flamingo.semistrict.com", "flamingo.semistrict.com")).toBeNull();
    expect(parseSubdomainHost("api.flamingo.semistrict.com", "flamingo.semistrict.com")).toBeNull();
    expect(parseSubdomainHost("admin.flamingo.semistrict.com", "flamingo.semistrict.com")).toBeNull();
    expect(parseSubdomainHost("xn--evil.flamingo.semistrict.com", "flamingo.semistrict.com")).toBeNull();
    expect(parseSubdomainHost("a.b.flamingo.semistrict.com", "flamingo.semistrict.com")).toBeNull();
    expect(parseSubdomainHost("acme.otherdomain.com", "flamingo.semistrict.com")).toBeNull();
  });

  it("scopes session cookies safely to .baseHost on HTTPS only and preserves host-only precedence", () => {
    const httpsApex = new URL("https://flamingo.semistrict.com/auth/me");
    const httpsSub = new URL("https://acme.flamingo.semistrict.com/tracker/");
    const httpLocal = new URL("http://localhost:8787/auth/me");
    const unrelatedHost = new URL("https://preview-123.workers.dev/auth/me");

    const envCfg = { SITE_SUBDOMAIN_BASE: "flamingo.semistrict.com" };
    expect(resolveSessionCookieDomain(envCfg, httpsApex)).toBe("flamingo.semistrict.com");
    expect(resolveSessionCookieDomain(envCfg, httpsSub)).toBe("flamingo.semistrict.com");
    expect(resolveSessionCookieDomain(envCfg, httpLocal)).toBeNull();
    expect(resolveSessionCookieDomain(envCfg, unrelatedHost)).toBeNull();
    expect(resolveSessionCookieDomain({ SESSION_COOKIE_DOMAIN: "workers.dev" }, unrelatedHost)).toBeNull();

    // Rewrites __Host-bouncer_session -> __Secure-bouncer_session with Domain=.baseHost, never touches state cookies
    const scoped = scopeSetCookieToDomain(
      "__Host-bouncer_session=bws1.abc; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax; Secure",
      "flamingo.semistrict.com",
    );
    expect(scoped).toBe(
      "__Secure-bouncer_session=bws1.abc; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax; Secure; Domain=.flamingo.semistrict.com",
    );
    expect(
      scopeSetCookieToDomain(
        "__Host-bouncer_state_xyz=abc; Path=/; Max-Age=600; HttpOnly; SameSite=Lax; Secure",
        "flamingo.semistrict.com",
      ),
    ).toBeNull();

    const emitted = buildSubdomainSetCookies(
      ["__Host-bouncer_session=bws1.new; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax; Secure"],
      envCfg,
      httpsApex,
    );
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toContain("__Secure-bouncer_session=bws1.new");
    expect(emitted[1]).toContain("Domain=.flamingo.semistrict.com");

    // Subdomain request carrying __Secure-bouncer_session is bridged for verification
    const subReq = new Request("https://acme.flamingo.semistrict.com/tracker/", {
      headers: { Cookie: "__Secure-bouncer_session=bws1.shared" },
    });
    const bridged = withSubdomainSessionCookie(subReq, envCfg, httpsSub);
    expect(bridged.headers.get("Cookie")).toContain("__Host-bouncer_session=bws1.shared");

    // Existing __Host-bouncer_session on apex is NEVER overridden by __Secure-bouncer_session
    const apexReq = new Request("https://flamingo.semistrict.com/auth/me", {
      headers: { Cookie: "__Host-bouncer_session=bws1.host; __Secure-bouncer_session=bws1.tossed" },
    });
    const unchanged = withSubdomainSessionCookie(apexReq, envCfg, httpsApex);
    expect(unchanged.headers.get("Cookie")).toBe(
      "__Host-bouncer_session=bws1.host; __Secure-bouncer_session=bws1.tossed",
    );
  });
});

describe("parseSiteRoute (pure host + path router)", () => {
  it("parses subdomain, /s/, /sites/, and /sandbox/ routes accurately", () => {
    expect(parseSiteRoute(new URL("https://acme.flamingo.test/tracker/issues/1"), "flamingo.test")).toEqual({
      kind: "subdomain",
      orgSlug: "acme",
      appSlug: "tracker",
      route: "issues/1",
      baseHost: "flamingo.test",
      siteBase: "/tracker",
    });

    // Preserves uppercase ULID case for raw db_... IDs on subdomains and /s/
    expect(parseSiteRoute(new URL("https://acme.flamingo.test/db_01MA3G2N7B/"), "flamingo.test")).toEqual({
      kind: "subdomain",
      orgSlug: "acme",
      appSlug: "db_01MA3G2N7B",
      route: "",
      baseHost: "flamingo.test",
      siteBase: "/db_01MA3G2N7B",
    });

    expect(parseSiteRoute(new URL("http://localhost:8787/s/acme/tracker/board"), undefined)).toEqual({
      kind: "short",
      orgSlug: "acme",
      appSlug: "tracker",
      route: "board",
      siteBase: "/s/acme/tracker",
    });

    expect(parseSiteRoute(new URL("https://flamingo.test/sites/tnt_1/db_2/hello"), "flamingo.test")).toEqual({
      kind: "canonical",
      orgId: "tnt_1",
      databaseId: "db_2",
      route: "hello",
      siteBase: "/sites/tnt_1/db_2",
    });

    expect(parseSiteRoute(new URL("https://acme.flamingo.test/sandbox/tok_123/app.js"), "flamingo.test")).toEqual({
      kind: "sandbox",
      token: "tok_123",
      route: "app.js",
    });

    // Ignores reserved subdomains, reserved system routes, and static filenames
    expect(parseSiteRoute(new URL("https://www.flamingo.test/tracker/"), "flamingo.test")).toBeNull();
    expect(parseSiteRoute(new URL("https://api.flamingo.test/tracker/"), "flamingo.test")).toBeNull();
    expect(parseSiteRoute(new URL("https://acme.flamingo.test/v1/orgs/tnt_1/dbs/db_1/realtime"), "flamingo.test")).toBeNull();
    expect(parseSiteRoute(new URL("https://acme.flamingo.test/secrets/tnt_1/db_1/tok"), "flamingo.test")).toBeNull();
    expect(parseSiteRoute(new URL("https://acme.flamingo.test/rpc"), "flamingo.test")).toBeNull();
    expect(parseSiteRoute(new URL("https://acme.flamingo.test/favicon.ico"), "flamingo.test")).toBeNull();
    expect(parseSiteRoute(new URL("https://flamingo.test/s/www/tracker/"), "flamingo.test")).toBeNull();
    expect(parseSiteRoute(new URL("https://flamingo.test/s/acme/api/"), "flamingo.test")).toBeNull();
  });
});

describe("OrgDO database & organization slugs", () => {
  it("auto-generates unique slugs, disambiguates collisions, validates updates, and frees slugs on delete", async () => {
    const orgId = createId("org");
    const ownerId = createId("user");
    const org = env.ORG_DO.getByName(doNames.org(orgId));
    await org.initOrg({ orgId, name: "Acme Engineering", slug: "acme-eng", opsLimit: 100_000 });
    expect(await org.getOrgSlug()).toBe("acme-eng");

    const db1 = await org.createDatabase({ name: "Issue Tracker", ownerId });
    const db2 = await org.createDatabase({ name: "Issue Tracker", ownerId });
    const db3 = await org.createDatabase({ name: "Issue Tracker", ownerId });

    expect(await org.getDatabaseSlug(db1.id)).toBe("issue-tracker");
    expect(await org.getDatabaseSlug(db2.id)).toBe("issue-tracker-2");
    expect(await org.getDatabaseSlug(db3.id)).toBe("issue-tracker-3");

    expect(await org.resolveDatabaseSlug("issue-tracker")).toEqual({ databaseId: db1.id, slug: "issue-tracker" });
    expect(await org.resolveDatabaseSlug("issue-tracker-2")).toEqual({ databaseId: db2.id, slug: "issue-tracker-2" });
    expect(await org.resolveDatabaseSlug(db1.id)).toEqual({ databaseId: db1.id, slug: "issue-tracker" });

    // Reserved database slug is disambiguated on auto-create and rejected on explicit update
    const dbApi = await org.createDatabase({ name: "API", ownerId });
    expect(await org.getDatabaseSlug(dbApi.id)).toBe("api-site");
    expect((await failure(org.setDatabaseSlug(dbApi.id, "api"))).code).toBe("INVALID_QUERY");
    expect((await failure(org.setDatabaseSlug(dbApi.id, "issue-tracker"))).code).toBe("VERSION_CONFLICT");

    // Updating slug succeeds and frees the previous slug
    expect(await org.setDatabaseSlug(db2.id, "bugs")).toEqual({ databaseId: db2.id, slug: "bugs" });
    expect(await org.resolveDatabaseSlug("bugs")).toEqual({ databaseId: db2.id, slug: "bugs" });
    expect(await org.resolveDatabaseSlug("issue-tracker-2")).toBeNull();

    // Display-name rename keeps the URL slug stable
    await org.renameDatabase({ databaseId: db1.id, name: "Renamed Display Title" });
    expect(await org.getDatabaseSlug(db1.id)).toBe("issue-tracker");

    // Deleting a database frees its slug for reuse
    await org.deleteDatabase({ databaseId: db2.id, confirmDatabaseId: db2.id });
    expect(await org.resolveDatabaseSlug("bugs")).toBeNull();
    const db4 = await org.createDatabase({ name: "Bugs", ownerId });
    expect(await org.getDatabaseSlug(db4.id)).toBe("bugs");
  });

  it("backfills slugs for pre-existing databases lacking _database_slugs entries", async () => {
    const orgId = createId("org");
    const ownerId = createId("user");
    const org = env.ORG_DO.getByName(doNames.org(orgId));
    await org.initOrg({ orgId, name: "Legacy Org", opsLimit: 100_000 });
    const db = await org.createDatabase({ name: "Legacy App", ownerId });

    // Simulate a legacy row present before _database_slugs existed
    await runInDurableObject(org, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM _database_slugs WHERE database_id = ?", db.id);
    });
    expect(await org.getDatabaseSlug(db.id)).toBeNull();

    // Re-running provisionDatabase for the existing ID (or constructor migration) backfills cleanly
    await org.provisionDatabase({ id: db.id, name: "Legacy App", ownerId });
    expect(await org.getDatabaseSlug(db.id)).toBe("legacy-app");
  });
});

describe("end-to-end subdomain, /s/, and /sites/ hosted site routing", () => {
  it("serves org subdomain, /s/ fallback, and canonical /sites/ with opaque-origin sandbox CSP intact", async () => {
    const acme = await publishSimpleSite("sub-acme", {
      orgSlug: "acme",
      dbName: "Issue Tracker",
      heading: "Acme Issues",
    });
    primeOrgSlugCache(env, "acme", acme.orgId);

    const subEnv: Env = {
      ...env,
      PUBLIC_ORIGIN: "https://flamingo.test",
      SITE_SUBDOMAIN_BASE: "flamingo.test",
    };

    // 1. Subdomain URL: https://acme.flamingo.test/issue-tracker/
    const subUrl = new URL("https://acme.flamingo.test/issue-tracker/");
    const subRes = await handleSitePageRequest(
      new Request(subUrl, { headers: { Authorization: `Bearer ${acme.apiKey}` } }),
      subEnv,
      subUrl,
    );
    expect(subRes?.status).toBe(200);
    const subCsp = subRes!.headers.get("Content-Security-Policy")!;
    expect(subCsp).toContain("frame-ancestors 'self'");
    expect(subCsp).toContain("connect-src 'self' wss://acme.flamingo.test");
    const subHtml = await subRes!.text();
    expect(subHtml).toContain('sandbox="allow-scripts allow-forms allow-modals"');
    expect(subHtml).not.toContain("allow-same-origin");
    const subConfig = parseShellConfig(subHtml);
    expect(subConfig).toMatchObject({
      orgId: acme.orgId,
      databaseId: acme.databaseId,
      siteBase: "/issue-tracker",
      apiBase: `/v1/orgs/${acme.orgId}/dbs/${acme.databaseId}`,
      realtimeUrl: `wss://acme.flamingo.test/v1/orgs/${acme.orgId}/dbs/${acme.databaseId}/realtime`,
    });

    // Sandbox iframe served on the SAME subdomain origin with strict opaque-origin CSP
    const sandboxUrl = new URL(`https://acme.flamingo.test${subConfig.sandboxBase}/`);
    const sandboxRes = await handleSitePageRequest(new Request(sandboxUrl), subEnv, sandboxUrl);
    expect(sandboxRes?.status).toBe(200);
    const sandboxCspHeader = sandboxRes!.headers.get("Content-Security-Policy")!;
    expect(sandboxCspHeader).toMatch(/^sandbox allow-scripts allow-forms allow-modals; /);
    expect(sandboxCspHeader).not.toContain("allow-same-origin");
    expect(sandboxCspHeader).toContain("connect-src 'none'");
    expect(sandboxCspHeader).toContain("frame-ancestors 'self'");
    expect(await sandboxRes!.text()).toContain("<h1>Acme Issues</h1>");

    // 2. Raw db_... ID also works on the org subdomain
    const rawIdUrl = new URL(`https://acme.flamingo.test/${acme.databaseId}/`);
    const rawIdRes = await handleSitePageRequest(
      new Request(rawIdUrl, { headers: { Authorization: `Bearer ${acme.apiKey}` } }),
      subEnv,
      rawIdUrl,
    );
    expect(rawIdRes?.status).toBe(200);
    expect(parseShellConfig(await rawIdRes!.text()).databaseId).toBe(acme.databaseId);

    // 3. Zero-config /s/<orgSlug>/<appSlug>/ fallback works without SITE_SUBDOMAIN_BASE (e.g. localhost)
    const shortUrl = new URL("http://localhost:8787/s/acme/issue-tracker/");
    const shortRes = await handleSitePageRequest(
      new Request(shortUrl, { headers: { Authorization: `Bearer ${acme.apiKey}` } }),
      env,
      shortUrl,
    );
    expect(shortRes?.status).toBe(200);
    expect(parseShellConfig(await shortRes!.text())).toMatchObject({
      orgId: acme.orgId,
      databaseId: acme.databaseId,
      siteBase: "/s/acme/issue-tracker",
    });

    // 4. Permanent canonical /sites/<orgId>/<databaseId>/ continues working unchanged
    const canonicalUrl = new URL(`https://flamingo.test/sites/${acme.orgId}/${acme.databaseId}/`);
    const canonicalRes = await handleSitePageRequest(
      new Request(canonicalUrl, { headers: { Authorization: `Bearer ${acme.apiKey}` } }),
      subEnv,
      canonicalUrl,
    );
    expect(canonicalRes?.status).toBe(200);
    expect(parseShellConfig(await canonicalRes!.text())).toMatchObject({
      orgId: acme.orgId,
      databaseId: acme.databaseId,
      siteBase: `/sites/${acme.orgId}/${acme.databaseId}`,
    });
  });

  it("enforces cross-org isolation, reserved subdomain blocking, and safe login redirects", async () => {
    const orgA = await publishSimpleSite("iso-a", {
      orgSlug: "alpha",
      dbName: "Portal",
      heading: "Alpha Portal",
    });
    const orgB = await publishSimpleSite("iso-b", {
      orgSlug: "beta",
      dbName: "Portal",
      heading: "Beta Secret Portal",
    });
    primeOrgSlugCache(env, "alpha", orgA.orgId);
    primeOrgSlugCache(env, "beta", orgB.orgId);

    const subEnv: Env = {
      ...env,
      PUBLIC_ORIGIN: "https://flamingo.test",
      SITE_SUBDOMAIN_BASE: "flamingo.test",
      BOUNCER_ISSUER: "https://bouncer.semistrict.com",
    };

    // Org A member cannot access Org B's subdomain or /s/ URL
    const crossSubUrl = new URL("https://beta.flamingo.test/portal/");
    const crossSubRes = await handleSitePageRequest(
      new Request(crossSubUrl, { headers: { Authorization: `Bearer ${orgA.apiKey}` } }),
      subEnv,
      crossSubUrl,
    );
    expect(crossSubRes?.status).toBe(403);

    const crossShortUrl = new URL("https://flamingo.test/s/beta/portal/");
    const crossShortRes = await handleSitePageRequest(
      new Request(crossShortUrl, { headers: { Authorization: `Bearer ${orgA.apiKey}` } }),
      subEnv,
      crossShortUrl,
    );
    expect(crossShortRes?.status).toBe(403);

    // Org B's raw databaseId on Org A's subdomain returns 404 (cannot probe cross-org DBs)
    const crossRawIdUrl = new URL(`https://alpha.flamingo.test/${orgB.databaseId}/`);
    const crossRawIdRes = await handleSitePageRequest(
      new Request(crossRawIdUrl, { headers: { Authorization: `Bearer ${orgA.apiKey}` } }),
      subEnv,
      crossRawIdUrl,
    );
    expect(crossRawIdRes?.status).toBe(404);

    // Reserved subdomains are completely ignored by site page routing; /s/<reserved>/ returns 404
    const wwwUrl = new URL("https://www.flamingo.test/portal/");
    expect(await handleSitePageRequest(new Request(wwwUrl), subEnv, wwwUrl)).toBeNull();
    const reservedShortUrl = new URL("https://flamingo.test/s/www/portal/");
    expect((await handleSitePageRequest(new Request(reservedShortUrl), subEnv, reservedShortUrl))?.status).toBe(404);

    // Unauthenticated browser navigation on subdomain redirects to primary apex /auth/login
    const unauthUrl = new URL("https://alpha.flamingo.test/portal/overview?tab=1");
    const unauthRes = await handleSitePageRequest(
      new Request(unauthUrl, { headers: { Accept: "text/html" } }),
      subEnv,
      unauthUrl,
    );
    expect(unauthRes?.status).toBe(302);
    const location = new URL(unauthRes!.headers.get("Location")!);
    expect(location.origin).toBe("https://flamingo.test");
    expect(location.pathname).toBe("/auth/login");
    expect(location.searchParams.get("return_to")).toBe("https://alpha.flamingo.test/portal/overview?tab=1");
  });

  it("caches orgSlug -> orgId lookups with positive & negative TTLs and never negative-caches transient errors", async () => {
    let now = 1_000_000;
    let calls = 0;
    const listOrgs = async () => {
      calls++;
      return [{ slug: "acme", flamingoOrgId: "tnt_acme123" }];
    };

    expect(await resolveOrgIdBySlug(env, "acme", "https://flamingo.test", { listOrgs, now: () => now })).toBe(
      "tnt_acme123",
    );
    expect(calls).toBe(1);

    // Warm cache hit does not call listOrgs again
    now += 10_000;
    expect(await resolveOrgIdBySlug(env, "acme", "https://flamingo.test", { listOrgs, now: () => now })).toBe(
      "tnt_acme123",
    );
    expect(calls).toBe(1);

    // Unknown slug is negative-cached for 30s
    expect(await resolveOrgIdBySlug(env, "missing", "https://flamingo.test", { listOrgs, now: () => now })).toBeNull();
    expect(calls).toBe(2);
    now += 5_000;
    expect(await resolveOrgIdBySlug(env, "missing", "https://flamingo.test", { listOrgs, now: () => now })).toBeNull();
    expect(calls).toBe(2);

    // Transient error is NOT negative-cached
    let transientCalls = 0;
    const failOnce = async () => {
      transientCalls++;
      if (transientCalls === 1) throw new Error("upstream 503");
      return [{ slug: "recovered", flamingoOrgId: "tnt_rec456" }];
    };
    expect(await resolveOrgIdBySlug(env, "recovered", "https://flamingo.test", { listOrgs: failOnce, now: () => now })).toBeNull();
    expect(await resolveOrgIdBySlug(env, "recovered", "https://flamingo.test", { listOrgs: failOnce, now: () => now })).toBe(
      "tnt_rec456",
    );
    expect(transientCalls).toBe(2);
  });
});
