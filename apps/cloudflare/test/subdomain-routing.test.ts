import { runInDurableObject } from "cloudflare:test";
import { newHttpBatchRpcSession } from "capnweb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commandNamed, runCommand } from "@flamingo/commands";
import { sha256Hex } from "@flamingo/core";
import {
  appendSlugSuffix,
  createId,
  doNames,
  isReservedSubdomain,
  isValidSlug,
  MAX_SLUG_LENGTH,
  slugifyName,
  type SiteMeta,
  type FlamingoRpcRootApi,
} from "@flamingo/protocol";
import { buildFlamingoBackend } from "../src/backend.ts";
import { deriveUserId } from "../src/bouncer.ts";
import {
  formatSiteUrl,
  normalizeSubdomainBase,
  parseSubdomainHost,
  resolvePrimaryOrigin,
  resolveSessionCookieDomain,
} from "../src/lib/site-url.ts";
import { deployTestSiteDo } from "./git-site-helper.ts";
import {
  clearOrgSlugCache,
  evictOrgSlugEdgeCache,
  parseSiteRoute,
  primeOrgSlugCache,
  resolveOrgIdBySlug,
} from "../src/sites/routing.ts";
import { handleSitePageRequest } from "../src/sites/pages.ts";
import type { ShellConfig } from "../src/sites/shell-config.ts";
import { handleWorkerApiRequest } from "../src/worker-api.ts";
import type { Env } from "../src/env.ts";
import { env } from "./env.ts";
import { failure, setup } from "./code-setup.ts";
import { BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";

const TEST_EXECUTION_CONTEXT = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;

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
    await orgStub.initOrg({ orgId, name: `Org ${label}`, slug: opts.orgSlug, opsLimit: 100_000 });
  }
  const db = opts?.dbName
    ? await orgStub.createDatabase({ name: opts.dbName, ownerId: t.owner.uid, ...(opts.dbSlug ? { slug: opts.dbSlug } : {}) })
    : { id: t.databaseId, name: `code-${label}` };
  if (!opts?.dbName && opts?.dbSlug) {
    await orgStub.setDatabaseSlug(db.id, opts.dbSlug);
  }
  const dbStub = env.DATABASE_DO.getByName(doNames.site(orgId, db.id));
  await deployTestSiteDo(dbStub, t.owner, {
    "index.html": `<!doctype html><h1>${opts?.heading ?? label}</h1>`,
  });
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
      "device",
      "privacy",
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
    for (const retired of ["settings", "templates", "inbox", "databases", "folders", "starred"]) {
      expect(isReservedSubdomain(retired), `expected '${retired}' not to be reserved`).toBe(false);
      expect(isValidSlug(retired), `expected '${retired}' to be allowed`).toBe(true);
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
    const ids = { orgId: "org_abc123", databaseId: "db_01MA3G2N7B0CBY2BMBSY5ZJ111" };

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
    ).toBe("https://flamingo.semistrict.com/sites/org_abc123/db_01MA3G2N7B0CBY2BMBSY5ZJ111/");

    expect(
      formatSiteUrl(
        { SITE_SUBDOMAIN_BASE: "flamingo.semistrict.com", PUBLIC_ORIGIN: "https://flamingo.semistrict.com" },
        { ...ids, orgSlug: "www", dbSlug: "tracker" },
      ),
    ).toBe("https://flamingo.semistrict.com/sites/org_abc123/db_01MA3G2N7B0CBY2BMBSY5ZJ111/");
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

  it("resolves primary apex origin and safe HTTPS cookie domains", () => {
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

    // Primary origin resolves to apex when PUBLIC_ORIGIN is unset (M2)
    expect(resolvePrimaryOrigin(envCfg, httpsSub)).toBe("https://flamingo.semistrict.com");
    expect(resolvePrimaryOrigin(envCfg, httpsApex)).toBe("https://flamingo.semistrict.com");
    expect(resolvePrimaryOrigin(envCfg, httpLocal)).toBe("http://localhost:8787");
    expect(resolvePrimaryOrigin({ PUBLIC_ORIGIN: "https://app.example.com/" }, httpsSub)).toBe(
      "https://app.example.com",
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

    // Preserves uppercase ULID case for raw site_... IDs on subdomains and /s/
    expect(parseSiteRoute(new URL("https://acme.flamingo.test/site_01MA3G2N7B/"), "flamingo.test")).toEqual({
      kind: "subdomain",
      orgSlug: "acme",
      appSlug: "site_01MA3G2N7B",
      route: "",
      baseHost: "flamingo.test",
      siteBase: "/site_01MA3G2N7B",
    });

    expect(parseSiteRoute(new URL("http://localhost:8787/s/acme/tracker/board"), undefined)).toEqual({
      kind: "short",
      orgSlug: "acme",
      appSlug: "tracker",
      route: "board",
      siteBase: "/s/acme/tracker",
    });

    expect(parseSiteRoute(new URL("https://flamingo.test/sites/org_1/db_2/hello"), "flamingo.test")).toEqual({
      kind: "canonical",
      orgId: "org_1",
      databaseId: "db_2",
      route: "hello",
      siteBase: "/sites/org_1/db_2",
    });

    expect(parseSiteRoute(new URL("https://acme.flamingo.test/sandbox/tok_123/app.js"), "flamingo.test")).toEqual({
      kind: "sandbox",
      token: "tok_123",
      route: "app.js",
    });

    // Ignores reserved subdomains, reserved system routes, and static filenames
    expect(parseSiteRoute(new URL("https://www.flamingo.test/tracker/"), "flamingo.test")).toBeNull();
    expect(parseSiteRoute(new URL("https://api.flamingo.test/tracker/"), "flamingo.test")).toBeNull();
    expect(parseSiteRoute(new URL("https://acme.flamingo.test/v1/orgs/org_1/sites/db_1/realtime"), "flamingo.test")).toBeNull();
    expect(parseSiteRoute(new URL("https://acme.flamingo.test/secrets/org_1/db_1/tok"), "flamingo.test")).toBeNull();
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
    await org.initOrg({ orgId, name: "Acme Engineering", opsLimit: 100_000 });
    // Bouncer owns org slugs; OrgDO never fabricates a local org_slug from name.
    expect(await org.getOrgSlug()).toBeNull();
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

    // Updating slug succeeds, returns updated SiteMeta, and keeps the previous slug as a redirect alias
    const updatedSlug = await org.setDatabaseSlug(db2.id, "bugs");
    expect(updatedSlug).toMatchObject({
      databaseId: db2.id,
      slug: "bugs",
      orgSlug: "acme-eng",
      database: expect.objectContaining({ id: db2.id, slug: "bugs" }),
    });
    expect(await org.resolveDatabaseSlug("bugs")).toEqual({ databaseId: db2.id, slug: "bugs" });
    expect(await org.resolveDatabaseSlug("issue-tracker-2")).toEqual({
      databaseId: db2.id,
      slug: "bugs",
      redirectFrom: "issue-tracker-2",
    });

    // Display-name rename keeps the URL slug stable
    await org.renameDatabase({ databaseId: db1.id, name: "Renamed Display Title" });
    expect(await org.getDatabaseSlug(db1.id)).toBe("issue-tracker");

    // Deleting a database frees its active slug and all prior aliases for reuse
    await org.deleteDatabase({ databaseId: db2.id, confirmDatabaseId: db2.id });
    expect(await org.resolveDatabaseSlug("bugs")).toBeNull();
    expect(await org.resolveDatabaseSlug("issue-tracker-2")).toBeNull();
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
    expect(subHtml).toContain('<link rel="canonical" href="https://acme.flamingo.test/issue-tracker/">');
    expect(subHtml).toContain('sandbox="allow-scripts allow-forms allow-modals"');
    expect(subHtml).not.toContain("allow-same-origin");
    const subConfig = parseShellConfig(subHtml);
    expect(subConfig).toMatchObject({
      orgId: acme.orgId,
      databaseId: acme.databaseId,
      siteBase: "/issue-tracker",
      apiBase: `/v1/orgs/${acme.orgId}/sites/${acme.databaseId}`,
      realtimeUrl: `wss://acme.flamingo.test/v1/orgs/${acme.orgId}/sites/${acme.databaseId}/realtime`,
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
    const sandboxHtml = await sandboxRes!.text();
    expect(sandboxHtml).toContain("<h1>Acme Issues</h1>");
    expect(sandboxHtml).toContain('const SITE_BASE = "/issue-tracker";');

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
    const shortConfig = parseShellConfig(await shortRes!.text());
    expect(shortConfig).toMatchObject({
      orgId: acme.orgId,
      databaseId: acme.databaseId,
      siteBase: "/s/acme/issue-tracker",
    });
    const shortSandboxUrl = new URL(`http://localhost:8787${shortConfig.sandboxBase}/`);
    const shortSandboxRes = await handleSitePageRequest(new Request(shortSandboxUrl), env, shortSandboxUrl);
    expect(shortSandboxRes?.status).toBe(200);
    expect(await shortSandboxRes!.text()).toContain('const SITE_BASE = "/s/acme/issue-tracker";');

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

  it("uses an isolate-wide org-slug snapshot to prevent unknown-slug Bouncer listing amplification (M3)", async () => {
    let now = 1_000_000;
    let calls = 0;
    let catalog = [{ slug: "acme", flamingoOrgId: "org_acme123" }];
    const listOrgs = async () => {
      calls++;
      return catalog;
    };

    // Cold isolate: concurrent requests for different unknown slugs coalesce into a single Bouncer listing
    const concurrentMisses = await Promise.all([
      resolveOrgIdBySlug(env, "rand-unknown-1", "https://flamingo.test", { listOrgs, now: () => now }),
      resolveOrgIdBySlug(env, "rand-unknown-2", "https://flamingo.test", { listOrgs, now: () => now }),
      resolveOrgIdBySlug(env, "acme", "https://flamingo.test", { listOrgs, now: () => now }),
    ]);
    expect(concurrentMisses).toEqual([null, null, "org_acme123"]);
    expect(calls).toBe(1);

    // Warm snapshot hit does not call listOrgs again
    now += 10_000;
    expect(await resolveOrgIdBySlug(env, "acme", "https://flamingo.test", { listOrgs, now: () => now })).toBe(
      "org_acme123",
    );
    expect(calls).toBe(1);

    // Multiple DIFFERENT random unknown slugs inside the 60s snapshot window never trigger another Bouncer listing
    for (const unknown of ["probe-a", "probe-b", "probe-c", "probe-d", "random-9999"]) {
      now += 2_000;
      expect(await resolveOrgIdBySlug(env, unknown, "https://flamingo.test", { listOrgs, now: () => now })).toBeNull();
    }
    expect(calls).toBe(1);

    // Once the 60s relist interval elapses, a miss triggers ONE refresh and discovers newly created orgs
    catalog = [
      { slug: "acme", flamingoOrgId: "org_acme123" },
      { slug: "newco", flamingoOrgId: "org_newco789" },
    ];
    now += 60_000;
    expect(await resolveOrgIdBySlug(env, "newco", "https://flamingo.test", { listOrgs, now: () => now })).toBe(
      "org_newco789",
    );
    expect(calls).toBe(2);

    // Transient error is NOT cached into the snapshot
    clearOrgSlugCache();
    let transientCalls = 0;
    const failOnce = async () => {
      transientCalls++;
      if (transientCalls === 1) throw new Error("upstream 503");
      return [{ slug: "recovered", flamingoOrgId: "org_rec456" }];
    };
    expect(await resolveOrgIdBySlug(env, "recovered", "https://flamingo.test", { listOrgs: failOnce, now: () => now })).toBeNull();
    expect(await resolveOrgIdBySlug(env, "recovered", "https://flamingo.test", { listOrgs: failOnce, now: () => now })).toBe(
      "org_rec456",
    );
    expect(transientCalls).toBe(2);
  });

  it("authenticates subdomain /rpc, preserves subdomain return_to, and clears domain cookies on logout via Bouncer web.cookieDomain (H1/H2/H3/M1/M2)", async () => {
    const bouncerOrgId = `org_sub_${crypto.randomUUID().slice(0, 8)}`;
    const bouncerSub = `usr_sub_${crypto.randomUUID().slice(0, 8)}`;
    const refreshToken = `rt_sub_${crypto.randomUUID()}`;
    const orgId = `org_${(await sha256Hex(`${BOUNCER_ISSUER}|org|${bouncerOrgId}`)).slice(0, 20)}`;
    const userId = await deriveUserId(BOUNCER_ISSUER, bouncerSub);

    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({ orgId, name: "Acme Subdomain", slug: "acme", bouncerOrgId, opsLimit: 100_000 });
    await env.MEMBER_DO.getByName(doNames.member(orgId, userId)).upsertMember({
      orgId,
      principalId: userId,
      principalType: "user",
      roles: ["admin", "member"],
      siteGrants: ["*"],
    });
    const db = await orgStub.createDatabase({ name: "Portal", ownerId: userId });
    await deployTestSiteDo(
      env.DATABASE_DO.getByName(doNames.site(orgId, db.id)),
      {
        orgId,
        principalType: "user",
        uid: userId,
        issuer: BOUNCER_ISSUER,
        member: { id: `mem_${orgId}:${userId}`, roles: ["admin", "member"], siteGrants: ["*"] },
        siteRoles: ["owner"],
        agent: null,
        session: null,
        claims: { name: "Alice Subdomain" },
        scopes: ["*"],
      },
      { "index.html": "<!doctype html><h1>Acme Subdomain Portal</h1>" },
    );

    // Deliberately omit PUBLIC_ORIGIN to verify M2: resolveAppOrigin routes through resolvePrimaryOrigin.
    const subEnv: Env = {
      ...env,
      PUBLIC_ORIGIN: undefined,
      SITE_SUBDOMAIN_BASE: "flamingo.test",
      BOUNCER_ISSUER,
    };
    primeOrgSlugCache(subEnv, "acme", orgId);

    const nowSec = Math.floor(Date.now() / 1000);
    fakeBouncer.reset();
    fakeBouncer.userTokens = {
      access_token: "bnc_sub_access",
      refresh_token: refreshToken,
      id_token: fakeBouncer.signIdToken({
        sub: bouncerSub,
        name: "Alice Subdomain",
        org_id: bouncerOrgId,
        org_name: "Acme Subdomain",
        role: "admin",
        roles: ["admin"],
        iat: nowSec,
        exp: nowSec + 3600,
      }),
    };

    const restoreBouncer = fakeBouncer.install();
    const bouncerFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname === "flamingo.test" || url.hostname.endsWith(".flamingo.test")) {
        const res = await handleWorkerApiRequest(request, subEnv, TEST_EXECUTION_CONTEXT);
        if (res) return res;
      }
      return bouncerFetch(request);
    }) as typeof fetch;

    try {
      // 1. M1: Unauthenticated subdomain navigation redirects to apex /auth/login preserving full subdomain return_to
      const unauthRes = await fetch("https://acme.flamingo.test/portal/overview?tab=1", {
        headers: { Accept: "text/html" },
        redirect: "manual",
      });
      expect(unauthRes.status).toBe(302);
      const loginHref = unauthRes.headers.get("Location")!;
      expect(new URL(loginHref).origin).toBe("https://flamingo.test");
      expect(new URL(loginHref).searchParams.get("return_to")).toBe(
        "https://acme.flamingo.test/portal/overview?tab=1",
      );

      // 2. H1 + M1: /auth/login -> /auth/callback issues ONE __Secure- domain cookie and redirects back to the subdomain
      const loginRes = await fetch(loginHref, { redirect: "manual" });
      expect(loginRes.status).toBe(302);
      const state = new URL(loginRes.headers.get("Location")!).searchParams.get("state")!;
      const stateSetCookie = loginRes.headers.getSetCookie()[0]!;
      expect(stateSetCookie).toContain("__Host-bouncer_state_");
      expect(stateSetCookie).not.toContain("Domain=");

      const callbackRes = await fetch(`https://flamingo.test/auth/callback?code=c&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: stateSetCookie.split(";")[0]! },
        redirect: "manual",
      });
      expect(callbackRes.status).toBe(302);
      expect(callbackRes.headers.get("Location")).toBe("https://acme.flamingo.test/portal/overview?tab=1");

      const callbackCookies = callbackRes.headers.getSetCookie();
      const sessionSetCookies = callbackCookies.filter(
        (c) => c.startsWith("__Secure-bouncer_session=") || c.startsWith("__Host-bouncer_session="),
      );
      expect(sessionSetCookies).toHaveLength(1);
      const sessionSetCookie = sessionSetCookies[0]!;
      expect(sessionSetCookie).toMatch(/^__Secure-bouncer_session=bws1\./);
      expect(sessionSetCookie).toContain("Domain=flamingo.test");
      expect(sessionSetCookie).toContain("Secure");
      expect(sessionSetCookie).toContain("HttpOnly");
      const sessionCookiePair = sessionSetCookie.split(";")[0]!;

      // 3. H3 + M2: Subdomain site load and /rpc call succeed with ONLY the __Secure- domain cookie
      const siteRes = await fetch("https://acme.flamingo.test/portal/", {
        headers: { Cookie: sessionCookiePair, Accept: "text/html" },
        redirect: "manual",
      });
      expect(siteRes.status).toBe(200);
      expect(parseShellConfig(await siteRes.text()).viewer.uid).toBe(userId);

      const rpcSite = () =>
        newHttpBatchRpcSession<FlamingoRpcRootApi>(
          new Request("https://acme.flamingo.test/rpc", {
            headers: { Cookie: sessionCookiePair, Origin: "https://acme.flamingo.test" },
          }),
        ).site({ orgId, siteId: db.id });

      const envInfo = await rpcSite().env();
      expect(envInfo.caller.uid).toBe(userId);
      const created = await rpcSite().create("notes", { text: "created from org subdomain" });
      expect(created.data).toEqual({ text: "created from org subdomain" });
      expect(created.ownerId).toBe(userId);

      // 4. H2: Logout revokes the refresh token and clears the single __Secure- domain cookie
      const logoutRes = await fetch("https://flamingo.test/auth/logout", {
        method: "POST",
        headers: { Cookie: sessionCookiePair, Origin: "https://flamingo.test" },
        redirect: "manual",
      });
      expect(logoutRes.status).toBe(303);
      const logoutCookies = logoutRes.headers.getSetCookie();
      const clearedSession = logoutCookies.find((c) => c.startsWith("__Secure-bouncer_session=;"));
      expect(clearedSession).toBeDefined();
      expect(clearedSession).toContain("Max-Age=0");
      expect(clearedSession).toContain("Domain=flamingo.test");
      expect(logoutCookies.some((c) => c.startsWith("__Host-bouncer_session="))).toBe(false);
      expect(fakeBouncer.revokedTokens).toContain(refreshToken);

      // Subsequent subdomain requests after the browser applies the cleared domain cookie are unauthenticated
      const afterLogoutSite = await fetch("https://acme.flamingo.test/portal/", {
        headers: { Accept: "text/html" },
        redirect: "manual",
      });
      expect(afterLogoutSite.status).toBe(302);
      expect(new URL(afterLogoutSite.headers.get("Location")!).pathname).toBe("/auth/login");

      const unauthRpc = newHttpBatchRpcSession<FlamingoRpcRootApi>(
        new Request("https://acme.flamingo.test/rpc", {
          headers: { Origin: "https://acme.flamingo.test" },
        }),
      ).site({ orgId, siteId: db.id });
      await expect(unauthRpc.env()).rejects.toThrow("Sign in as a member of this organization");
    } finally {
      globalThis.fetch = bouncerFetch;
      restoreBouncer();
      fakeBouncer.reset();
    }
  });

  it("updates slugs via PATCH /api/console/sites/:id with owner/admin auth and serves the new short URL immediately", async () => {
    const bouncerOrgId = `org_slug_patch_${crypto.randomUUID().slice(0, 8)}`;
    const orgId = `org_${(await sha256Hex(`${BOUNCER_ISSUER}|org|${bouncerOrgId}`)).slice(0, 20)}`;
    const ownerSub = `usr_owner_${crypto.randomUUID().slice(0, 8)}`;
    const adminSub = `usr_admin_${crypto.randomUUID().slice(0, 8)}`;
    const memberSub = `usr_member_${crypto.randomUUID().slice(0, 8)}`;
    const guestSub = `usr_guest_${crypto.randomUUID().slice(0, 8)}`;

    const [ownerId, adminId, memberId, guestId] = await Promise.all([
      deriveUserId(BOUNCER_ISSUER, ownerSub),
      deriveUserId(BOUNCER_ISSUER, adminSub),
      deriveUserId(BOUNCER_ISSUER, memberSub),
      deriveUserId(BOUNCER_ISSUER, guestSub),
    ]);

    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({
      orgId,
      name: "Acme Ops",
      slug: "acme",
      bouncerOrgId,
      opsLimit: 100_000,
    });
    await Promise.all([
      env.MEMBER_DO.getByName(doNames.member(orgId, ownerId)).upsertMember({
        orgId,
        principalId: ownerId,
        principalType: "user",
        roles: ["member"],
        siteGrants: ["*"],
      }),
      env.MEMBER_DO.getByName(doNames.member(orgId, adminId)).upsertMember({
        orgId,
        principalId: adminId,
        principalType: "user",
        roles: ["admin", "member"],
        siteGrants: ["*"],
      }),
      env.MEMBER_DO.getByName(doNames.member(orgId, memberId)).upsertMember({
        orgId,
        principalId: memberId,
        principalType: "user",
        roles: ["member"],
        siteGrants: ["*"],
      }),
      env.MEMBER_DO.getByName(doNames.member(orgId, guestId)).upsertMember({
        orgId,
        principalId: guestId,
        principalType: "user",
        roles: ["guest"],
        siteGrants: ["*"],
      }),
    ]);

    const db = await orgStub.createDatabase({ name: "Initial Portal", ownerId });
    const otherDb = await orgStub.createDatabase({ name: "Taken App", ownerId, slug: "taken-app" });
    expect(otherDb.slug).toBe("taken-app");
    expect(db.slug).toBe("initial-portal");

    await deployTestSiteDo(
      env.DATABASE_DO.getByName(doNames.site(orgId, db.id)),
      {
        orgId,
        principalType: "user",
        uid: ownerId,
        issuer: BOUNCER_ISSUER,
        member: { id: `mem_${orgId}:${ownerId}`, roles: ["member"], siteGrants: ["*"] },
        siteRoles: ["owner"],
        agent: null,
        session: null,
        claims: { name: "Owner" },
        scopes: ["*"],
      },
      { "index.html": "<!doctype html><h1>Ops Hub Live</h1>" },
    );

    const subEnv: Env = {
      ...env,
      PUBLIC_ORIGIN: "https://flamingo.test",
      SITE_SUBDOMAIN_BASE: "flamingo.test",
      BOUNCER_ISSUER,
    };
    primeOrgSlugCache(subEnv, "acme", orgId);

    const restoreBouncer = fakeBouncer.install();
    const bouncerFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname === "flamingo.test" || url.hostname.endsWith(".flamingo.test")) {
        const res = await handleWorkerApiRequest(request, subEnv, TEST_EXECUTION_CONTEXT);
        if (res) return res;
      }
      return bouncerFetch(request);
    }) as typeof fetch;

    async function mintSessionCookie(sub: string, name: string, roles: string[]): Promise<string> {
      const nowSec = Math.floor(Date.now() / 1000);
      fakeBouncer.userTokens = {
        access_token: `bnc_access_${sub}`,
        refresh_token: `rt_${sub}_${crypto.randomUUID()}`,
        id_token: fakeBouncer.signIdToken({
          sub,
          name,
          org_id: bouncerOrgId,
          org_name: "Acme Ops",
          role: roles[0] ?? "member",
          roles,
          iat: nowSec,
          exp: nowSec + 3600,
        }),
      };
      const loginRes = await fetch("https://flamingo.test/auth/login", { redirect: "manual" });
      const state = new URL(loginRes.headers.get("Location")!).searchParams.get("state")!;
      const stateCookie = loginRes.headers.getSetCookie()[0]!.split(";")[0]!;
      const cbRes = await fetch(
        `https://flamingo.test/auth/callback?code=c&state=${encodeURIComponent(state)}`,
        { headers: { Cookie: stateCookie }, redirect: "manual" },
      );
      const sessionCookie = cbRes.headers
        .getSetCookie()
        .find((c) => c.startsWith("__Secure-bouncer_session=") || c.startsWith("__Host-bouncer_session="))!;
      return sessionCookie.split(";")[0]!;
    }

    async function patchSlug(cookie: string, slug: string) {
      return fetch(`https://flamingo.test/api/console/sites/${encodeURIComponent(db.id)}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: "https://flamingo.test",
        },
        body: JSON.stringify({ slug }),
      });
    }

    try {
      const ownerCookie = await mintSessionCookie(ownerSub, "Owner", ["member"]);
      const adminCookie = await mintSessionCookie(adminSub, "Admin", ["admin"]);
      const memberCookie = await mintSessionCookie(memberSub, "Member", ["member"]);
      const guestCookie = await mintSessionCookie(guestSub, "Guest", ["member"]);
      // Ensure guest role in MemberDO persists after Bouncer login upsert
      await env.MEMBER_DO.getByName(doNames.member(orgId, guestId)).upsertMember({
        orgId,
        principalId: guestId,
        principalType: "user",
        roles: ["guest"],
        siteGrants: ["*"],
      });

      // Non-owner regular member -> 403
      const memberRes = await patchSlug(memberCookie, "member-hijack");
      expect(memberRes.status).toBe(403);
      expect(((await memberRes.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN_SCOPE");

      // Guest -> 403
      const guestRes = await patchSlug(guestCookie, "guest-hijack");
      expect(guestRes.status).toBe(403);
      expect(((await guestRes.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN_SCOPE");

      // Reserved & invalid slugs -> 400
      for (const bad of ["api", "sites", "-bad", "has_underscore"]) {
        const badRes = await patchSlug(ownerCookie, bad);
        expect(badRes.status, `expected 400 for '${bad}'`).toBe(400);
        expect(((await badRes.json()) as { error: { code: string } }).error.code).toBe("INVALID_QUERY");
      }

      // Duplicate slug in same org -> 409
      const dupRes = await patchSlug(ownerCookie, "taken-app");
      expect(dupRes.status).toBe(409);
      expect(((await dupRes.json()) as { error: { code: string } }).error.code).toBe("VERSION_CONFLICT");

      // M2 regression: combined { name, slug } update is atomic — a conflicting slug returns 409 and leaves name untouched
      const atomicConflictRes = await fetch(
        `https://flamingo.test/api/console/sites/${encodeURIComponent(db.id)}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Cookie: ownerCookie,
            Origin: "https://flamingo.test",
          },
          body: JSON.stringify({ name: "Should Not Stick", slug: "taken-app" }),
        },
      );
      expect(atomicConflictRes.status).toBe(409);
      expect(((await atomicConflictRes.json()) as { error: { code: string } }).error.code).toBe("VERSION_CONFLICT");
      const unchangedMeta = await orgStub.getDatabaseMeta(db.id);
      expect(unchangedMeta?.name).toBe("Initial Portal");
      expect(unchangedMeta?.slug).toBe("initial-portal");

      // Owner updates slug -> 200 + computed short siteUrl
      const okRes = await patchSlug(ownerCookie, "ops-hub");
      expect(okRes.status).toBe(200);
      const updated = (await okRes.json()) as SiteMeta;
      expect(updated.id).toBe(db.id);
      expect(updated.slug).toBe("ops-hub");
      expect(updated.siteUrl).toBe("https://acme.flamingo.test/ops-hub/");

      // L7: Slug change is recorded with dedicated "site.slug" audit action in both org & DB audit logs
      const [orgAuditRes, dbAuditRes] = await Promise.all([
        fetch(
          `https://flamingo.test/api/console/audit-log?action=site.slug&resourceId=${encodeURIComponent(db.id)}`,
          { headers: { Cookie: adminCookie } },
        ),
        fetch(
          `https://flamingo.test/api/console/sites/${encodeURIComponent(db.id)}/audit-log?action=site.slug`,
          { headers: { Cookie: ownerCookie } },
        ),
      ]);
      expect(orgAuditRes.status).toBe(200);
      expect(dbAuditRes.status).toBe(200);
      for (const auditRes of [orgAuditRes, dbAuditRes]) {
        const audit = (await auditRes.json()) as {
          entries: Array<{ action: string; resourceId: string; details: Record<string, unknown> }>;
        };
        expect(audit.entries).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              action: "site.slug",
              resourceId: db.id,
              details: expect.objectContaining({ previousSlug: "initial-portal", slug: "ops-hub" }),
            }),
          ]),
        );
      }

      // Site is immediately served at the new short subdomain URL, while old slug issues a 308 permanent redirect
      const newSubSite = await fetch("https://acme.flamingo.test/ops-hub/", {
        headers: { Cookie: ownerCookie, Accept: "text/html" },
        redirect: "manual",
      });
      expect(newSubSite.status).toBe(200);
      expect(parseShellConfig(await newSubSite.text())).toMatchObject({
        orgId,
        databaseId: db.id,
        siteBase: "/ops-hub",
      });

      const oldSubSite = await fetch("https://acme.flamingo.test/initial-portal/", {
        headers: { Cookie: ownerCookie, Accept: "text/html" },
        redirect: "manual",
      });
      expect(oldSubSite.status).toBe(308);
      expect(oldSubSite.headers.get("Location")).toBe("/ops-hub/");

      // Org admin (non-creator) can also update the database slug -> 200
      const adminOkRes = await patchSlug(adminCookie, "ops-console");
      expect(adminOkRes.status).toBe(200);
      const adminUpdated = (await adminOkRes.json()) as SiteMeta;
      expect(adminUpdated.slug).toBe("ops-console");
      expect(adminUpdated.siteUrl).toBe("https://acme.flamingo.test/ops-console/");
    } finally {
      globalThis.fetch = bouncerFetch;
      restoreBouncer();
      fakeBouncer.reset();
    }
  });

  it("updates slug via site_manage({ action: 'update', slug }) through CloudflareBackend and populates short siteUrl", async () => {
    const site = await publishSimpleSite("cmd-slug", {
      orgSlug: "acme",
      dbName: "Ops Tracker",
      heading: "Command Slug Site",
    });
    const noSiteDb = await site.orgStub.createDatabase({
      name: "Plain DB",
      ownerId: site.owner.uid,
    });

    const subEnv: Env = {
      ...env,
      PUBLIC_ORIGIN: "https://flamingo.test",
      SITE_SUBDOMAIN_BASE: "flamingo.test",
    };
    const subBackend = buildFlamingoBackend(subEnv, "https://flamingo.test", "mcp");
    const dbManage = commandNamed("site_manage");

    // Non-owner member (with or without site:manage scope) is rejected with FORBIDDEN_SCOPE
    for (const deniedAuth of [site.member, { ...site.member, scopes: ["site:manage"] }]) {
      expect(
        (
          await failure(
            runCommand(dbManage, subBackend, deniedAuth, {
              action: "update",
              siteId: site.databaseId,
              slug: "stolen-slug",
            }),
          )
        ).code,
      ).toBe("FORBIDDEN_SCOPE");
    }

    // Owner updates slug via site_manage -> returns updated slug & subdomain siteUrl
    const updated = (await runCommand(dbManage, subBackend, site.owner, {
      action: "update",
      siteId: site.databaseId,
      slug: "ops-hub",
    })) as SiteMeta;
    expect(updated.id).toBe(site.databaseId);
    expect(updated.slug).toBe("ops-hub");
    expect(updated.siteUrl).toBe("https://acme.flamingo.test/ops-hub/");

    // Commands also take the site's slug or name; an ID nobody created is simply not found
    const inspect = commandNamed("rules_inspect");
    for (const called of ["ops-hub", "OPS TRACKER"]) {
      expect(await runCommand(inspect, subBackend, site.owner, { siteId: called })).toEqual(
        await runCommand(inspect, subBackend, site.owner, { siteId: site.databaseId }),
      );
    }
    for (const siteId of ["no-such-site", "site_nobody_made"]) {
      expect(await failure(runCommand(inspect, subBackend, site.owner, { siteId }))).toMatchObject({
        code: "NOT_FOUND",
        message: expect.stringMatching(/^Site .*not found\.$/),
        hint: expect.stringContaining("org_inspect"),
      });
    }

    // orgOverview returns orgSlug, siteSubdomainBase, and per-database slug & siteUrl (only when hasSite is true)
    const overview = await subBackend.orgOverview(site.owner);
    expect(overview.orgSlug).toBe("acme");
    expect(overview.siteSubdomainBase).toBe("flamingo.test");
    const siteEntry = overview.sites.find((d) => d.id === site.databaseId);
    const plainEntry = overview.sites.find((d) => d.id === noSiteDb.id);
    expect(siteEntry?.slug).toBe("ops-hub");
    expect(siteEntry?.siteUrl).toBe("https://acme.flamingo.test/ops-hub/");
    expect(plainEntry?.slug).toBe("plain-db");
    expect(plainEntry?.siteUrl).toBeNull();

    // A site's own summary has the same URL, whatever other files sort before its page
    const summaryUrl = async (files: Record<string, string>) => {
      await deployTestSiteDo(site.dbStub, site.owner, files);
      return (await subBackend.siteSummary(site.owner, { siteId: site.databaseId })) as { siteUrl?: string };
    };
    const page = "<!doctype html><h1>Ops</h1>";
    expect((await summaryUrl({ "app.js": "1;", "desk.html": page })).siteUrl).toBe("https://acme.flamingo.test/ops-hub/desk.html");
    expect((await summaryUrl({ "app.js": "1;" })).siteUrl).toBeUndefined();
    expect((await summaryUrl({ "app.js": "1;", "index.html": page })).siteUrl).toBe("https://acme.flamingo.test/ops-hub/");

    // Combined { name, slug } update via site_manage is atomic when slug conflicts
    expect(
      (
        await failure(
          runCommand(dbManage, subBackend, site.owner, {
            action: "update",
            siteId: site.databaseId,
            name: "Should Not Stick",
            slug: "plain-db",
          }),
        )
      ).code,
    ).toBe("VERSION_CONFLICT");
    const afterConflict = await site.orgStub.getDatabaseMeta(site.databaseId);
    expect(afterConflict?.name).toBe("Ops Tracker");
    expect(afterConflict?.slug).toBe("ops-hub");

    // Without SITE_SUBDOMAIN_BASE, falls back cleanly to /s/<orgSlug>/<dbSlug>/
    const shortEnv: Env = {
      ...env,
      PUBLIC_ORIGIN: "http://localhost:8787",
      SITE_SUBDOMAIN_BASE: undefined,
    };
    const shortBackend = buildFlamingoBackend(shortEnv, "http://localhost:8787", "mcp");
    const shortUpdated = (await runCommand(dbManage, shortBackend, site.owner, {
      action: "update",
      siteId: site.databaseId,
      slug: "incident-desk",
    })) as SiteMeta;
    expect(shortUpdated.slug).toBe("incident-desk");
    expect(shortUpdated.siteUrl).toBe("http://localhost:8787/s/acme/incident-desk/");
  });

  it("issues 308 permanent redirects for prior database slugs, blocks stealing, allows self-reclaim, and frees aliases on delete", async () => {
    const site = await publishSimpleSite("link-safe-slugs", {
      orgSlug: "acme",
      dbName: "Issue Tracker",
      heading: "Link-Safe App",
    });
    primeOrgSlugCache(env, "acme", site.orgId);

    const subEnv: Env = {
      ...env,
      PUBLIC_ORIGIN: "https://flamingo.test",
      SITE_SUBDOMAIN_BASE: "flamingo.test",
    };

    expect(site.dbSlug).toBe("issue-tracker");
    expect(await site.orgStub.listDatabaseSlugAliases(site.databaseId)).toEqual([]);

    // Rename A -> B -> C ("issue-tracker" -> "roadmap" -> "q4-plan")
    await site.orgStub.setDatabaseSlug(site.databaseId, "roadmap");
    await site.orgStub.setDatabaseSlug(site.databaseId, "q4-plan");

    expect(await site.orgStub.getDatabaseSlug(site.databaseId)).toBe("q4-plan");
    expect(await site.orgStub.listDatabaseSlugAliases(site.databaseId)).toEqual(["issue-tracker", "roadmap"]);
    expect(await site.orgStub.resolveDatabaseSlug("q4-plan")).toEqual({
      databaseId: site.databaseId,
      slug: "q4-plan",
    });
    expect(await site.orgStub.resolveDatabaseSlug("issue-tracker")).toEqual({
      databaseId: site.databaseId,
      slug: "q4-plan",
      redirectFrom: "issue-tracker",
    });
    expect(await site.orgStub.resolveDatabaseSlug("roadmap")).toEqual({
      databaseId: site.databaseId,
      slug: "q4-plan",
      redirectFrom: "roadmap",
    });

    // Prior slugs redirect with 308 on subdomain URLs, preserving sub-route and query string
    for (const oldSlug of ["issue-tracker", "roadmap"]) {
      const subSubRouteUrl = new URL(`https://acme.flamingo.test/${oldSlug}/sub/page?tab=2&sort=asc`);
      const subRes = await handleSitePageRequest(
        new Request(subSubRouteUrl, { headers: { Authorization: `Bearer ${site.apiKey}` } }),
        subEnv,
        subSubRouteUrl,
      );
      expect(subRes?.status).toBe(308);
      expect(subRes?.headers.get("Location")).toBe("/q4-plan/sub/page?tab=2&sort=asc");
      expect(subRes?.headers.get("Cache-Control")).toBe("no-store");

      // Unauthenticated request to a prior slug must NOT leak the renamed slug (401 without Location)
      const subRootUrl = new URL(`https://acme.flamingo.test/${oldSlug}`);
      const unauthRes = await handleSitePageRequest(new Request(subRootUrl), subEnv, subRootUrl);
      expect(unauthRes?.status).toBe(401);
      expect(unauthRes?.headers.get("Location")).toBeNull();

      const subRootRes = await handleSitePageRequest(
        new Request(subRootUrl, { headers: { Authorization: `Bearer ${site.apiKey}` } }),
        subEnv,
        subRootUrl,
      );
      expect(subRootRes?.status).toBe(308);
      expect(subRootRes?.headers.get("Location")).toBe("/q4-plan/");

      const headRes = await handleSitePageRequest(
        new Request(subSubRouteUrl, { method: "HEAD", headers: { Authorization: `Bearer ${site.apiKey}` } }),
        subEnv,
        subSubRouteUrl,
      );
      expect(headRes?.status).toBe(308);
      expect(headRes?.headers.get("Location")).toBe("/q4-plan/sub/page?tab=2&sort=asc");

      // Short /s/<org>/<oldSlug>/... URLs also 308 redirect to /s/<org>/q4-plan/...
      const shortSubRouteUrl = new URL(`http://localhost:8787/s/acme/${oldSlug}/sub/page?tab=2`);
      const shortRes = await handleSitePageRequest(
        new Request(shortSubRouteUrl, { headers: { Authorization: `Bearer ${site.apiKey}` } }),
        env,
        shortSubRouteUrl,
      );
      expect(shortRes?.status).toBe(308);
      expect(shortRes?.headers.get("Location")).toBe("/s/acme/q4-plan/sub/page?tab=2");
      expect(shortRes?.headers.get("Cache-Control")).toBe("no-store");

      const shortRootUrl = new URL(`http://localhost:8787/s/acme/${oldSlug}/?view=board`);
      const shortRootRes = await handleSitePageRequest(
        new Request(shortRootUrl, { headers: { Authorization: `Bearer ${site.apiKey}` } }),
        env,
        shortRootUrl,
      );
      expect(shortRootRes?.status).toBe(308);
      expect(shortRootRes?.headers.get("Location")).toBe("/s/acme/q4-plan/?view=board");
    }

    // Current canonical slug serves 200 without redirecting
    const activeUrl = new URL("https://acme.flamingo.test/q4-plan/");
    const activeRes = await handleSitePageRequest(
      new Request(activeUrl, { headers: { Authorization: `Bearer ${site.apiKey}` } }),
      subEnv,
      activeUrl,
    );
    expect(activeRes?.status).toBe(200);
    expect(parseShellConfig(await activeRes!.text())).toMatchObject({
      databaseId: site.databaseId,
      siteBase: "/q4-plan",
    });

    // Another database in the same org CANNOT steal prior aliases (explicit update/create or auto-slug)
    const otherDb = await site.orgStub.createDatabase({ name: "Other App", ownerId: site.owner.uid });
    expect((await failure(site.orgStub.setDatabaseSlug(otherDb.id, "issue-tracker"))).code).toBe("VERSION_CONFLICT");
    expect((await failure(site.orgStub.setDatabaseSlug(otherDb.id, "roadmap"))).code).toBe("VERSION_CONFLICT");
    expect(
      (
        await failure(
          site.orgStub.createDatabase({
            name: "Sneaky Tracker",
            ownerId: site.owner.uid,
            slug: "issue-tracker",
          }),
        )
      ).code,
    ).toBe("VERSION_CONFLICT");

    // Auto-slug generation disambiguates (-2) instead of colliding with an existing prior alias
    const autoTracker = await site.orgStub.createDatabase({ name: "Issue Tracker", ownerId: site.owner.uid });
    expect(autoTracker.slug).toBe("issue-tracker-2");
    const autoRoadmap = await site.orgStub.createDatabase({ name: "Roadmap", ownerId: site.owner.uid });
    expect(autoRoadmap.slug).toBe("roadmap-2");

    // Original database CAN reclaim its own prior slug "issue-tracker":
    // "issue-tracker" becomes active (no redirect), while "q4-plan" becomes an alias redirecting to "issue-tracker"
    await site.orgStub.setDatabaseSlug(site.databaseId, "issue-tracker");
    expect(await site.orgStub.getDatabaseSlug(site.databaseId)).toBe("issue-tracker");
    expect(await site.orgStub.resolveDatabaseSlug("issue-tracker")).toEqual({
      databaseId: site.databaseId,
      slug: "issue-tracker",
    });
    expect(await site.orgStub.resolveDatabaseSlug("q4-plan")).toEqual({
      databaseId: site.databaseId,
      slug: "issue-tracker",
      redirectFrom: "q4-plan",
    });
    expect(await site.orgStub.resolveDatabaseSlug("roadmap")).toEqual({
      databaseId: site.databaseId,
      slug: "issue-tracker",
      redirectFrom: "roadmap",
    });
    const aliasesAfterReclaim = await site.orgStub.listDatabaseSlugAliases(site.databaseId);
    expect(aliasesAfterReclaim).toHaveLength(2);
    expect(aliasesAfterReclaim).toEqual(expect.arrayContaining(["roadmap", "q4-plan"]));
    expect(aliasesAfterReclaim).not.toContain("issue-tracker");

    // Reclaimed slug serves 200; previous active slug "q4-plan" now 308 redirects to "issue-tracker"
    const reclaimedUrl = new URL("https://acme.flamingo.test/issue-tracker/");
    const reclaimedRes = await handleSitePageRequest(
      new Request(reclaimedUrl, { headers: { Authorization: `Bearer ${site.apiKey}` } }),
      subEnv,
      reclaimedUrl,
    );
    expect(reclaimedRes?.status).toBe(200);
    expect(parseShellConfig(await reclaimedRes!.text())).toMatchObject({
      databaseId: site.databaseId,
      siteBase: "/issue-tracker",
    });

    const oldQ4Url = new URL("https://acme.flamingo.test/q4-plan/tasks/9?filter=open");
    const oldQ4Res = await handleSitePageRequest(
      new Request(oldQ4Url, { headers: { Authorization: `Bearer ${site.apiKey}` } }),
      subEnv,
      oldQ4Url,
    );
    expect(oldQ4Res?.status).toBe(308);
    expect(oldQ4Res?.headers.get("Location")).toBe("/issue-tracker/tasks/9?filter=open");

    // Setting the same active slug again is a no-op and does not self-alias
    await site.orgStub.setDatabaseSlug(site.databaseId, "issue-tracker");
    expect(await site.orgStub.listDatabaseSlugAliases(site.databaseId)).not.toContain("issue-tracker");

    // Deleting the original database frees its active slug AND all prior aliases
    await site.orgStub.deleteDatabase({ databaseId: site.databaseId, confirmDatabaseId: site.databaseId });
    expect(await site.orgStub.resolveDatabaseSlug("issue-tracker")).toBeNull();
    expect(await site.orgStub.resolveDatabaseSlug("roadmap")).toBeNull();
    expect(await site.orgStub.resolveDatabaseSlug("q4-plan")).toBeNull();
    expect(await site.orgStub.listDatabaseSlugAliases(site.databaseId)).toEqual([]);

    const goneRes = await handleSitePageRequest(new Request(oldQ4Url), subEnv, oldQ4Url);
    expect(goneRes?.status).toBe(404);

    // New databases can cleanly claim every freed slug (active + prior aliases)
    const freshA = await site.orgStub.createDatabase({ name: "Issue Tracker", ownerId: site.owner.uid });
    expect(freshA.slug).toBe("issue-tracker");
    const freshB = await site.orgStub.createDatabase({ name: "Roadmap", ownerId: site.owner.uid });
    expect(freshB.slug).toBe("roadmap");
    const freshC = await site.orgStub.createDatabase({
      name: "New Q4 Plan",
      ownerId: site.owner.uid,
      slug: "q4-plan",
    });
    expect(freshC.slug).toBe("q4-plan");
  });
});

