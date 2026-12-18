import { describe, expect, it } from "vitest";
import { compileRules, isHtmlPage, lintPageHtml } from "@flamingo/core";
import {
  createId,
  doNames,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type QueryResponse,
} from "@flamingo/protocol";
import { env } from "./env.ts";
import { APP_ORIGIN } from "./fake-bouncer.ts";
import { buildFlamingoBackend } from "../src/backend.ts";
import { databaseCodeRuntime } from "../src/code/service.ts";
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

  it("compiles every bundled starter binding cleanly via oxc isolatedDeclarations with zero warnings", async () => {
    const runtime = databaseCodeRuntime(env, { orgId: "org_compile", databaseId: "db_compile" });
    const allBindings = BUILTIN_STARTERS.flatMap((starter) =>
      starter.bindings.map((binding) => ({ slug: starter.slug, binding })),
    );
    expect(allBindings.length).toBeGreaterThan(0);

    for (const { slug, binding } of allBindings) {
      const inspected = await runtime.inspect({ key: null, source: binding.source, cpuMs: 5_000 });
      expect(inspected, `${slug}/${binding.name} failed oxc compile`).not.toHaveProperty("thrown");
      if ("thrown" in inspected) throw new Error(inspected.thrown.message);
      expect(inspected.typeWarnings, `${slug}/${binding.name} isolatedDeclarations warnings`).toEqual([]);
      expect(inspected.methods.length, `${slug}/${binding.name} methods`).toBeGreaterThan(0);
      expect(inspected.types.trim().length, `${slug}/${binding.name} types`).toBeGreaterThan(0);
    }
  });
});
