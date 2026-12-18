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
import { buildFlamingoBackend } from "../src/backend.ts";
import {
  BUILTIN_STARTER_ORG_ID,
  BUILTIN_STARTERS,
  findBuiltinStarter,
} from "../src/starters.ts";
import {
  createDatabase,
  getVisibleTemplate,
  listVisibleTemplates,
  resolveTemplateRef,
} from "../src/templates.ts";

const ORIGIN = "https://flamingo.test";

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
});
