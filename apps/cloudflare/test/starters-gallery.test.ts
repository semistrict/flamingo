import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { compileRules, isHtmlPage, lintPageHtml } from "@flamingo/core";
import {
  createId,
  doNames,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  toFlamingoError,
  type AuthContext,
  type QueryResponse,
} from "@flamingo/protocol";
import { env } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import { buildFlamingoBackend } from "../src/backend.ts";
import { databaseCodeRunner, databaseCodeRuntime } from "../src/code/service.ts";
import {
  BUILTIN_STARTER_ORG_ID,
  BUILTIN_STARTERS,
  findBuiltinStarter,
  materializeBuiltinStarter,
} from "../src/starters.ts";
import {
  createDatabase,
  getVisibleTemplate,
  listVisibleTemplates,
  resolveTemplateRef,
} from "../src/templates.ts";

const ORIGIN = APP_ORIGIN;

async function signInTestUser(sub: string, bouncerOrgId: string, roles: string[] = ["member"]) {
  const id_token = fakeBouncer.signIdToken({
    sub,
    name: sub,
    org_id: bouncerOrgId,
    org_name: "Starter Gatekeeper Org",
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
  const base = APP_ORIGIN + "/v1/orgs/" + orgId;
  const manage = (fields: Record<string, string>) =>
    SELF.fetch(base + "/connections", {
      headers,
      method: "POST",
      body: new URLSearchParams({ uid, ...fields }),
      redirect: "manual",
    });
  return { headers, uid, orgId, auth, base, manage };
}

async function createTestOrg(label: string) {
  const orgId = createId("org");
  const ownerId = createId("user");
  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: `Starters ${label}`, opsLimit: 250_000 });
  await env.MEMBER_DO.getByName(doNames.member(orgId, ownerId)).upsertMember({
    orgId,
    principalId: ownerId,
    principalType: "user",
    roles: ["admin"],
    dbGrants: ["*"],
  });
  const owner: AuthContext = {
    orgId,
    principalType: "user",
    uid: ownerId,
    issuer: null,
    member: { id: `mem_${orgId}:${ownerId}`, roles: ["admin"], dbGrants: ["*"] },
    dbRoles: [],
    agent: null,
    session: null,
    claims: { name: "Starter Tester" },
    scopes: ["*"],
  };
  return { orgId, ownerId, owner, orgStub, backend: buildFlamingoBackend(env, ORIGIN) };
}

