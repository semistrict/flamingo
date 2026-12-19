import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { doNames, type AuthContext } from "@flamingo/protocol";
import type {
  ConsoleCodeExecuteResponse,
  ConsoleDatabasePagesResponse,
  ConsolePageSummary,
} from "../src/api/console-databases-api.ts";
import { deriveUserId } from "../src/bouncer.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";

function sameOriginHeaders(cookie: string, withJson = false): Record<string, string> {
  return {
    Cookie: cookie,
    Origin: APP_ORIGIN,
    ...(withJson ? { "Content-Type": "application/json" } : {}),
  };
}

const MATH_BINDING_SOURCE = `export default class MathHelper {
  async add(a: number, b: number): Promise<number> {
    return a + b;
  }
}`;

async function setupConsoleUsers(bouncerOrgId: string, prefix: string) {
  const adminSub = `${prefix}_admin`;
  const ownerSub = `${prefix}_owner`;
  const memberSub = `${prefix}_member`;
  const guestSub = `${prefix}_guest`;

  const adminCookie = await fakeBouncer.signIn({
    id_token: fakeBouncer.signIdToken({
      sub: adminSub,
      name: "Ada Admin",
      org_id: bouncerOrgId,
      org_name: `${prefix} Org`,
      role: "admin",
      roles: ["admin"],
      permissions: ["db:manage"],
    }),
  });
  const ownerCookie = await fakeBouncer.signIn({
    id_token: fakeBouncer.signIdToken({
      sub: ownerSub,
      name: "Owen Owner",
      org_id: bouncerOrgId,
      org_name: `${prefix} Org`,
      role: "member",
      roles: ["member"],
      permissions: ["db:manage"],
    }),
  });
  const memberCookie = await fakeBouncer.signIn({
    id_token: fakeBouncer.signIdToken({
      sub: memberSub,
      name: "Maya Member",
      org_id: bouncerOrgId,
      org_name: `${prefix} Org`,
      role: "member",
      roles: ["member"],
      permissions: ["db:manage"],
    }),
  });
  const guestCookie = await fakeBouncer.signIn({
    id_token: fakeBouncer.signIdToken({
      sub: guestSub,
      name: "Gary Guest",
      org_id: bouncerOrgId,
      org_name: `${prefix} Org`,
      role: "guest",
      roles: ["guest"],
      permissions: [],
    }),
  });

  const ownerUid = await deriveUserId(BOUNCER_ISSUER, ownerSub);

  const createDbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
    method: "POST",
    headers: sameOriginHeaders(ownerCookie, true),
    body: JSON.stringify({ name: "Pages & Code DB" }),
  });
  expect(createDbRes.status).toBe(201);
  const dbMeta = (await createDbRes.json()) as {
    id: string;
    orgId: string;
    name: string;
    slug: string | null;
  };

  return {
    adminCookie,
    ownerCookie,
    memberCookie,
    guestCookie,
    ownerUid,
    dbMeta,
  };
}