describe("Wave 33A — Colo-wide edge cache for resolveOrgIdBySlug", () => {
  function createMockEdgeCache() {
    const store = new Map<string, { body: string; headers: Headers; status: number }>();
    const matchCalls: string[] = [];
    const putCalls: Array<{ url: string; cacheControl: string | null; body: string }> = [];
    const deleteCalls: string[] = [];

    const toUrl = (req: RequestInfo | URL): string =>
      typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;

    const edgeCache = {
      match: vi.fn(async (req: RequestInfo | URL) => {
        const key = toUrl(req);
        matchCalls.push(key);
        const hit = store.get(key);
        if (!hit) return undefined;
        return new Response(hit.body, { status: hit.status, headers: new Headers(hit.headers) });
      }),
      put: vi.fn(async (req: RequestInfo | URL, res: Response) => {
        const key = toUrl(req);
        const body = await res.clone().text();
        putCalls.push({ url: key, cacheControl: res.headers.get("Cache-Control"), body });
        store.set(key, { body, headers: new Headers(res.headers), status: res.status });
      }),
      delete: vi.fn(async (req: RequestInfo | URL) => {
        const key = toUrl(req);
        deleteCalls.push(key);
        return store.delete(key);
      }),
    } as unknown as Cache;

    return { edgeCache, store, matchCalls, putCalls, deleteCalls };
  }

  it("serves cold sibling isolates from colo edge cache with 0 listOrgs calls and purges cleanly on eviction", async () => {
    const { edgeCache, matchCalls, putCalls, deleteCalls } = createMockEdgeCache();
    const waitUntilPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: vi.fn((p: Promise<unknown>) => {
        waitUntilPromises.push(p);
      }),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    let listOrgsCalls = 0;
    let catalog = [{ slug: "team", flamingoOrgId: "org_team_edge_1" }];
    const listOrgs = async () => {
      listOrgsCalls++;
      return catalog;
    };

    const cacheEnv = { ...env, BOUNCER_ISSUER };

    // 1. Cold isolate miss populates both isolate cache and colo edge cache (via waitUntil).
    expect(
      await resolveOrgIdBySlug(cacheEnv, "team", "https://flamingo.test", { listOrgs, edgeCache, ctx }),
    ).toBe("org_team_edge_1");
    await Promise.all(waitUntilPromises.splice(0));
    expect(listOrgsCalls).toBe(1);
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]!.cacheControl).toBe("public, max-age=300");
    expect(putCalls[0]!.body).toBe("org_team_edge_1");
    const cachedUrl = new URL(putCalls[0]!.url);
    expect(cachedUrl.searchParams.get("issuer")).toBe(BOUNCER_ISSUER);
    expect(cachedUrl.searchParams.get("slug")).toBe("team");

    // 2. Negative lookup is never written to the colo edge cache.
    expect(
      await resolveOrgIdBySlug(cacheEnv, "nonexistent-slug", "https://flamingo.test", { listOrgs, edgeCache, ctx }),
    ).toBeNull();
    await Promise.all(waitUntilPromises.splice(0));
    expect(putCalls).toHaveLength(1);

    // 3. Simulate a cold sibling isolate by clearing isolate memory; edge cache hits with 0 listOrgs calls!
    clearOrgSlugCache();
    const matchesBeforeSibling = matchCalls.length;
    expect(
      await resolveOrgIdBySlug(cacheEnv, "team", "https://flamingo.test", { listOrgs, edgeCache, ctx }),
    ).toBe("org_team_edge_1");
    expect(listOrgsCalls).toBe(1);
    expect(matchCalls.length).toBe(matchesBeforeSibling + 1);

    // 4. Subsequent hit in the same sibling isolate is served from isolate primed cache (0 extra edgeCache.match calls!).
    expect(
      await resolveOrgIdBySlug(cacheEnv, "team", "https://flamingo.test", { listOrgs, edgeCache, ctx }),
    ).toBe("org_team_edge_1");
    expect(listOrgsCalls).toBe(1);
    expect(matchCalls.length).toBe(matchesBeforeSibling + 1);

    // 5. The organization behind the slug changed. A cold isolate serves what the slug's lookup
    // object holds without waiting for the listing, which then corrects every place that knows it.
    catalog = [{ slug: "team", flamingoOrgId: "org_team_edge_2" }];
    await evictOrgSlugEdgeCache(cacheEnv, "team", edgeCache);
    clearOrgSlugCache();
    expect(deleteCalls).toHaveLength(1);
    const listing = Promise.withResolvers<typeof catalog>();
    const slowListOrgs = () => {
      listOrgsCalls++;
      return listing.promise;
    };
    expect(
      await resolveOrgIdBySlug(cacheEnv, "team", "https://flamingo.test", { listOrgs: slowListOrgs, edgeCache, ctx }),
    ).toBe("org_team_edge_1");
    expect(putCalls).toHaveLength(1);
    listing.resolve(catalog);
    while (waitUntilPromises.length > 0) await Promise.all(waitUntilPromises.splice(0));
    expect(listOrgsCalls).toBe(2);
    expect(putCalls.at(-1)!.body).toBe("org_team_edge_2");
    const resolveAgain = () =>
      resolveOrgIdBySlug(cacheEnv, "team", "https://flamingo.test", { listOrgs, ctx, edgeCache: createMockEdgeCache().edgeCache });
    expect(await resolveAgain()).toBe("org_team_edge_2");
    clearOrgSlugCache();
    expect(await resolveAgain()).toBe("org_team_edge_2");
  });

  it("keeps serving a stored slug while the organization directory is down, and drops it once the directory does", async () => {
    const cacheEnv = { ...env, BOUNCER_ISSUER };
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => void pending.push(p),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const resolve = async (listOrgs: () => Promise<Array<{ slug: string; flamingoOrgId: string }>>) => {
      clearOrgSlugCache();
      const orgId = await resolveOrgIdBySlug(cacheEnv, "stored-team", "https://flamingo.test", { listOrgs, ctx });
      while (pending.length > 0) await Promise.all(pending.splice(0));
      return orgId;
    };
    const down = async () => {
      throw new Error("upstream 503");
    };
    expect(await resolve(async () => [{ slug: "stored-team", flamingoOrgId: "org_stored" }])).toBe("org_stored");
    expect(await resolve(down)).toBe("org_stored");
    expect(await resolve(down)).toBe("org_stored");
    expect(await resolve(async () => [])).toBe("org_stored");
    expect(await resolve(async () => [])).toBeNull();
  });

  it("ignores stale in-flight org-slug listings that resolve after cache clear/evict (Wave 34C M1)", async () => {
    const { edgeCache, store, putCalls } = createMockEdgeCache();
    const waitUntilPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: vi.fn((p: Promise<unknown>) => {
        waitUntilPromises.push(p);
      }),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    const cacheEnv = { ...env, BOUNCER_ISSUER };
    const deferred = Promise.withResolvers<Array<{ slug: string; flamingoOrgId: string }>>();

    // 1. Start resolving "old-slug" while listing is in flight (do not await yet).
    const listOrgs = vi.fn(() => deferred.promise);
    const firstLookup = resolveOrgIdBySlug(cacheEnv, "old-slug", "https://flamingo.test", { listOrgs, edgeCache, ctx });
    await vi.waitFor(() => expect(listOrgs).toHaveBeenCalledOnce());

    // 2. Clear isolate cache and evict "old-slug" from edge cache while the first listing is still pending.
    clearOrgSlugCache();
    await evictOrgSlugEdgeCache(cacheEnv, "old-slug", edgeCache);

    // 3. Stale listing now resolves with the pre-rename slug map.
    deferred.resolve([{ slug: "old-slug", flamingoOrgId: "org_renamed_org_1" }]);
    expect(await firstLookup).toBe("org_renamed_org_1");
    await Promise.all(waitUntilPromises.splice(0));

    // Stale result must NOT repopulate edgeCache with "old-slug".
    expect(putCalls).toHaveLength(0);
    expect(store.size).toBe(0);

    // 4. Subsequent lookup for "new-slug" must re-list instead of returning a cached negative null.
    let freshListCalls = 0;
    const resolvedNew = await resolveOrgIdBySlug(cacheEnv, "new-slug", "https://flamingo.test", {
      listOrgs: async () => {
        freshListCalls++;
        return [{ slug: "new-slug", flamingoOrgId: "org_renamed_org_1" }];
      },
      edgeCache,
      ctx,
    });
    await Promise.all(waitUntilPromises.splice(0));
    expect(freshListCalls).toBe(1);
    expect(resolvedNew).toBe("org_renamed_org_1");
  });

  it("redirects /console and /console/* on org subdomains to apex origin and 404s non-site apex routes", async () => {
    const { handleSsrGate } = await import("../src/ssr-gate.ts");
    const subEnv = {
      PUBLIC_ORIGIN: "https://flamingo.test",
      SITE_SUBDOMAIN_BASE: "flamingo.test",
    };

    const rootConsoleRes = handleSsrGate(new Request("https://acme.flamingo.test/console"), subEnv);
    expect(rootConsoleRes?.status).toBe(302);
    expect(rootConsoleRes?.headers.get("Location")).toBe("https://flamingo.test/console");

    const deepConsoleRes = handleSsrGate(
      new Request("https://acme.flamingo.test/console/settings/connections?setup=github"),
      subEnv,
    );
    expect(deepConsoleRes?.status).toBe(302);
    expect(deepConsoleRes?.headers.get("Location")).toBe(
      "https://flamingo.test/console/settings/connections?setup=github",
    );

    const subApexRootRes = handleSsrGate(new Request("https://acme.flamingo.test/"), subEnv);
    expect(subApexRootRes?.status).toBe(404);

    // Apex allowlisted routes pass through (return null) while unmatched routes return 404.
    expect(handleSsrGate(new Request("https://flamingo.test/console"), subEnv)).toBeNull();
    expect(handleSsrGate(new Request("https://flamingo.test/settings"), subEnv)?.status).toBe(404);
  });
});