describe("Built-in Day-1 Starter Gallery", () => {
  it("bundles all expected interactive starters and exposes them in listVisibleTemplates without FEATURED_TEMPLATES", async () => {
    const slugs = BUILTIN_STARTERS.map((s) => s.slug);
    expect(slugs).toEqual(
      expect.arrayContaining([
        "issue-tracker",
        "polls",
        "agent-board",
        "aws-ops",
        "cloudflare-ops",
        "github-repo-pulse",
        "charts",
        "explainer-doc",
        "workspace-calendar",
      ]),
    );
    expect(new Set(slugs).size).toBe(slugs.length);

    const { orgId, owner } = await createTestOrg("list");
    const envWithoutFeatured = { ...env, FEATURED_TEMPLATES: undefined };
    const visible = await listVisibleTemplates(envWithoutFeatured, orgId);
    const visibleSlugs = visible
      .filter((t) => t.orgId === BUILTIN_STARTER_ORG_ID)
      .map((t) => t.databaseId);
    expect(visibleSlugs).toEqual(slugs);

    for (const starter of BUILTIN_STARTERS) {
      expect(resolveTemplateRef(envWithoutFeatured, starter.slug)).toEqual({
        orgId: BUILTIN_STARTER_ORG_ID,
        databaseId: starter.slug,
      });
      expect(
        resolveTemplateRef(envWithoutFeatured, `${BUILTIN_STARTER_ORG_ID}/${starter.slug}`),
      ).toEqual({
        orgId: BUILTIN_STARTER_ORG_ID,
        databaseId: starter.slug,
      });
      expect(findBuiltinStarter(starter.slug)?.slug).toBe(starter.slug);
      expect(findBuiltinStarter(`${BUILTIN_STARTER_ORG_ID}/${starter.slug}`)?.slug).toBe(
        starter.slug,
      );
      const info = await getVisibleTemplate(envWithoutFeatured, owner, starter.slug);
      expect(info).toMatchObject({
        orgId: BUILTIN_STARTER_ORG_ID,
        databaseId: starter.slug,
        title: starter.title,
        visibility: "public",
      });
    }
  });

  it.each(BUILTIN_STARTERS)(
    "instantiates starter '$slug' into a fresh DatabaseDO with valid rules, seed data, UI kit HTML, APIs, and bindings",
    async (starter) => {
      // 1. Rules compile cleanly and all HTML pages pass lint + include Flamingo UI kit.
      expect(compileRules(starter.rules).diagnostics).toEqual([]);
      const htmlPages = starter.pages.filter((p) => isHtmlPage({ contentType: p.contentType, route: p.route }));
      expect(htmlPages.length).toBeGreaterThan(0);
      for (const page of htmlPages) {
        const lint = lintPageHtml(page.body);
        expect(lint.errors, `${starter.slug}${page.route} HTML lint errors`).toEqual([]);
        expect(page.body, `${starter.slug}${page.route} missing ui.css`).toContain("/__flamingo/ui.css");
        expect(page.body, `${starter.slug}${page.route} missing ui.js`).toContain("/__flamingo/ui.js");
      }

      // 2. Materialize into a fresh org & DatabaseDO via createDatabase({ template: slug }).
      const { orgId, owner, backend } = await createTestOrg(starter.slug);
      const envWithoutFeatured = { ...env, FEATURED_TEMPLATES: undefined };
      const created = await createDatabase(envWithoutFeatured, owner, {
        template: starter.slug,
      });
      expect(created.orgId).toBe(orgId);
      expect(created.name).toBe(starter.title);
      expect(created.ownerId).toBe(owner.uid);
      expect(created.hasSite).toBe(true);
      expect(created.siteRoute).toBe("/");

      // Idempotent retry with the same explicit ID returns the existing database untouched.
      const retried = await createDatabase(envWithoutFeatured, owner, {
        template: starter.slug,
        id: created.id,
      });
      expect(retried.id).toBe(created.id);

      const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, created.id));

      // 3. Rules & index settings are installed.
      const activeRules = await dbStub.rulesGet(owner);
      expect(activeRules.version).toBeGreaterThanOrEqual(1);
      expect(activeRules.rules.trim().length).toBeGreaterThan(0);
      expect(activeRules.indexes).toEqual(starter.indexes);
      expect(activeRules.indexedFields).toEqual(starter.indexedFields);
      expect(activeRules.fullTextFields).toEqual(starter.fullTextFields);
      expect(activeRules.vectorFields).toEqual(starter.vectorFields);

      // 4. Every seeded document with an explicit ID exists in the fresh DatabaseDO.
      for (const doc of starter.seed) {
        if (!doc.id) continue;
        const stored = await dbStub.getRecord(owner, `${doc.collection}/${doc.id}`);
        expect(stored, `missing seed doc ${doc.collection}/${doc.id}`).not.toBeNull();
      }

      // 5. All hosted site pages are stored in flamingo:pages and index resolves.
      const pagesRes = (await dbStub.queryRecords(owner, {
        collection: RESERVED_PAGES_COLLECTION,
        collectionGroup: false,
        recursive: false,
        limit: 100,
        explain: false,
      })) as unknown as QueryResponse;
      expect(pagesRes.records.length).toBe(starter.pages.length);

      // 6. All declared outside APIs are installed in flamingo:apis.
      if (starter.apis.length > 0) {
        const apisRes = (await dbStub.queryRecords(owner, {
          collection: RESERVED_APIS_COLLECTION,
          collectionGroup: false,
          recursive: false,
          limit: 100,
          explain: false,
        })) as unknown as QueryResponse;
        expect(apisRes.records.map((r) => r.id).sort()).toEqual(
          starter.apis.map((a) => a.id).sort(),
        );
      }

      // 7. All declared stored bindings are installed in flamingo:bindings and describe cleanly.
      if (starter.bindings.length > 0) {
        const bindingsRes = (await dbStub.queryRecords(owner, {
          collection: RESERVED_BINDINGS_COLLECTION,
          collectionGroup: false,
          recursive: false,
          limit: 100,
          explain: false,
        })) as unknown as QueryResponse;
        expect(bindingsRes.records.map((r) => r.id).sort()).toEqual(
          starter.bindings.map((b) => b.name).sort(),
        );
        const described = await backend.codeDescribe(owner, { databaseId: created.id });
        for (const binding of starter.bindings) {
          expect(described).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ name: binding.name, kind: "binding" }),
            ]),
          );
        }
      }
    },
  );

  it("materializes the Keyless AWS Ops starter with sample snapshots and working AWS_OPS.status()", async () => {
    const { orgId, owner, backend } = await createTestOrg("aws-ops-live");
    const created = await createDatabase(env, owner, { template: "aws-ops" });
    expect(created.name).toBe("Keyless AWS Ops Dashboard");
    expect(created.hasSite).toBe(true);

    const run = await backend.codeExecute(owner, {
      databaseId: created.id,
      code: `export default async (env) => ({
        status: await env.AWS_OPS.status(),
        summary: await env.AWS_OPS.summary(),
      })`,
    });
    expect(run.result).toMatchObject({
      status: {
        connected: false,
        demoMode: true,
        canSync: true,
        region: "us-east-1",
      },
      summary: {
        region: "us-east-1",
        lambdaCount: 6,
        bucketCount: 4,
        instanceCount: 5,
      },
    });
    expect(orgId).toBeTruthy();
  });

  it("cleans up the partially populated database when starter materialization fails mid-way", async () => {
    const { orgId, owner, orgStub } = await createTestOrg("rollback");
    const baseStarter = findBuiltinStarter("polls");
    expect(baseStarter).not.toBeNull();

    const failedId = createId("database");
    const brokenStarter = {
      ...baseStarter!,
      bindings: [
        {
          name: "invalid-binding-name",
          description: "Intentionally invalid binding to trigger mid-materialization failure",
          source: "",
        },
      ],
    };

    await expect(
      materializeBuiltinStarter(env, owner, brokenStarter, { id: failedId }),
    ).rejects.toThrow();

    expect(await orgStub.getDatabaseMeta(failedId)).toBeNull();
    const failedDb = env.DATABASE_DO.getByName(doNames.database(orgId, failedId));
    let rulesErr: unknown = null;
    try {
      await failedDb.rulesGet(owner);
    } catch (err) {
      rulesErr = err;
    }
    expect(String(rulesErr)).toContain("Database has not been initialized.");

    // Direct importStarter calls without a matching pending importToken are rejected.
    const openDb = await createDatabase(env, owner, { name: "Already Open" });
    const openStub = env.DATABASE_DO.getByName(doNames.database(orgId, openDb.id));
    let importErr: unknown = null;
    try {
      await openStub.importStarter(
        owner,
        {
          rules: {
            rules: baseStarter!.rules,
            indexes: baseStarter!.indexes,
            indexedFields: baseStarter!.indexedFields,
            fullTextFields: baseStarter!.fullTextFields,
            vectorFields: baseStarter!.vectorFields,
          },
          seed: [],
          apis: [],
          bindings: [],
          pages: [],
        },
        "tok_invalid",
      );
    } catch (err) {
      importErr = err;
    }
    expect(String(importErr)).toContain("not waiting for this starter");
  });

  it("gives FEATURED_TEMPLATES precedence over built-in starters with the same slug and avoids duplicates", async () => {
    const featuredOrg = await createTestOrg("featured-source");
    const consumerOrg = await createTestOrg("featured-consumer");

    const sourceDb = await createDatabase(
      { ...env, FEATURED_TEMPLATES: undefined },
      featuredOrg.owner,
      { name: "Operator Agent Board" },
    );
    await env.DATABASE_DO.getByName(doNames.database(featuredOrg.orgId, sourceDb.id)).createRecord(
      featuredOrg.owner,
      "meta",
      { marker: "from-featured-template" },
      { id: "origin" },
    );
    await featuredOrg.orgStub.setDatabaseTemplate(sourceDb.id, {
      title: "Operator Agent Board",
      description: "Deployment-configured featured template overriding agent-board.",
      visibility: "public",
    });

    const featuredRef = `${featuredOrg.orgId}/${sourceDb.id}`;
    const envWithFeatured = {
      ...env,
      FEATURED_TEMPLATES: JSON.stringify({ "agent-board": featuredRef }),
    };

    // Featured slug wins in resolveTemplateRef and getVisibleTemplate.
    expect(resolveTemplateRef(envWithFeatured, "agent-board")).toEqual({
      orgId: featuredOrg.orgId,
      databaseId: sourceDb.id,
    });
    const visibleInfo = await getVisibleTemplate(envWithFeatured, consumerOrg.owner, "agent-board");
    expect(visibleInfo).toMatchObject({
      orgId: featuredOrg.orgId,
      databaseId: sourceDb.id,
      title: "Operator Agent Board",
      visibility: "public",
    });

    // listVisibleTemplates includes the featured template and omits built-in flamingo/agent-board.
    const listed = await listVisibleTemplates(envWithFeatured, consumerOrg.orgId);
    expect(listed.some((t) => t.orgId === featuredOrg.orgId && t.databaseId === sourceDb.id)).toBe(true);
    expect(listed.some((t) => t.orgId === BUILTIN_STARTER_ORG_ID && t.databaseId === "agent-board")).toBe(false);

    // Instantiating bare "agent-board" copies the featured template, not the built-in starter.
    const copied = await createDatabase(envWithFeatured, consumerOrg.owner, {
      template: "agent-board",
      name: "My Operator Board",
    });
    const copiedMarker = (await env.DATABASE_DO.getByName(
      doNames.database(consumerOrg.orgId, copied.id),
    ).getRecord(consumerOrg.owner, "meta/origin")) as unknown as { data?: Record<string, unknown> } | null;
    expect(copiedMarker?.data).toMatchObject({ marker: "from-featured-template" });

    // Explicit qualified built-in ref still resolves to the built-in starter.
    const explicitBuiltin = await getVisibleTemplate(
      envWithFeatured,
      consumerOrg.owner,
      `${BUILTIN_STARTER_ORG_ID}/agent-board`,
    );
    expect(explicitBuiltin).toMatchObject({
      orgId: BUILTIN_STARTER_ORG_ID,
      databaseId: "agent-board",
    });
  });

  it("compiles AWS_OPS.ts, CLOUDFLARE.ts, and GITHUB.ts cleanly via oxc isolatedDeclarations with zero warnings", async () => {
    const runtime = databaseCodeRuntime(env, { orgId: "org_compile", databaseId: "db_compile" });
    const expectations: Array<{
      slug: string;
      bindingName: string;
      expectedMethods: string[];
      expectedTypes: string[];
    }> = [
      {
        slug: "aws-ops",
        bindingName: "AWS_OPS",
        expectedMethods: ["listResources", "openLambda", "status", "summary", "sync"],
        expectedTypes: ["class LambdaHandle"],
      },
      {
        slug: "cloudflare-ops",
        bindingName: "CLOUDFLARE",
        expectedMethods: ["openWorker", "openZone", "status", "summary", "sync"],
        expectedTypes: ["class WorkerHandle", "class ZoneHandle"],
      },
      {
        slug: "github-repo-pulse",
        bindingName: "GITHUB",
        expectedMethods: ["listApprovedRepos", "openRepo"],
        expectedTypes: ["class RepoHandle", "issues(", "releases("],
      },
    ];

    for (const item of expectations) {
      const starter = findBuiltinStarter(item.slug);
      expect(starter, `missing starter ${item.slug}`).not.toBeNull();
      const binding = starter!.bindings.find((b) => b.name === item.bindingName);
      expect(binding, `missing binding ${item.bindingName} in ${item.slug}`).toBeDefined();

      const inspected = await runtime.inspect({ key: null, source: binding!.source, cpuMs: 5_000 });
      expect(inspected, `${item.bindingName} failed oxc compile`).not.toHaveProperty("thrown");
      if ("thrown" in inspected) throw new Error(inspected.thrown.message);
      expect(inspected.typeWarnings, `${item.bindingName} isolatedDeclarations warnings`).toEqual([]);
      expect(inspected.methods).toEqual(item.expectedMethods);
      for (const snippet of item.expectedTypes) {
        expect(inspected.types).toContain(snippet);
      }
    }
  });

  it("enforces Cloudflare Gatekeeper capabilities in CLOUDFLARE.openWorker(), openZone(), status(), and summary()", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signInTestUser("cf-gk-admin", "org_cf_gk_starter", ["admin"]);
      const member = await signInTestUser("cf-gk-member", "org_cf_gk_starter", ["member"]);
      const envWithoutFeatured = { ...env, FEATURED_TEMPLATES: undefined };
      const created = await createDatabase(envWithoutFeatured, admin.auth, { template: "cloudflare-ops" });
      const dbStub = env.DATABASE_DO.getByName(doNames.database(admin.orgId, created.id));
      const runner = databaseCodeRunner(env, ORIGIN, { orgId: admin.orgId, databaseId: created.id });

      const ACCOUNT_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const ACCOUNT_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      const ZONE_A = "11111111111111111111111111111111";
      const ZONE_B = "22222222222222222222222222222222";

      // Before the org Cloudflare connection is ready, openWorker/openZone/sync fail closed with FORBIDDEN_SCOPE.
      for (const snippet of [
        `export default async (env) => env.CLOUDFLARE.openWorker("${ACCOUNT_A}", "edge-api").summary()`,
        `export default async (env) => env.CLOUDFLARE.openZone("${ZONE_A}").summary()`,
        `export default async (env) => env.CLOUDFLARE.sync()`,
      ]) {
        let err: unknown;
        try {
          await runner.execute(admin.auth, snippet);
        } catch (caught) {
          err = caught;
        }
        expect(toFlamingoError(err)).toMatchObject({ code: "FORBIDDEN_SCOPE" });
      }

      // Seed multi-account inventory records with valid 32-hex Cloudflare IDs.
      await dbStub.batch(admin.auth, [
        {
          op: "update",
          path: "cf_meta/latest",
          data: {
            connected: true,
            demoMode: false,
            activeAccountId: ACCOUNT_A,
            activeAccountName: "Prod Account A",
            lastSyncedAt: "2026-12-18T12:00:00.000Z",
            lastSyncedBy: "admin",
          },
        },
        {
          op: "create",
          collection: "cf_accounts",
          id: `acc_${ACCOUNT_A}`,
          data: { accountId: ACCOUNT_A, name: "Prod Account A", type: "enterprise" },
        },
        {
          op: "create",
          collection: "cf_accounts",
          id: `acc_${ACCOUNT_B}`,
          data: { accountId: ACCOUNT_B, name: "Staging Account B", type: "standard" },
        },
        {
          op: "create",
          collection: "cf_zones",
          id: `zone_${ZONE_A}`,
          data: {
            accountId: ACCOUNT_A,
            zoneId: ZONE_A,
            name: "acme.dev",
            status: "active",
            paused: false,
            plan: "Enterprise",
            nameServers: ["ns1.cloudflare.com"],
          },
        },
        {
          op: "create",
          collection: "cf_zones",
          id: `zone_${ZONE_B}`,
          data: {
            accountId: ACCOUNT_A,
            zoneId: ZONE_B,
            name: "internal.acme.dev",
            status: "active",
            paused: false,
            plan: "Pro",
            nameServers: ["ns1.cloudflare.com"],
          },
        },
        {
          op: "create",
          collection: "cf_workers",
          id: `wrk_${ACCOUNT_A}_edge-api`,
          data: {
            accountId: ACCOUNT_A,
            scriptName: "edge-api",
            compatibilityDate: "2026-11-01",
            usageModel: "standard",
            handlers: ["fetch"],
          },
        },
        {
          op: "create",
          collection: "cf_workers",
          id: `wrk_${ACCOUNT_A}_billing-cron`,
          data: {
            accountId: ACCOUNT_A,
            scriptName: "billing-cron",
            compatibilityDate: "2026-11-01",
            usageModel: "standard",
            handlers: ["scheduled"],
          },
        },
      ]);

      // Create org Cloudflare connection and approve with scoped account, zone, and worker grants.
      expect(
        (
          await admin.manage({
            action: "create",
            name: "cloudflare",
            kind: "bearer",
            preset: "cloudflare",
            host: "api.cloudflare.com",
            secret: "cfat_starter_test_secret",
          })
        ).status,
      ).toBe(303);

      expect(
        (
          await SELF.fetch(`${admin.base}/dbs/${created.id}/apis/cloudflare/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              automation: true,
              resources: [
                { kind: "account", id: ACCOUNT_A, label: "Prod Account A" },
                { kind: "zone", id: ZONE_A, label: "acme.dev" },
                { kind: "worker", id: `${ACCOUNT_A}/edge-api`, label: "edge-api" },
              ],
            }),
          })
        ).status,
      ).toBe(200);

      // Non-operator org member gets caller-scoped counts and succeeds on granted worker + zone handles.
      const allowedRun = await runner.execute(
        member.auth,
        `export default async function (env) {
          const status = await env.CLOUDFLARE.status();
          const summaryA = await env.CLOUDFLARE.summary();
          const summaryB = await env.CLOUDFLARE.summary("${ACCOUNT_B}");
          const worker = await env.CLOUDFLARE.openWorker("${ACCOUNT_A}", "edge-api").summary();
          const zone = await env.CLOUDFLARE.openZone("${ZONE_A}").summary();
          return { status, summaryA, summaryB, worker, zone };
        }`,
      );
      expect(allowedRun.result).toMatchObject({
        status: {
          connected: true,
          canSync: false,
          activeAccountId: ACCOUNT_A,
          counts: { accounts: 1, zones: 1, workers: 1, d1: 0, r2: 0 },
        },
        summaryA: {
          accountId: ACCOUNT_A,
          name: "Prod Account A",
          zones: 1,
          workers: 1,
          d1: 0,
          r2: 0,
        },
        summaryB: null,
        worker: {
          accountId: ACCOUNT_A,
          scriptName: "edge-api",
          usageModel: "standard",
        },
        zone: {
          accountId: ACCOUNT_A,
          zoneId: ZONE_A,
          name: "acme.dev",
          status: "active",
        },
      });

      // Ungranted worker, ungranted account, and ungranted zone all fail closed with FORBIDDEN_SCOPE.
      for (const snippet of [
        `export default async (env) => env.CLOUDFLARE.openWorker("${ACCOUNT_A}", "billing-cron").summary()`,
        `export default async (env) => env.CLOUDFLARE.openWorker("${ACCOUNT_B}", "edge-api").summary()`,
        `export default async (env) => env.CLOUDFLARE.openZone("${ZONE_B}").summary()`,
      ]) {
        let deniedErr: unknown;
        try {
          await runner.execute(member.auth, snippet);
        } catch (caught) {
          deniedErr = caught;
        }
        expect(toFlamingoError(deniedErr)).toMatchObject({ code: "FORBIDDEN_SCOPE" });
      }
    } finally {
      restore();
    }
  });

  it("enforces GitHub Gatekeeper capabilities in GITHUB.listApprovedRepos() and GITHUB.openRepo()", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const fallback = globalThis.fetch;
    try {
      const admin = await signInTestUser("gh-gk-admin", "org_gh_gk_starter", ["admin"]);
      const member = await signInTestUser("gh-gk-member", "org_gh_gk_starter", ["member"]);
      const envWithoutFeatured = { ...env, FEATURED_TEMPLATES: undefined };
      const created = await createDatabase(envWithoutFeatured, admin.auth, { template: "github-repo-pulse" });
      const runner = databaseCodeRunner(env, ORIGIN, { orgId: admin.orgId, databaseId: created.id });

      // Before connection approval, listApprovedRepos() fails closed to [] and openRepo() throws FORBIDDEN_SCOPE.
      const beforeRun = await runner.execute(
        member.auth,
        `export default async (env) => env.GITHUB.listApprovedRepos()`,
      );
      expect(beforeRun.result).toEqual([]);

      let unreadyErr: unknown;
      try {
        await runner.execute(
          member.auth,
          `export default async (env) => env.GITHUB.openRepo("semistrict/flamingo").info()`,
        );
      } catch (caught) {
        unreadyErr = caught;
      }
      expect(toFlamingoError(unreadyErr)).toMatchObject({ code: "FORBIDDEN_SCOPE" });

      // Create org GitHub bearer connection and approve scoped to a single repository.
      expect(
        (
          await admin.manage({
            action: "create",
            name: "github",
            kind: "bearer",
            preset: "github",
            host: "api.github.com",
            secret: "ghp_starter_test_secret",
          })
        ).status,
      ).toBe(303);

      expect(
        (
          await SELF.fetch(`${admin.base}/dbs/${created.id}/apis/github/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              automation: true,
              resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
            }),
          })
        ).status,
      ).toBe(200);

      const upstreamHits: Array<{ url: string; auth: string | null }> = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const parsed = new URL(req.url);
        if (parsed.hostname === "api.github.com") {
          upstreamHits.push({ url: req.url, auth: req.headers.get("Authorization") });
          if (parsed.pathname === "/repos/semistrict/flamingo") {
            return Response.json({
              full_name: "semistrict/flamingo",
              description: "Agent-native reactive document BaaS",
              default_branch: "main",
              private: true,
              stargazers_count: 42,
              forks_count: 5,
              open_issues_count: 3,
              html_url: "https://github.com/semistrict/flamingo",
              updated_at: "2026-12-18T11:00:00.000Z",
            });
          }
          if (parsed.pathname === "/repos/semistrict/flamingo/pulls") {
            return Response.json([
              {
                number: 101,
                title: "feat: gatekeeper capabilities",
                state: "open",
                user: { login: "ada" },
                draft: false,
                labels: [{ name: "security" }],
                updated_at: "2026-12-18T11:30:00.000Z",
                html_url: "https://github.com/semistrict/flamingo/pull/101",
              },
            ]);
          }
          if (parsed.pathname === "/repos/semistrict/flamingo/issues") {
            return Response.json([
              {
                number: 102,
                title: "Add scoped handle inspector",
                state: "open",
                user: { login: "grace" },
                labels: [{ name: "enhancement" }],
                comments: 4,
                updated_at: "2026-12-18T11:45:00.000Z",
                html_url: "https://github.com/semistrict/flamingo/issues/102",
              },
              {
                number: 101,
                title: "feat: gatekeeper capabilities",
                state: "open",
                user: { login: "ada" },
                pull_request: { url: "https://api.github.com/repos/semistrict/flamingo/pulls/101" },
                updated_at: "2026-12-18T11:30:00.000Z",
                html_url: "https://github.com/semistrict/flamingo/pull/101",
              },
            ]);
          }
          if (parsed.pathname === "/repos/semistrict/flamingo/releases") {
            return Response.json([
              {
                tag_name: "v1.2.0",
                name: "v1.2.0 — Gatekeeper UI",
                author: { login: "ada" },
                prerelease: false,
                draft: false,
                published_at: "2026-12-17T18:00:00.000Z",
                html_url: "https://github.com/semistrict/flamingo/releases/tag/v1.2.0",
              },
            ]);
          }
          return new Response("Not Found", { status: 404 });
        }
        return fallback(input, init);
      }) as typeof fetch;

      // Non-operator org member is still blocked from direct raw HTTP proxy calls (Gatekeeper-only),
      // while gaining access/discovery on GET /apis/github/access and GET /apis because
      // flamingo:apis/github links gatekeeperBinding: "GITHUB" (which members can invoke).
      const directProxyRes = await SELF.fetch(
        `${admin.base}/dbs/${created.id}/apis/proxy/api.github.com/repos/semistrict/flamingo`,
        { headers: member.headers },
      );
      expect(directProxyRes.status).toBe(403);
      expect(await directProxyRes.json()).toMatchObject({ error: { code: "RULE_DENIED" } });
      expect(upstreamHits).toEqual([]);

      const memberAccessRes = await SELF.fetch(
        `${admin.base}/dbs/${created.id}/apis/github/access`,
        { headers: member.headers },
      );
      expect(memberAccessRes.status).toBe(200);
      expect(await memberAccessRes.json()).toMatchObject({
        apiId: "github",
        grantState: "ready",
      });

      const memberListRes = await SELF.fetch(
        `${admin.base}/dbs/${created.id}/apis`,
        { headers: member.headers },
      );
      expect(memberListRes.status).toBe(200);
      const memberListBody = (await memberListRes.json()) as {
        apis: Array<{ id: string; gatekeeperBinding?: string; grantState?: string }>;
      };
      expect(memberListBody.apis).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "github",
            gatekeeperBinding: "GITHUB",
            grantState: "ready",
          }),
        ]),
      );

      const dbStub = env.DATABASE_DO.getByName(doNames.database(admin.orgId, created.id));
      const adminInspected = await dbStub.inspectPageApi(admin.auth, "github");
      expect(adminInspected.id).toBe("github");

      // Granted repo succeeds for listApprovedRepos(), info(), and pullRequests() through env.GITHUB.
      const grantedRun = await runner.execute(
        member.auth,
        `export default async function (env) {
          const approved = await env.GITHUB.listApprovedRepos();
          const repo = await env.GITHUB.openRepo("semistrict/flamingo");
          const [info, pulls] = await Promise.all([repo.info(), repo.pullRequests("open")]);
          return { approved, info, pulls };
        }`,
      );
      expect(grantedRun.result).toEqual({
        approved: [{ id: "semistrict/flamingo", label: "semistrict/flamingo" }],
        info: {
          fullName: "semistrict/flamingo",
          description: "Agent-native reactive document BaaS",
          defaultBranch: "main",
          private: true,
          stars: 42,
          forks: 5,
          openIssues: 3,
          url: "https://github.com/semistrict/flamingo",
          updatedAt: "2026-12-18T11:00:00.000Z",
        },
        pulls: [
          {
            number: 101,
            title: "feat: gatekeeper capabilities",
            state: "open",
            author: "ada",
            draft: false,
            labels: ["security"],
            updatedAt: "2026-12-18T11:30:00.000Z",
            url: "https://github.com/semistrict/flamingo/pull/101",
          },
        ],
      });
      expect(upstreamHits).toEqual([
        {
          url: "https://api.github.com/repos/semistrict/flamingo",
          auth: "Bearer ghp_starter_test_secret",
        },
        {
          url: "https://api.github.com/repos/semistrict/flamingo/pulls?state=open&per_page=30",
          auth: "Bearer ghp_starter_test_secret",
        },
      ]);
      upstreamHits.length = 0;

      // Granted repo also serves issues() (filtering out PR entries) and releases() through RepoHandle.
      const extraRun = await runner.execute(
        member.auth,
        `export default async function (env) {
          const repo = await env.GITHUB.openRepo("semistrict/flamingo");
          const [issues, releases] = await Promise.all([repo.issues("open"), repo.releases(10)]);
          return { issues, releases };
        }`,
      );
      expect(extraRun.result).toEqual({
        issues: [
          {
            number: 102,
            title: "Add scoped handle inspector",
            state: "open",
            author: "grace",
            labels: ["enhancement"],
            comments: 4,
            updatedAt: "2026-12-18T11:45:00.000Z",
            url: "https://github.com/semistrict/flamingo/issues/102",
          },
        ],
        releases: [
          {
            tagName: "v1.2.0",
            name: "v1.2.0 — Gatekeeper UI",
            author: "ada",
            prerelease: false,
            draft: false,
            publishedAt: "2026-12-17T18:00:00.000Z",
            url: "https://github.com/semistrict/flamingo/releases/tag/v1.2.0",
          },
        ],
      });
      expect(upstreamHits).toEqual([
        {
          url: "https://api.github.com/repos/semistrict/flamingo/issues?state=open&per_page=30",
          auth: "Bearer ghp_starter_test_secret",
        },
        {
          url: "https://api.github.com/repos/semistrict/flamingo/releases?per_page=10",
          auth: "Bearer ghp_starter_test_secret",
        },
      ]);
      upstreamHits.length = 0;

      // Accessing any repository outside the approved repo grant fails closed with FORBIDDEN_SCOPE.
      let deniedRepoErr: unknown;
      try {
        await runner.execute(
          member.auth,
          `export default async (env) => env.GITHUB.openRepo("semistrict/other-repo").info()`,
        );
      } catch (caught) {
        deniedRepoErr = caught;
      }
      expect(toFlamingoError(deniedRepoErr)).toMatchObject({ code: "FORBIDDEN_SCOPE" });
      expect(upstreamHits).toEqual([]);

      // Invalid repo format (path traversal) is rejected before any grant/fetch call.
      let invalidRepoErr: unknown;
      try {
        await runner.execute(
          member.auth,
          `export default async (env) => env.GITHUB.openRepo("../escape").info()`,
        );
      } catch (caught) {
        invalidRepoErr = caught;
      }
      expect(toFlamingoError(invalidRepoErr)).toMatchObject({ code: "CODE_ERROR" });
      expect(upstreamHits).toEqual([]);
    } finally {
      globalThis.fetch = fallback;
      restore();
    }
  });

  it("fails closed with FORBIDDEN_SCOPE in GITHUB.openRepo() when the GitHub connection is ready with zero repo grants", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const fallback = globalThis.fetch;
    try {
      const admin = await signInTestUser("gh-zero-admin", "org_gh_zero_grants", ["admin"]);
      const member = await signInTestUser("gh-zero-member", "org_gh_zero_grants", ["member"]);
      const envWithoutFeatured = { ...env, FEATURED_TEMPLATES: undefined };
      const created = await createDatabase(envWithoutFeatured, admin.auth, { template: "github-repo-pulse" });
      const runner = databaseCodeRunner(env, ORIGIN, { orgId: admin.orgId, databaseId: created.id });

      expect(
        (
          await admin.manage({
            action: "create",
            name: "github",
            kind: "bearer",
            preset: "github",
            host: "api.github.com",
            secret: "ghp_zero_grants_secret",
          })
        ).status,
      ).toBe(303);

      // Approve the GitHub connection as ready with ZERO repo resource grants.
      expect(
        (
          await SELF.fetch(`${admin.base}/dbs/${created.id}/apis/github/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              automation: true,
              resources: [],
            }),
          })
        ).status,
      ).toBe(200);

      const upstreamHits: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (new URL(req.url).hostname === "api.github.com") {
          upstreamHits.push(req.url);
          return Response.json({ full_name: "any/private-repo", private: true });
        }
        return fallback(input, init);
      }) as typeof fetch;

      const approvedRun = await runner.execute(
        member.auth,
        `export default async (env) => env.GITHUB.listApprovedRepos()`,
      );
      expect(approvedRun.result).toEqual([]);

      let deniedErr: unknown;
      try {
        await runner.execute(
          member.auth,
          `export default async (env) => env.GITHUB.openRepo("any/private-repo").info()`,
        );
      } catch (caught) {
        deniedErr = caught;
      }
      expect(toFlamingoError(deniedErr)).toMatchObject({ code: "FORBIDDEN_SCOPE" });
      expect(upstreamHits).toEqual([]);
    } finally {
      globalThis.fetch = fallback;
      restore();
    }
  });

  it("prunes stale cf_zones, cf_workers, cf_d1, cf_r2, and cf_telemetry rows for revoked accounts during CLOUDFLARE.sync()", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const fallback = globalThis.fetch;
    try {
      const admin = await signInTestUser("cf-prune-admin", "org_cf_prune_starter", ["admin"]);
      const envWithoutFeatured = { ...env, FEATURED_TEMPLATES: undefined };
      const created = await createDatabase(envWithoutFeatured, admin.auth, { template: "cloudflare-ops" });
      const dbStub = env.DATABASE_DO.getByName(doNames.database(admin.orgId, created.id));
      const runner = databaseCodeRunner(env, ORIGIN, { orgId: admin.orgId, databaseId: created.id });

      const ACCOUNT_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const ACCOUNT_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      const ZONE_A = "11111111111111111111111111111111";
      const ZONE_B = "22222222222222222222222222222222";

      // Seed cached snapshot rows for both ACCOUNT_A (still approved) and ACCOUNT_B (revoked from org ceiling).
      await dbStub.batch(admin.auth, [
        {
          op: "create",
          collection: "cf_accounts",
          id: `acc_${ACCOUNT_A}`,
          data: { accountId: ACCOUNT_A, name: "Prod Account A", type: "enterprise" },
        },
        {
          op: "create",
          collection: "cf_zones",
          id: `zone_${ZONE_A}`,
          data: { accountId: ACCOUNT_A, zoneId: ZONE_A, name: "prod.acme.dev", status: "active" },
        },
        {
          op: "create",
          collection: "cf_accounts",
          id: `acc_${ACCOUNT_B}`,
          data: { accountId: ACCOUNT_B, name: "Revoked Account B", type: "standard" },
        },
        {
          op: "create",
          collection: "cf_zones",
          id: `zone_${ZONE_B}`,
          data: { accountId: ACCOUNT_B, zoneId: ZONE_B, name: "revoked.example.com", status: "active" },
        },
        {
          op: "create",
          collection: "cf_workers",
          id: `wrk_${ACCOUNT_B}_legacy-worker`,
          data: { accountId: ACCOUNT_B, scriptName: "legacy-worker", handlers: ["fetch"] },
        },
        {
          op: "create",
          collection: "cf_d1",
          id: "d1_revoked_db",
          data: { accountId: ACCOUNT_B, uuid: "revoked-d1-uuid", name: "revoked-db" },
        },
        {
          op: "create",
          collection: "cf_r2",
          id: `r2_${ACCOUNT_B}_revoked-bucket`,
          data: { accountId: ACCOUNT_B, name: "revoked-bucket" },
        },
        {
          op: "create",
          collection: "cf_telemetry",
          id: `gql_${ACCOUNT_B}_legacy-worker`,
          data: { accountId: ACCOUNT_B, service: "legacy-worker", requests: 10, errors: 0, subrequests: 0 },
        },
      ]);

      expect(
        (
          await admin.manage({
            action: "create",
            name: "cloudflare",
            kind: "bearer",
            preset: "cloudflare",
            host: "api.cloudflare.com",
            secret: "cfat_prune_test_secret",
          })
        ).status,
      ).toBe(303);

      // Org ceiling approves ONLY ACCOUNT_A (ACCOUNT_B was revoked).
      expect(
        (
          await SELF.fetch(`${admin.base}/dbs/${created.id}/apis/cloudflare/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              automation: true,
              resources: [{ kind: "account", id: ACCOUNT_A, label: "Prod Account A" }],
            }),
          })
        ).status,
      ).toBe(200);

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const parsed = new URL(req.url);
        if (parsed.hostname === "api.cloudflare.com") {
          if (parsed.pathname === "/client/v4/accounts") {
            return Response.json({
              success: true,
              result: [
                { id: ACCOUNT_A, name: "Prod Account A", type: "enterprise" },
                { id: ACCOUNT_B, name: "Revoked Account B", type: "standard" },
              ],
            });
          }
          if (parsed.pathname === "/client/v4/zones") {
            return Response.json({
              success: true,
              result: [{ id: ZONE_A, name: "prod.acme.dev", status: "active", paused: false, plan: { name: "Enterprise" } }],
            });
          }
          if (parsed.pathname === `/client/v4/accounts/${ACCOUNT_A}/workers/scripts`) {
            return Response.json({
              success: true,
              result: [{ id: "edge-api", compatibility_date: "2026-11-01", usage_model: "standard", handlers: ["fetch"] }],
            });
          }
          if (parsed.pathname === `/client/v4/accounts/${ACCOUNT_A}/d1/database`) {
            return Response.json({ success: true, result: [] });
          }
          if (parsed.pathname === `/client/v4/accounts/${ACCOUNT_A}/r2/buckets`) {
            return Response.json({ success: true, result: { buckets: [] } });
          }
          if (parsed.pathname === "/client/v4/graphql") {
            return Response.json({
              success: true,
              data: { viewer: { accounts: [{ workersInvocationsAdaptive: [] }] } },
            });
          }
          if (parsed.pathname === `/client/v4/accounts/${ACCOUNT_A}/workers/observability/telemetry/query`) {
            return Response.json({ success: true, result: { events: [] } });
          }
          return Response.json({ success: false, errors: [{ message: `Unexpected path: ${parsed.pathname}` }] }, { status: 404 });
        }
        return fallback(input, init);
      }) as typeof fetch;

      const syncRun = await runner.execute(
        admin.auth,
        `export default async (env) => env.CLOUDFLARE.sync()`,
      );
      expect(syncRun.result).toMatchObject({
        ok: true,
        accountId: ACCOUNT_A,
        counts: { accounts: 1, workers: 1, d1: 0, r2: 0, telemetry: 0 },
      });

      const queryCollection = async (collection: string) =>
        (
          (await dbStub.queryRecords(admin.auth, {
            collection,
            collectionGroup: false,
            recursive: false,
            limit: 100,
            explain: false,
          })) as unknown as QueryResponse
        ).records;

      const [accounts, zones, workers, d1, r2, telemetry] = await Promise.all([
        queryCollection("cf_accounts"),
        queryCollection("cf_zones"),
        queryCollection("cf_workers"),
        queryCollection("cf_d1"),
        queryCollection("cf_r2"),
        queryCollection("cf_telemetry"),
      ]);

      expect(accounts.map((r) => r.data.accountId)).toEqual([ACCOUNT_A]);
      expect(zones.map((r) => ({ accountId: r.data.accountId, zoneId: r.data.zoneId }))).toEqual([
        { accountId: ACCOUNT_A, zoneId: ZONE_A },
      ]);
      expect(workers.map((r) => ({ accountId: r.data.accountId, scriptName: r.data.scriptName }))).toEqual([
        { accountId: ACCOUNT_A, scriptName: "edge-api" },
      ]);
      expect(d1).toEqual([]);
      expect(r2).toEqual([]);
      expect(telemetry).toEqual([]);
    } finally {
      globalThis.fetch = fallback;
      restore();
    }
  });
});