describe("Console Pages API", () => {
  it("enforces authz, supports full CRUD, and surfaces page and database slug redirect aliases", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { ownerCookie, memberCookie, guestCookie, dbMeta } = await setupConsoleUsers(
        "org_console_pages_api",
        "sub_cpages",
      );
      const dbUrl = `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}`;
      const pagesUrl = `${dbUrl}/pages`;

      // 1. Unauthenticated GET returns 401 UNAUTHENTICATED
      const unauthGetRes = await SELF.fetch(pagesUrl, {
        headers: { Origin: APP_ORIGIN },
      });
      expect(unauthGetRes.status).toBe(401);
      expect(await unauthGetRes.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });

      // 2. Non-owner member and guest receive 403 FORBIDDEN_SCOPE for GET and POST
      for (const cookie of [memberCookie, guestCookie]) {
        const forbiddenGet = await SELF.fetch(pagesUrl, {
          headers: sameOriginHeaders(cookie),
        });
        expect(forbiddenGet.status).toBe(403);
        expect(await forbiddenGet.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

        const forbiddenPost = await SELF.fetch(pagesUrl, {
          method: "POST",
          headers: sameOriginHeaders(cookie, true),
          body: JSON.stringify({ title: "Blocked Page", body: "<h1>No</h1>" }),
        });
        expect(forbiddenPost.status).toBe(403);
        expect(await forbiddenPost.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      }

      // 3. Owner creates a page; slug and route are auto-generated from title
      const createPageRes = await SELF.fetch(pagesUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ title: "Launch Plan", body: "<h1>Launch</h1>" }),
      });
      expect(createPageRes.status).toBe(201);
      expect(createPageRes.headers.get("Cache-Control")).toBe("no-store");
      const created = (await createPageRes.json()) as ConsolePageSummary;
      expect(created).toMatchObject({
        title: "Launch Plan",
        slug: "launch-plan",
        route: "/launch-plan",
        aliases: [],
        version: 1,
      });
      expect(created.id).toBeTruthy();
      expect(created.url).toBeTruthy();
      expect(created.url).toContain("/launch-plan");

      const pageUrl = `${pagesUrl}/${encodeURIComponent(created.id)}`;

      // 4. Owner GET /:pageId returns full page summary including body and version 1
      const getPageRes = await SELF.fetch(pageUrl, {
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(getPageRes.status).toBe(200);
      expect(getPageRes.headers.get("Cache-Control")).toBe("no-store");
      const getPagePayload = (await getPageRes.json()) as { page: ConsolePageSummary };
      expect(getPagePayload.page).toMatchObject({
        id: created.id,
        title: "Launch Plan",
        slug: "launch-plan",
        route: "/launch-plan",
        body: "<h1>Launch</h1>",
        version: 1,
      });

      // 5. Owner PATCH /:pageId updates slug and body with optimistic concurrency check
      const patchPageRes = await SELF.fetch(pageUrl, {
        method: "PATCH",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          slug: "q4-launch",
          body: "<h1>Q4 Launch</h1>",
          ifVersion: 1,
        }),
      });
      expect(patchPageRes.status).toBe(200);
      expect(patchPageRes.headers.get("Cache-Control")).toBe("no-store");
      const updated = (await patchPageRes.json()) as ConsolePageSummary;
      expect(updated).toMatchObject({
        id: created.id,
        slug: "q4-launch",
        route: "/q4-launch",
        version: 2,
      });

      // Change database slug so the old slug becomes a redirect alias
      const oldDbSlug = dbMeta.slug ?? "pages-code-db";
      if (!dbMeta.slug) {
        const setInitialSlugRes = await SELF.fetch(dbUrl, {
          method: "PATCH",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ slug: oldDbSlug }),
        });
        expect(setInitialSlugRes.status).toBe(200);
      }
      const renameDbSlugRes = await SELF.fetch(dbUrl, {
        method: "PATCH",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ slug: "renamed-launch-db" }),
      });
      expect(renameDbSlugRes.status).toBe(200);

      // 6. Owner GET /pages returns page aliases and databaseSlugAliases
      const listRes = await SELF.fetch(pagesUrl, {
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(listRes.status).toBe(200);
      expect(listRes.headers.get("Cache-Control")).toBe("no-store");
      const listPayload = (await listRes.json()) as ConsoleDatabasePagesResponse;
      expect(listPayload.databaseId).toBe(dbMeta.id);
      expect(listPayload.databaseSlug).toBe("renamed-launch-db");
      expect(listPayload.databaseSlugAliases).toContain(oldDbSlug);
      expect(listPayload.pages).toHaveLength(1);
      expect(listPayload.pages[0]).toMatchObject({
        id: created.id,
        slug: "q4-launch",
        route: "/q4-launch",
        aliases: ["/launch-plan"],
        version: 2,
      });

      // 7. Owner DELETE /:pageId deletes the page and subsequent GET returns 404
      const deleteRes = await SELF.fetch(pageUrl, {
        method: "DELETE",
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(deleteRes.status).toBe(200);
      expect(deleteRes.headers.get("Cache-Control")).toBe("no-store");
      expect(await deleteRes.json()).toMatchObject({ deleted: true, id: created.id });

      const afterDeleteRes = await SELF.fetch(pageUrl, {
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(afterDeleteRes.status).toBe(404);
      expect(await afterDeleteRes.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    } finally {
      restore();
    }
  });

  it("auto-disambiguates duplicate titles, rejects unsafe routes, ignores spoofed aliases, and forwards ignoreHtmlErrors on PATCH", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { ownerCookie, ownerUid, dbMeta } = await setupConsoleUsers(
        "org_console_pages_review",
        "sub_cpages_rev",
      );
      const pagesUrl = `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/pages`;

      // 1. Creating TWO pages titled "Launch Plan" auto-disambiguates the second to /launch-plan-2 (M2)
      const firstRes = await SELF.fetch(pagesUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ title: "Launch Plan", body: "<h1>First</h1>" }),
      });
      expect(firstRes.status).toBe(201);
      const first = (await firstRes.json()) as ConsolePageSummary;
      expect(first).toMatchObject({ slug: "launch-plan", route: "/launch-plan" });

      const secondRes = await SELF.fetch(pagesUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ title: "Launch Plan", body: "<h1>Second</h1>" }),
      });
      expect(secondRes.status).toBe(201);
      const second = (await secondRes.json()) as ConsolePageSummary;
      expect(second).toMatchObject({ slug: "launch-plan-2", route: "/launch-plan-2" });

      // 2. Unsafe routes rejected via Console API (M4)
      for (const route of ["/__flamingo/ui.js", "/../etc/passwd", "/sandbox/foo"]) {
        const badRes = await SELF.fetch(pagesUrl, {
          method: "POST",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ route, body: "<h1>Bad</h1>" }),
        });
        expect(badRes.status).toBe(400);
        expect(await badRes.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });
      }

      // 3. Spoofed `aliases: ["/fake"]` in page document data is ignored by Console GET /pages and GET /:pageId (L5)
      const ownerAuth: AuthContext = {
        uid: ownerUid,
        orgId: dbMeta.orgId,
        member: { id: `mem_${dbMeta.orgId}:${ownerUid}`, roles: ["member"], dbGrants: ["*"] },
        dbRoles: ["owner"],
        principalType: "user",
        claims: { name: "Owen Owner" },
        session: null,
        agent: null,
        scopes: ["*"],
        issuer: BOUNCER_ISSUER,
        personalSession: true,
      };
      const db = env.DATABASE_DO.getByName(doNames.database(dbMeta.orgId, dbMeta.id));
      await db.updateRecord(ownerAuth, `flamingo:pages/${first.id}`, { aliases: ["/fake"] });

      const listRes = await SELF.fetch(pagesUrl, { headers: sameOriginHeaders(ownerCookie) });
      expect(listRes.status).toBe(200);
      const listPayload = (await listRes.json()) as ConsoleDatabasePagesResponse;
      const listedFirst = listPayload.pages.find((p) => p.id === first.id);
      expect(listedFirst?.aliases).toEqual([]);

      const getRes = await SELF.fetch(`${pagesUrl}/${encodeURIComponent(first.id)}`, {
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(getRes.status).toBe(200);
      const getPayload = (await getRes.json()) as { page: ConsolePageSummary };
      expect(getPayload.page.aliases).toEqual([]);

      // 4. PATCH with invalid HTML is rejected by default, and succeeds with ignoreHtmlErrors: true (L8)
      const pageUrl = `${pagesUrl}/${encodeURIComponent(first.id)}`;
      const brokenHtml = "<!doctype html><div><span></div>";
      const rejectedPatch = await SELF.fetch(pageUrl, {
        method: "PATCH",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ body: brokenHtml }),
      });
      expect(rejectedPatch.status).toBe(400);

      const forcedPatch = await SELF.fetch(pageUrl, {
        method: "PATCH",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ body: brokenHtml, ignoreHtmlErrors: true }),
      });
      expect(forcedPatch.status).toBe(200);
    } finally {
      restore();
    }
  });
});

