import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { doNames, MAX_SLUG_LENGTH, type RecordEnvelope } from "@flamingo/protocol";
import { buildFlamingoBackend } from "../src/backend.ts";
import {
  isReservedPageSlug,
  isRootRoute,
  isValidPageSlug,
  normalizePageRoute,
  normalizePageTitle,
  slugifyPageTitle,
  validateSafePageRoute,
} from "../src/dos/database-page-slugs.ts";
import type { ResolvedSitePage } from "../src/dos/database-do.ts";
import { handleWorkerApiRequest } from "../src/worker-api.ts";
import { env } from "./env.ts";
import { failure, setup } from "./code-setup.ts";

const ORIGIN = "https://flamingo.test";
const TEST_EXECUTION_CONTEXT = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;

describe("page slug helpers (database-page-slugs.ts)", () => {
  it("slugifies titles, normalizes routes, and restricts only internal site prefixes", () => {
    expect(slugifyPageTitle("Q4 Roadmap & Goals!")).toBe("q4-roadmap-goals");
    expect(slugifyPageTitle("  Café & Über Notes  ")).toBe("cafe-uber-notes");
    expect(slugifyPageTitle("🎉🚀")).toBe("page");
    expect(slugifyPageTitle("Sandbox")).toBe("sandbox-page");

    const veryLong = slugifyPageTitle(`${"a".repeat(47)} bbb`);
    expect(veryLong.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(veryLong.endsWith("-")).toBe(false);
    expect(isValidPageSlug(veryLong)).toBe(true);

    // Ordinary words that are reserved subdomains are allowed as page slugs
    for (const allowed of ["settings", "docs", "admin", "help", "status", "billing", "login", "teams", "about"]) {
      expect(isReservedPageSlug(allowed)).toBe(false);
      expect(isValidPageSlug(allowed)).toBe(true);
      expect(slugifyPageTitle(allowed)).toBe(allowed);
    }

    // Internal site/sandbox prefixes are blocked
    for (const blocked of ["__flamingo", "sandbox"]) {
      expect(isReservedPageSlug(blocked)).toBe(true);
      expect(isValidPageSlug(blocked)).toBe(false);
    }

    expect(normalizePageRoute("")).toBe("/");
    expect(normalizePageRoute("/")).toBe("/");
    expect(normalizePageRoute("///")).toBe("/");
    expect(normalizePageRoute("/q4-roadmap/")).toBe("/q4-roadmap");
    expect(normalizePageRoute("docs//getting-started///")).toBe("/docs/getting-started");

    expect(isRootRoute("/")).toBe(true);
    expect(isRootRoute("/index.html")).toBe(true);
    expect(isRootRoute("///index.html/")).toBe(true);
    expect(isRootRoute("/home")).toBe(false);

    expect(normalizePageTitle(undefined)).toBeUndefined();
    expect(normalizePageTitle("   ")).toBeUndefined();
    expect(normalizePageTitle("  Launch Plan  ")).toBe("Launch Plan");

    expect(validateSafePageRoute("/")).toBe("/");
    expect(validateSafePageRoute("/docs/getting-started/")).toBe("/docs/getting-started");
    for (const badRoute of [
      "",
      "   ",
      "/__flamingo",
      "/__flamingo/ui.js",
      "/sandbox",
      "/sandbox/foo",
      "/../etc/passwd",
      "/./here",
      "/.git/config",
      "/.envrc",
      "/.vscode/tasks.json",
      "/sub/.npmrc",
      "/foo\\bar",
      "/%2e%2e/secret",
      "/a%2fb",
      "/a%5cb",
      "/about?x=1",
      "/about#frag",
      "/about\nbar",
    ]) {
      expect(() => validateSafePageRoute(badRoute)).toThrow();
    }
  });
});

describe("Wave 15B: optional page titles, unique changeable slugs & permanent prior-link redirects", () => {
  it("auto-generates unique slug & route from title and serves title via resolveSitePage", async () => {
    const t = await setup("page-title-auto");

    const created = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      title: "  Q4 Roadmap & Goals!  ",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>Q4 Roadmap</h1>",
    })) as unknown as RecordEnvelope;

    expect(created.data.title).toBe("Q4 Roadmap & Goals!");
    expect(created.data.slug).toBe("q4-roadmap-goals");
    expect(created.data.route).toBe("/q4-roadmap-goals");

    const resolved = (await t.dbStub.resolveSitePage(t.owner, "/q4-roadmap-goals")) as ResolvedSitePage | null;
    expect(resolved).not.toBeNull();
    expect(resolved?.pageId).toBe(created.id);
    expect(resolved?.route).toBe("/q4-roadmap-goals");
    expect(resolved?.title).toBe("Q4 Roadmap & Goals!");
    expect(resolved?.redirectTo).toBeUndefined();
    expect(resolved?.body).toContain("Q4 Roadmap");
  });

  it("disambiguates duplicate titles atomically inside a single batch and across sequential creates", async () => {
    const t = await setup("page-title-batch-collision");

    const batchOut = (await t.dbStub.batch(t.owner, [
      {
        op: "create",
        collection: "flamingo:pages",
        data: {
          title: "Meeting Notes",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><h1>Notes 1</h1>",
        },
      },
      {
        op: "create",
        collection: "flamingo:pages",
        data: {
          title: "Meeting Notes",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><h1>Notes 2</h1>",
        },
      },
      {
        op: "create",
        collection: "flamingo:pages",
        data: {
          title: "Meeting Notes",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><h1>Notes 3</h1>",
        },
      },
    ])) as unknown as { results: RecordEnvelope[] };

    const pages = batchOut.results;
    expect(pages.map((p) => p.data.slug)).toEqual(["meeting-notes", "meeting-notes-2", "meeting-notes-3"]);
    expect(pages.map((p) => p.data.route)).toEqual(["/meeting-notes", "/meeting-notes-2", "/meeting-notes-3"]);

    const fourth = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      title: "Meeting Notes",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>Notes 4</h1>",
    })) as unknown as RecordEnvelope;
    expect(fourth.data.slug).toBe("meeting-notes-4");
    expect(fourth.data.route).toBe("/meeting-notes-4");
  });

  it("validates explicit slugs, allows ordinary words, rejects internal prefixes/bad chars/conflicts, and validates titles", { timeout: 15_000 }, async () => {
    const t = await setup("page-slug-validation");

    // Ordinary words like settings, docs, help are allowed as page slugs
    const allowedBatch = (await t.dbStub.batch(
      t.owner,
      ["settings", "docs", "help"].map((slug) => ({
        op: "create" as const,
        collection: "flamingo:pages",
        data: {
          slug,
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><h1>${slug}</h1>`,
        },
      })),
    )) as unknown as { results: RecordEnvelope[] };
    expect(allowedBatch.results.map((r) => ({ slug: r.data.slug, route: r.data.route }))).toEqual([
      { slug: "settings", route: "/settings" },
      { slug: "docs", route: "/docs" },
      { slug: "help", route: "/help" },
    ]);

    // Internal site prefixes, invalid slug syntax, non-string slug, and conflicting route+slug are rejected
    const invalidPayloads: Array<Record<string, unknown>> = [
      { slug: "__flamingo" },
      { slug: "sandbox" },
      { slug: "-leading" },
      { slug: "trailing-" },
      { slug: "has_underscore" },
      { slug: "has.dot" },
      { slug: "bad slug" },
      { slug: "a".repeat(49) },
      { slug: 123 },
      { route: "/", slug: "home" },
      { route: "/index.html", slug: "home" },
      { route: "/other", slug: "mismatch" },
      { route: "/bad-title", title: 42 },
      { route: "/long-title", title: "x".repeat(201) },
    ];
    const invalidErrors = await Promise.all(
      invalidPayloads.map((extra) =>
        failure(
          t.dbStub.createRecord(t.owner, "flamingo:pages", {
            contentType: "text/html; charset=utf-8",
            body: "<!doctype html><h1>Bad</h1>",
            ...extra,
          }),
        ),
      ),
    );
    for (const err of invalidErrors) {
      expect(err.code).toBe("INVALID_QUERY");
    }

    // Duplicate explicit slug fails with VERSION_CONFLICT and self-healing hint
    const dupErr = await failure(
      t.dbStub.createRecord(t.owner, "flamingo:pages", {
        slug: "docs",
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><h1>Dup</h1>",
      }),
    );
    expect(dupErr.code).toBe("VERSION_CONFLICT");
    expect(dupErr.hint).toContain("docs-2");

    // Whitespace-only title is omitted cleanly
    const blankTitle = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      route: "/blank-title",
      title: "   ",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>Blank</h1>",
    })) as unknown as RecordEnvelope;
    expect("title" in blankTitle.data).toBe(false);
    expect(blankTitle.data.route).toBe("/blank-title");
  });

  it("tracks permanent aliases across A -> B -> C renames (beating SPA fallback), allows self-reclaim, blocks hijack, and cleans up on delete", { timeout: 30_000 }, async () => {
    const t = await setup("page-slug-redirects");

    // Create an SPA fallback root page so we verify prior-link aliases beat SPA fallback!
    await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      route: "/",
      title: "Home",
      spaFallback: true,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>SPA Home</h1>",
    });

    // 1. Create page at /a
    const pageA = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      title: "Launch Alpha",
      slug: "a",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>Page Content</h1>",
    })) as unknown as RecordEnvelope;
    expect(pageA.data.slug).toBe("a");
    expect(pageA.data.route).toBe("/a");

    // 2. Rename A -> B -> C
    const pageB = (await t.dbStub.updateRecord(t.owner, pageA.path, { slug: "b" })) as unknown as RecordEnvelope;
    expect(pageB.data.slug).toBe("b");
    expect(pageB.data.route).toBe("/b");

    const pageC = (await t.dbStub.updateRecord(t.owner, pageA.path, { slug: "c" })) as unknown as RecordEnvelope;
    expect(pageC.data.slug).toBe("c");
    expect(pageC.data.route).toBe("/c");

    // /a and /b resolve as permanent redirects to /c (even though / has spaFallback: true!)
    const redirA = (await t.dbStub.resolveSitePage(t.owner, "/a")) as ResolvedSitePage | null;
    expect(redirA).toMatchObject({
      pageId: pageA.id,
      route: "/c",
      redirectTo: "/c",
      title: "Launch Alpha",
      cacheControl: "no-store",
      etag: "",
    });

    const redirB = (await t.dbStub.resolveSitePage(t.owner, "/b")) as ResolvedSitePage | null;
    expect(redirB).toMatchObject({
      pageId: pageA.id,
      route: "/c",
      redirectTo: "/c",
      title: "Launch Alpha",
    });

    // /c serves directly with no redirectTo
    const directC = (await t.dbStub.resolveSitePage(t.owner, "/c")) as ResolvedSitePage | null;
    expect(directC?.pageId).toBe(pageA.id);
    expect(directC?.route).toBe("/c");
    expect(directC?.redirectTo).toBeUndefined();
    expect(directC?.body).toContain("Page Content");

    // Unrelated unknown path still hits SPA fallback
    const spaHit = (await t.dbStub.resolveSitePage(t.owner, "/totally-unknown")) as ResolvedSitePage | null;
    expect(spaHit?.route).toBe("/");
    expect(spaHit?.redirectTo).toBeUndefined();

    // 3. Updating ONLY title keeps slug & route completely stable (no URL churn)
    const renamedTitle = (await t.dbStub.updateRecord(t.owner, pageA.path, {
      title: "Launch Final Title",
    })) as unknown as RecordEnvelope;
    expect(renamedTitle.data.title).toBe("Launch Final Title");
    expect(renamedTitle.data.slug).toBe("c");
    expect(renamedTitle.data.route).toBe("/c");

    // 4. Another page CANNOT claim /a, /b, or /c (neither by slug nor by route)
    for (const taken of ["a", "b", "c"]) {
      const slugErr = await failure(
        t.dbStub.createRecord(t.owner, "flamingo:pages", {
          slug: taken,
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><h1>Hijack</h1>",
        }),
      );
      expect(slugErr.code).toBe("VERSION_CONFLICT");

      const routeErr = await failure(
        t.dbStub.createRecord(t.owner, "flamingo:pages", {
          route: `/${taken}`,
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><h1>Hijack</h1>",
        }),
      );
      expect(routeErr.code).toBe("VERSION_CONFLICT");
    }

    // Auto-slug generation skips other pages' aliases (/a -> a-2)
    const autoSkipped = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      title: "A",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>Other A</h1>",
    })) as unknown as RecordEnvelope;
    expect(autoSkipped.data.slug).toBe("a-2");
    expect(autoSkipped.data.route).toBe("/a-2");

    // 5. Reclaim own prior slug: C -> A
    const reclaimedA = (await t.dbStub.updateRecord(t.owner, pageA.path, { slug: "a" })) as unknown as RecordEnvelope;
    expect(reclaimedA.data.slug).toBe("a");
    expect(reclaimedA.data.route).toBe("/a");

    // /a now serves directly (no redirectTo), while /b and /c redirect to /a
    const directA = (await t.dbStub.resolveSitePage(t.owner, "/a")) as ResolvedSitePage | null;
    expect(directA?.pageId).toBe(pageA.id);
    expect(directA?.route).toBe("/a");
    expect(directA?.redirectTo).toBeUndefined();

    const redirBAfter = (await t.dbStub.resolveSitePage(t.owner, "/b")) as ResolvedSitePage | null;
    expect(redirBAfter?.redirectTo).toBe("/a");
    const redirCAfter = (await t.dbStub.resolveSitePage(t.owner, "/c")) as ResolvedSitePage | null;
    expect(redirCAfter?.redirectTo).toBe("/a");

    // Verify SQLite table has /b and /c for pageA, and NOT /a
    const aliasRowsBeforeDelete = await runInDurableObject(t.dbStub, (_instance, state) =>
      state.storage.sql
        .exec<{ route: string; page_id: string }>(
          "SELECT route, page_id FROM _page_slug_aliases WHERE page_id = ? ORDER BY route ASC",
          pageA.id,
        )
        .toArray(),
    );
    expect(aliasRowsBeforeDelete.map((r) => r.route)).toEqual(["/b", "/c"]);

    // 6. Deleting the page clears its aliases so new pages can cleanly reuse /a, /b, /c
    await t.dbStub.deleteRecord(t.owner, pageA.path);

    const aliasRowsAfterDelete = await runInDurableObject(t.dbStub, (_instance, state) =>
      state.storage.sql
        .exec<{ route: string }>("SELECT route FROM _page_slug_aliases WHERE page_id = ?", pageA.id)
        .toArray(),
    );
    expect(aliasRowsAfterDelete).toEqual([]);

    for (const reused of ["a", "b", "c"]) {
      const fresh = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
        slug: reused,
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><h1>Reused ${reused}</h1>`,
      })) as unknown as RecordEnvelope;
      expect(fresh.data.slug).toBe(reused);
      expect(fresh.data.route).toBe(`/${reused}`);
    }
  });

  it("enforces Security Rules allow get on alias targets so private page redirects are never leaked", async () => {
    const t = await setup("page-slug-rules-privacy");

    // Restrict flamingo:pages reads so non-owners cannot read pages (owners always retain access)
    await t.dbStub.rulesApply(t.owner, {
      rules: `
        match /flamingo:pages/{id} {
          allow get: if false;
        }
      `,
      indexes: [],
      indexedFields: [],
      fullTextFields: [],
      vectorFields: [],
    });

    const secretPage = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      title: "Secret M&A Plan",
      slug: "old-secret",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>Confidential</h1>",
    })) as unknown as RecordEnvelope;

    await t.dbStub.updateRecord(t.owner, secretPage.path, { slug: "project-titan-acquisition" });

    // Owner receives the redirect cleanly
    const ownerRes = (await t.dbStub.resolveSitePage(t.owner, "/old-secret")) as ResolvedSitePage | null;
    expect(ownerRes?.redirectTo).toBe("/project-titan-acquisition");

    // Non-owner member gets RULE_DENIED (never learns /project-titan-acquisition exists!)
    const memberErr = await failure(t.dbStub.resolveSitePage(t.member, "/old-secret"));
    expect(memberErr.code).toBe("RULE_DENIED");
    expect(memberErr.message).not.toContain("project-titan-acquisition");
  });

  it("preserves root pages with optional title and static asset routes unchanged, and syncs/clears slug on direct route updates", async () => {
    const t = await setup("page-slug-root-and-assets");

    const rootPage = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      route: "/",
      title: "Home",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>Home</h1>",
    })) as unknown as RecordEnvelope;
    expect(rootPage.data.route).toBe("/");
    expect(rootPage.data.title).toBe("Home");
    expect("slug" in rootPage.data).toBe(false);

    const resolvedRoot = (await t.dbStub.resolveSitePage(t.owner, "/")) as ResolvedSitePage | null;
    expect(resolvedRoot?.route).toBe("/");
    expect(resolvedRoot?.title).toBe("Home");
    expect(resolvedRoot?.redirectTo).toBeUndefined();

    const staticJs = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      route: "/app.js",
      contentType: "application/javascript; charset=utf-8",
      body: "console.log('ok');",
    })) as unknown as RecordEnvelope;
    expect(staticJs.data.route).toBe("/app.js");
    expect("slug" in staticJs.data).toBe(false);

    // Direct route update on a slugged page: syncs single-segment valid slug, removes stale slug for nested routes
    const docPage = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      title: "Guide",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>Guide</h1>",
    })) as unknown as RecordEnvelope;
    expect(docPage.data.slug).toBe("guide");
    expect(docPage.data.route).toBe("/guide");

    const synced = (await t.dbStub.updateRecord(t.owner, docPage.path, {
      route: "/handbook",
    })) as unknown as RecordEnvelope;
    expect(synced.data.route).toBe("/handbook");
    expect(synced.data.slug).toBe("handbook");

    const nested = (await t.dbStub.updateRecord(t.owner, docPage.path, {
      route: "/docs/handbook",
    })) as unknown as RecordEnvelope;
    expect(nested.data.route).toBe("/docs/handbook");
    expect("slug" in nested.data).toBe(false);

    // Both prior routes redirect to /docs/handbook
    expect(((await t.dbStub.resolveSitePage(t.owner, "/guide")) as ResolvedSitePage | null)?.redirectTo).toBe(
      "/docs/handbook",
    );
    expect(((await t.dbStub.resolveSitePage(t.owner, "/handbook")) as ResolvedSitePage | null)?.redirectTo).toBe(
      "/docs/handbook",
    );
  });

  it("snapshots and restores _page_slug_aliases across checkpoints", async () => {
    const t = await setup("page-slug-checkpoints");

    const page = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      title: "Release Notes",
      slug: "v1",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>v1</h1>",
    })) as unknown as RecordEnvelope;

    await t.dbStub.updateRecord(t.owner, page.path, { slug: "v2" });
    const cp = await t.dbStub.createCheckpoint(t.owner, "at-v2");

    // Mutate after checkpoint: rename to v3
    await t.dbStub.updateRecord(t.owner, page.path, { slug: "v3" });
    expect(((await t.dbStub.resolveSitePage(t.owner, "/v2")) as ResolvedSitePage | null)?.redirectTo).toBe("/v3");

    // Roll back to checkpoint at-v2
    const rb = await t.dbStub.rollbackToCheckpoint(t.owner, cp.checkpointId);
    expect(rb.restored).toBe(true);

    // /v1 redirects to /v2, /v2 serves directly, and /v3 no longer exists
    expect(((await t.dbStub.resolveSitePage(t.owner, "/v1")) as ResolvedSitePage | null)?.redirectTo).toBe("/v2");
    const v2 = (await t.dbStub.resolveSitePage(t.owner, "/v2")) as ResolvedSitePage | null;
    expect(v2?.route).toBe("/v2");
    expect(v2?.redirectTo).toBeUndefined();
    expect(await t.dbStub.resolveSitePage(t.owner, "/v3")).toBeNull();
  });

  it("exposes resolved slug/route to Security Rules on write and handles batch delete+reuse & create+update atomically", { timeout: 15_000 }, async () => {
    const t = await setup("page-slug-rules-and-batch");

    // Rule checks the auto-generated slug/route on create for non-owner members
    await t.dbStub.rulesApply(t.owner, {
      rules: `
        match /flamingo:pages/{id} {
          allow read: if request.auth != null;
          allow create: if request.auth != null && request.resource.data.slug != "forbidden-slug" && request.resource.data.route != "/forbidden-slug";
        }
      `,
      indexes: [],
      indexedFields: [],
      fullTextFields: [],
      vectorFields: [],
    });

    const denied = await failure(
      t.dbStub.createRecord(t.member, "flamingo:pages", {
        title: "Forbidden Slug",
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><h1>Nope</h1>",
      }),
    );
    expect(denied.code).toBe("RULE_DENIED");

    // Non-owner member CAN create a page whose auto-generated slug is allowed by the rule
    const allowedMemberPage = (await t.dbStub.createRecord(t.member, "flamingo:pages", {
      title: "Allowed Page",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>Allowed</h1>",
    })) as unknown as RecordEnvelope;
    expect(allowedMemberPage.data.slug).toBe("allowed-page");
    expect(allowedMemberPage.data.route).toBe("/allowed-page");

    // Same-batch create (auto-slug) + update (title only) preserves auto-generated slug/route
    const batchCreateUpdate = (await t.dbStub.batch(t.owner, [
      {
        op: "create",
        collection: "flamingo:pages",
        id: "pg_temp",
        data: {
          title: "Temp Page",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><h1>v1</h1>",
        },
      },
      {
        op: "update",
        path: "flamingo:pages/pg_temp",
        data: {
          title: "Temp Page Revised",
        },
      },
    ])) as unknown as { results: RecordEnvelope[] };
    expect(batchCreateUpdate.results[1]!.data.slug).toBe("temp-page");
    expect(batchCreateUpdate.results[1]!.data.route).toBe("/temp-page");
    expect(batchCreateUpdate.results[1]!.data.title).toBe("Temp Page Revised");

    // Move pg_temp so /temp-page becomes an alias, then atomically delete pg_temp + reuse /temp-page in one batch
    await t.dbStub.updateRecord(t.owner, "flamingo:pages/pg_temp", { slug: "temp-page-moved" });
    const batchDeleteReuse = (await t.dbStub.batch(t.owner, [
      { op: "delete", path: "flamingo:pages/pg_temp" },
      {
        op: "create",
        collection: "flamingo:pages",
        id: "pg_replacement",
        data: {
          slug: "temp-page",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><h1>Replacement</h1>",
        },
      },
    ])) as unknown as { results: [unknown, RecordEnvelope] };
    expect(batchDeleteReuse.results[1].data.slug).toBe("temp-page");
    expect(batchDeleteReuse.results[1].data.route).toBe("/temp-page");
  });

  it("serves shell <title>, returns HTTP 308 permanent redirects with query strings preserved, and returns 403 without leaking redirect targets", { timeout: 15_000 }, async () => {
    const t = await setup("page-slug-http-e2e");
    const orgId = t.owner.orgId;
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    const [{ apiKey: ownerKey }, { apiKey: memberKey }] = await Promise.all([
      orgStub.issueApiKey({
        principalId: t.owner.uid!,
        principalType: "user",
        scopes: ["data:read", "data:write"],
      }),
      orgStub.issueApiKey({
        principalId: t.member.uid!,
        principalType: "user",
        scopes: ["data:read", "data:write"],
      }),
    ]);

    const page = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      title: "Q4 Roadmap",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>Q4 Roadmap</h1>",
    })) as unknown as RecordEnvelope;
    expect(page.data.slug).toBe("q4-roadmap");
    expect(page.data.route).toBe("/q4-roadmap");

    const siteBase = `/sites/${orgId}/${t.databaseId}`;
    const shellRes = await handleWorkerApiRequest(
      new Request(`${ORIGIN}${siteBase}/q4-roadmap`, {
        headers: { Authorization: `Bearer ${ownerKey}` },
        redirect: "manual",
      }),
      env,
      TEST_EXECUTION_CONTEXT,
    );
    expect(shellRes?.status).toBe(200);
    const shellHtml = await shellRes!.text();
    expect(shellHtml).toContain(`<title>Q4 Roadmap · code-page-slug-http-e2e</title>`);

    // Change slug and confirm the prior link returns a 308 preserving the query string
    await t.dbStub.updateRecord(t.owner, page.path, { slug: "2026-plan" });

    const redirectRes = await handleWorkerApiRequest(
      new Request(`${ORIGIN}${siteBase}/q4-roadmap?view=compact`, {
        headers: { Authorization: `Bearer ${ownerKey}` },
        redirect: "manual",
      }),
      env,
      TEST_EXECUTION_CONTEXT,
    );
    expect(redirectRes?.status).toBe(308);
    expect(redirectRes?.headers.get("Location")).toBe(`${siteBase}/2026-plan?view=compact`);
    expect(redirectRes?.headers.get("Cache-Control")).toBe("no-store");

    // Deny non-owner reads via Security Rules: member must get 403, never 308 or the target slug
    await t.dbStub.rulesApply(t.owner, {
      rules: `
        match /flamingo:pages/{id} {
          allow get: if false;
        }
      `,
      indexes: [],
      indexedFields: [],
      fullTextFields: [],
      vectorFields: [],
    });

    const memberRes = await handleWorkerApiRequest(
      new Request(`${ORIGIN}${siteBase}/q4-roadmap`, {
        headers: { Authorization: `Bearer ${memberKey}` },
        redirect: "manual",
      }),
      env,
      TEST_EXECUTION_CONTEXT,
    );
    expect(memberRes?.status).toBe(403);
    expect(memberRes?.headers.get("Location")).toBeNull();
    expect(await memberRes!.text()).not.toContain("2026-plan");
  });

  it("supports create, slug update, list/get with aliases & live url, and delete via pagesManage backend", { timeout: 15_000 }, async () => {
    const t = await setup("page-slug-pages-manage");
    const backend = buildFlamingoBackend(env, ORIGIN);
    const siteBase = `${ORIGIN}/sites/${t.owner.orgId}/${t.databaseId}`;

    const created = await backend.pagesManage(t.owner, {
      databaseId: t.databaseId,
      action: "create",
      title: "Release Notes",
      body: "<h1>Hi</h1>",
    });
    expect(created.action).toBe("create");
    if (created.action !== "create") throw new Error("expected create result");
    expect(created.page.title).toBe("Release Notes");
    expect(created.page.slug).toBe("release-notes");
    expect(created.page.route).toBe("/release-notes");
    expect(created.url).toBe(`${siteBase}/release-notes`);
    expect(created.page.url).toBe(`${siteBase}/release-notes`);

    const updated = await backend.pagesManage(t.owner, {
      databaseId: t.databaseId,
      action: "update",
      id: created.page.id,
      slug: "changelog",
    });
    expect(updated.action).toBe("update");
    if (updated.action !== "update") throw new Error("expected update result");
    expect(updated.page.slug).toBe("changelog");
    expect(updated.page.route).toBe("/changelog");
    expect(updated.page.aliases).toEqual(["/release-notes"]);
    expect(updated.url).toBe(`${siteBase}/changelog`);
    expect(updated.page.url).toBe(`${siteBase}/changelog`);

    const listed = await backend.pagesManage(t.owner, {
      databaseId: t.databaseId,
      action: "list",
    });
    expect(listed.action).toBe("list");
    if (listed.action !== "list") throw new Error("expected list result");
    const listedPage = listed.pages.find((p) => p.id === created.page.id);
    expect(listedPage).toMatchObject({
      title: "Release Notes",
      slug: "changelog",
      route: "/changelog",
      aliases: ["/release-notes"],
      url: `${siteBase}/changelog`,
    });

    const fetched = await backend.pagesManage(t.owner, {
      databaseId: t.databaseId,
      action: "get",
      id: created.page.id,
    });
    expect(fetched.action).toBe("get");
    if (fetched.action !== "get") throw new Error("expected get result");
    expect(fetched.page).toMatchObject({
      title: "Release Notes",
      slug: "changelog",
      route: "/changelog",
      aliases: ["/release-notes"],
      url: `${siteBase}/changelog`,
      body: "<h1>Hi</h1>",
    });
    expect(fetched.url).toBe(`${siteBase}/changelog`);

    const deleted = await backend.pagesManage(t.owner, {
      databaseId: t.databaseId,
      action: "delete",
      id: created.page.id,
    });
    expect(deleted).toEqual({
      action: "delete",
      databaseId: t.databaseId,
      deleted: true,
      id: created.page.id,
      route: "/changelog",
    });

    const afterDelete = await backend.pagesManage(t.owner, {
      databaseId: t.databaseId,
      action: "list",
    });
    expect(afterDelete.action).toBe("list");
    if (afterDelete.action !== "list") throw new Error("expected list result");
    expect(afterDelete.pages).toEqual([]);
  });

  it("rejects unsafe routes, route unset, root-page slug updates & duplicate roots, resolves /dir/index.html aliases via /dir, and ignores spoofed data.aliases", { timeout: 30_000 }, async () => {
    const t = await setup("page-slug-review-invariants");
    const backend = buildFlamingoBackend(env, ORIGIN);

    // 1. Unsafe routes rejected on create (M4)
    for (const unsafeRoute of [
      "/__flamingo/ui.js",
      "/../etc/passwd",
      "/.git/config",
      "/.envrc",
      "/.vscode/tasks.json",
      "/sub/.npmrc",
      "/sandbox/foo",
      "/%2e%2e/etc/passwd",
      "/docs\\secret",
      "/about?foo=1",
      "/about#top",
    ]) {
      const err = await failure(
        t.dbStub.createRecord(t.owner, "flamingo:pages", {
          route: unsafeRoute,
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><h1>Unsafe</h1>",
        }),
      );
      expect(err.code).toBe("INVALID_QUERY");
    }

    // 2. Root-page invariants (L1): duplicate root create fails with VERSION_CONFLICT; setting slug on root update fails with INVALID_QUERY
    const rootPage = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      route: "/",
      title: "Home",
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>Home</h1>",
    })) as unknown as RecordEnvelope;

    const dupRootErr = await failure(
      t.dbStub.createRecord(t.owner, "flamingo:pages", {
        route: "/index.html",
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><h1>Dup Home</h1>",
      }),
    );
    expect(dupRootErr.code).toBe("VERSION_CONFLICT");

    const rootSlugErr = await failure(
      t.dbStub.updateRecord(t.owner, rootPage.path, { slug: "home" }),
    );
    expect(rootSlugErr.code).toBe("INVALID_QUERY");

    // 3. Unsetting route on update is rejected with INVALID_QUERY and preserves existing route (M5)
    const docsIndex = (await t.dbStub.createRecord(t.owner, "flamingo:pages", {
      route: "/docs/index.html",
      title: "Docs Home",
      aliases: ["/fake-spoofed"],
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><h1>Docs</h1>",
    })) as unknown as RecordEnvelope;

    const unsetRouteErr = await failure(
      t.dbStub.updateRecord(t.owner, docsIndex.path, { route: { $unset: true } }),
    );
    expect(unsetRouteErr.code).toBe("INVALID_QUERY");

    const unsafeUpdateErr = await failure(
      t.dbStub.updateRecord(t.owner, docsIndex.path, { route: "/__flamingo/ui.js" }),
    );
    expect(unsafeUpdateErr.code).toBe("INVALID_QUERY");

    for (const dotRoute of ["/.git/config", "/.envrc"]) {
      const dotUpdateErr = await failure(
        t.dbStub.updateRecord(t.owner, docsIndex.path, { route: dotRoute }),
      );
      expect(dotUpdateErr.code).toBe("INVALID_QUERY");
    }

    // Route is still intact after rejected updates
    const stillAtDocs = (await t.dbStub.resolveSitePage(t.owner, "/docs")) as ResolvedSitePage | null;
    expect(stillAtDocs?.pageId).toBe(docsIndex.id);
    expect(stillAtDocs?.redirectTo).toBeUndefined();

    // 4. Spoofed `data.aliases` is ignored by pagesManage list and get (L5), and get by route/slug fetches real aliases (L4)
    const listedBefore = await backend.pagesManage(t.owner, {
      databaseId: t.databaseId,
      action: "list",
    });
    if (listedBefore.action !== "list") throw new Error("expected list result");
    const docsListed = listedBefore.pages.find((p) => p.id === docsIndex.id);
    expect(docsListed?.aliases).toBeUndefined();

    const gotByRouteBefore = await backend.pagesManage(t.owner, {
      databaseId: t.databaseId,
      action: "get",
      route: "/docs/index.html",
    });
    if (gotByRouteBefore.action !== "get") throw new Error("expected get result");
    expect(gotByRouteBefore.page.aliases).toBeUndefined();

    // 5. Rename /docs/index.html -> /guides, then requesting /docs hits the /docs/index.html alias redirect (L3)
    await t.dbStub.updateRecord(t.owner, docsIndex.path, { slug: "guides" });
    const docsRedirect = (await t.dbStub.resolveSitePage(t.owner, "/docs")) as ResolvedSitePage | null;
    expect(docsRedirect).toMatchObject({
      pageId: docsIndex.id,
      route: "/guides",
      redirectTo: "/guides",
    });

    // pagesManage get by slug (without id) returns the real alias and never the spoofed alias
    const gotBySlug = await backend.pagesManage(t.owner, {
      databaseId: t.databaseId,
      action: "get",
      slug: "guides",
    });
    if (gotBySlug.action !== "get") throw new Error("expected get result");
    expect(gotBySlug.page.aliases).toEqual(["/docs/index.html"]);
  });
});