describe("Console Code Execute API", () => {
  it("enforces authz, validates code input, and executes code and stored bindings in Worker Loader isolates", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { ownerCookie, memberCookie, guestCookie, ownerUid, dbMeta } = await setupConsoleUsers(
        "org_console_code_exec",
        "sub_ccode",
      );
      const executeUrl = `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/code/execute`;

      // 1. Unauthenticated caller receives 401 UNAUTHENTICATED
      const unauthRes = await SELF.fetch(executeUrl, {
        method: "POST",
        headers: { Origin: APP_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ code: "export default async function () { return 1; }" }),
      });
      expect(unauthRes.status).toBe(401);
      expect(await unauthRes.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });

      // 2. Non-owner member and guest receive 403 FORBIDDEN_SCOPE
      for (const cookie of [memberCookie, guestCookie]) {
        const forbiddenRes = await SELF.fetch(executeUrl, {
          method: "POST",
          headers: sameOriginHeaders(cookie, true),
          body: JSON.stringify({ code: "export default async function () { return 1; }" }),
        });
        expect(forbiddenRes.status).toBe(403);
        expect(await forbiddenRes.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      }

      // 3. Empty, non-string, or oversized (> 128 KiB body) code requests return 400 INVALID_QUERY
      for (const invalidBody of [{ code: "" }, { code: "   \n  " }, { code: 123 }, {}]) {
        const invalidRes = await SELF.fetch(executeUrl, {
          method: "POST",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify(invalidBody),
        });
        expect(invalidRes.status).toBe(400);
        expect(await invalidRes.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });
      }

      const oversizedBodyRes = await SELF.fetch(executeUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ code: "export default async function () { return 1; }", padding: "x".repeat(130 * 1024) }),
      });
      expect(oversizedBodyRes.status).toBe(400);
      expect(await oversizedBodyRes.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });

      // 4. Owner executes plain code returning caller UID, arithmetic result, and console logs
      const runPlainRes = await SELF.fetch(executeUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          code: `export default async function (env) {
            console.log("hi");
            return { caller: env.CALLER.uid, sum: 2 + 2 };
          }`,
        }),
      });
      expect(runPlainRes.status).toBe(200);
      expect(runPlainRes.headers.get("Cache-Control")).toBe("no-store");
      const plainPayload = (await runPlainRes.json()) as ConsoleCodeExecuteResponse;
      expect(plainPayload.result).toEqual({
        result: { caller: ownerUid, sum: 4 },
        logs: [{ level: "info", message: "hi" }],
      });
      expect(typeof plainPayload.durationMs).toBe("number");
      expect(plainPayload.durationMs).toBeGreaterThanOrEqual(0);

      // 5. Seed a stored binding (MATH) and invoke it via env.MATH.add(2, 3)
      const ownerAuth: AuthContext = {
        uid: ownerUid,
        orgId: dbMeta.orgId,
        member: { id: `mem_${dbMeta.orgId}:${ownerUid}`, roles: ["member"], dbGrants: ["*"] },
        dbRoles: ["owner"],
        principalType: "user",
        claims: { name: "Owen Owner" },
        session: null,
        agent: null,
        scopes: ["*"],
        issuer: BOUNCER_ISSUER,
        personalSession: true,
      };
      const db = env.DATABASE_DO.getByName(doNames.database(dbMeta.orgId, dbMeta.id));
      await db.createRecord(
        ownerAuth,
        "flamingo:bindings",
        {
          description: "Arithmetic helper binding.",
          source: MATH_BINDING_SOURCE,
        },
        { id: "MATH" },
      );

      const runBindingRes = await SELF.fetch(executeUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          code: `export default async function (env) {
            console.log("calling MATH");
            return { caller: env.CALLER.uid, sum: await env.MATH.add(2, 3) };
          }`,
        }),
      });
      expect(runBindingRes.status).toBe(200);
      expect(runBindingRes.headers.get("Cache-Control")).toBe("no-store");
      const bindingPayload = (await runBindingRes.json()) as ConsoleCodeExecuteResponse;
      expect(bindingPayload.result).toEqual({
        result: { caller: ownerUid, sum: 5 },
        logs: [{ level: "info", message: "calling MATH" }],
      });
      expect(typeof bindingPayload.durationMs).toBe("number");
      expect(bindingPayload.durationMs).toBeGreaterThanOrEqual(0);
    } finally {
      restore();
    }
  });
});
