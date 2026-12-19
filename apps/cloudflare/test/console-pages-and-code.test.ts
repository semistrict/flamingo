import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { doNames, type AuthContext } from "@flamingo/protocol";
import type {
  ConsoleCodeExecuteResponse,
  ConsoleDatabaseBindingsResponse,
  ConsoleDatabasePagesResponse,
  ConsolePageSummary,
} from "../src/api/console-databases-api.ts";
import type {
  ConsoleBindingDeleteResponse,
  ConsoleBindingMutationResponse,
} from "../src/api/console-databases/bindings-code.ts";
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

describe("Console Bindings Studio CRUD API", () => {
  it("enforces authz, method checks, validation/compile errors, and full PUT/GET/DELETE lifecycle", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { ownerCookie, memberCookie, guestCookie, dbMeta } = await setupConsoleUsers(
        "org_console_bindings_studio",
        "sub_cbindings",
      );
      const dbBase = `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}`;
      const bindingsUrl = `${dbBase}/bindings`;
      const greeterUrl = `${bindingsUrl}/GREETER`;
      const executeUrl = `${dbBase}/code/execute`;

      const greeterV1 = `export default class Greeter {
  async hello(name: string): Promise<string> {
    return \`Hello, \${name}!\`;
  }
}`;

      const greeterV2 = `export default class Greeter {
  async hello(name: string): Promise<string> {
    return \`Hi, \${name}!\`;
  }
  async farewell(name: string): Promise<{ message: string }> {
    return { message: \`Goodbye, \${name}\` };
  }
}`;

      // 1. 401 unauthenticated rejections on PUT and DELETE
      const unauthPut = await SELF.fetch(greeterUrl, {
        method: "PUT",
        headers: { Origin: APP_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ description: "Greeter", source: greeterV1 }),
      });
      expect(unauthPut.status).toBe(401);
      expect(unauthPut.headers.get("Cache-Control")).toBe("no-store");
      expect(await unauthPut.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });

      const unauthDelete = await SELF.fetch(greeterUrl, {
        method: "DELETE",
        headers: { Origin: APP_ORIGIN },
      });
      expect(unauthDelete.status).toBe(401);
      expect(unauthDelete.headers.get("Cache-Control")).toBe("no-store");
      expect(await unauthDelete.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });

      // 2. 403 non-owner rejections (member and guest) on PUT and DELETE
      for (const cookie of [memberCookie, guestCookie]) {
        const forbiddenPut = await SELF.fetch(greeterUrl, {
          method: "PUT",
          headers: sameOriginHeaders(cookie, true),
          body: JSON.stringify({ description: "Greeter", source: greeterV1 }),
        });
        expect(forbiddenPut.status).toBe(403);
        expect(forbiddenPut.headers.get("Cache-Control")).toBe("no-store");
        expect(await forbiddenPut.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

        const forbiddenDelete = await SELF.fetch(greeterUrl, {
          method: "DELETE",
          headers: sameOriginHeaders(cookie),
        });
        expect(forbiddenDelete.status).toBe(403);
        expect(forbiddenDelete.headers.get("Cache-Control")).toBe("no-store");
        expect(await forbiddenDelete.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      }

      // 3. 405 METHOD_NOT_ALLOWED on unsupported methods with Allow header
      const postBindings = await SELF.fetch(bindingsUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({}),
      });
      expect(postBindings.status).toBe(405);
      expect(postBindings.headers.get("Allow")).toBe("GET");
      expect(postBindings.headers.get("Cache-Control")).toBe("no-store");
      expect(await postBindings.json()).toMatchObject({ error: { code: "METHOD_NOT_ALLOWED" } });

      const getBindingItem = await SELF.fetch(`${bindingsUrl}/FOO`, {
        method: "GET",
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(getBindingItem.status).toBe(405);
      expect(getBindingItem.headers.get("Allow")).toBe("PUT, DELETE");
      expect(getBindingItem.headers.get("Cache-Control")).toBe("no-store");
      expect(await getBindingItem.json()).toMatchObject({ error: { code: "METHOD_NOT_ALLOWED" } });

      const getCodeExecute = await SELF.fetch(executeUrl, {
        method: "GET",
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(getCodeExecute.status).toBe(405);
      expect(getCodeExecute.headers.get("Allow")).toBe("POST");
      expect(getCodeExecute.headers.get("Cache-Control")).toBe("no-store");
      expect(await getCodeExecute.json()).toMatchObject({ error: { code: "METHOD_NOT_ALLOWED" } });

      // 4. 400 INVALID_QUERY on invalid binding names (lowercase, DB, CALLER)
      for (const badName of ["lowercase", "DB", "CALLER"]) {
        const badNamePut = await SELF.fetch(`${bindingsUrl}/${badName}`, {
          method: "PUT",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ description: "Invalid", source: greeterV1 }),
        });
        expect(badNamePut.status).toBe(400);
        expect(badNamePut.headers.get("Cache-Control")).toBe("no-store");
        expect(await badNamePut.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });

        const badNameDelete = await SELF.fetch(`${bindingsUrl}/${badName}`, {
          method: "DELETE",
          headers: sameOriginHeaders(ownerCookie),
        });
        expect(badNameDelete.status).toBe(400);
        expect(badNameDelete.headers.get("Cache-Control")).toBe("no-store");
        expect(await badNameDelete.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });
      }

      // 5. 400 INVALID_QUERY on malformed JSON, non-object JSON, and empty description/source
      for (const rawBody of ["{not-json", "null", "[]"]) {
        const badJsonRes = await SELF.fetch(greeterUrl, {
          method: "PUT",
          headers: sameOriginHeaders(ownerCookie, true),
          body: rawBody,
        });
        expect(badJsonRes.status).toBe(400);
        expect(badJsonRes.headers.get("Cache-Control")).toBe("no-store");
        expect(await badJsonRes.json()).toMatchObject({
          error: {
            code: "INVALID_QUERY",
            message: "Request body must be a JSON object.",
          },
        });
      }

      for (const badPayload of [
        { description: "", source: greeterV1 },
        { description: "   ", source: greeterV1 },
        { description: "Valid desc", source: "" },
        { description: "Valid desc", source: "   \n  " },
      ]) {
        const emptyFieldRes = await SELF.fetch(greeterUrl, {
          method: "PUT",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify(badPayload),
        });
        expect(emptyFieldRes.status).toBe(400);
        expect(emptyFieldRes.headers.get("Cache-Control")).toBe("no-store");
        expect(await emptyFieldRes.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });
      }

      // 6. 400 INVALID_QUERY on invalid TypeScript syntax (self-healing compile diagnostic)
      const syntaxErrorRes = await SELF.fetch(greeterUrl, {
        method: "PUT",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          description: "Broken syntax binding.",
          source: "export default class Broken { async bad( {",
        }),
      });
      expect(syntaxErrorRes.status).toBe(400);
      expect(syntaxErrorRes.headers.get("Cache-Control")).toBe("no-store");
      const syntaxErrorPayload = (await syntaxErrorRes.json()) as {
        error: { code: string; message: string; hint: string };
      };
      expect(syntaxErrorPayload.error.code).toBe("INVALID_QUERY");
      expect(syntaxErrorPayload.error.message).toContain("GREETER");
      expect(syntaxErrorPayload.error.hint.length).toBeGreaterThan(0);

      // 7. 201 Created on PUT /bindings/GREETER returning compiled methods & types
      const createRes = await SELF.fetch(greeterUrl, {
        method: "PUT",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({
          description: "Greets users by name.",
          source: greeterV1,
        }),
      });
      expect(createRes.status).toBe(201);
      expect(createRes.headers.get("Cache-Control")).toBe("no-store");
      const createdPayload = (await createRes.json()) as ConsoleBindingMutationResponse;
      expect(createdPayload.created).toBe(true);
      expect(createdPayload.binding).toMatchObject({
        name: "GREETER",
        description: "Greets users by name.",
        methods: ["hello"],
        typeWarnings: [],
        source: greeterV1,
      });
      expect(createdPayload.binding.types).toContain("hello(name: string)");
      expect(createdPayload.binding.version).toBe(1);

      // Verify GET /bindings lists GREETER with its version
      const listAfterCreateRes = await SELF.fetch(bindingsUrl, {
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(listAfterCreateRes.status).toBe(200);
      const listAfterCreate = (await listAfterCreateRes.json()) as ConsoleDatabaseBindingsResponse;
      expect(listAfterCreate.bindings.map((b) => b.name)).toEqual(["GREETER"]);
      expect(listAfterCreate.bindings[0]!.methods).toEqual(["hello"]);
      expect(listAfterCreate.bindings[0]!.version).toBe(1);

      // 7b. 409 VERSION_CONFLICT when creating with If-None-Match: * and GREETER already exists
      const duplicateCreateRes = await SELF.fetch(greeterUrl, {
        method: "PUT",
        headers: {
          ...sameOriginHeaders(ownerCookie, true),
          "If-None-Match": "*",
        },
        body: JSON.stringify({
          description: "Should not overwrite.",
          source: greeterV2,
        }),
      });
      expect(duplicateCreateRes.status).toBe(409);
      expect(duplicateCreateRes.headers.get("Cache-Control")).toBe("no-store");
      expect(await duplicateCreateRes.json()).toMatchObject({
        error: { code: "VERSION_CONFLICT" },
      });

      // 8. 200 OK on PUT /bindings/GREETER updating source, description, methods, and types with matching If-Match
      const updateRes = await SELF.fetch(greeterUrl, {
        method: "PUT",
        headers: {
          ...sameOriginHeaders(ownerCookie, true),
          "If-Match": String(createdPayload.binding.version),
        },
        body: JSON.stringify({
          description: "Greets and bids farewell.",
          source: greeterV2,
        }),
      });
      expect(updateRes.status).toBe(200);
      expect(updateRes.headers.get("Cache-Control")).toBe("no-store");
      const updatedPayload = (await updateRes.json()) as ConsoleBindingMutationResponse;
      expect(updatedPayload.created).toBe(false);
      expect(updatedPayload.binding).toMatchObject({
        name: "GREETER",
        description: "Greets and bids farewell.",
        typeWarnings: [],
        source: greeterV2,
        version: 2,
      });
      expect(updatedPayload.binding.methods).toEqual(expect.arrayContaining(["hello", "farewell"]));
      expect(updatedPayload.binding.types).toContain("farewell(name: string)");

      // 8b. 409 VERSION_CONFLICT on stale If-Match: 1 after update
      const staleUpdateRes = await SELF.fetch(greeterUrl, {
        method: "PUT",
        headers: {
          ...sameOriginHeaders(ownerCookie, true),
          "If-Match": "1",
        },
        body: JSON.stringify({
          description: "Stale overwrite attempt.",
          source: greeterV1,
        }),
      });
      expect(staleUpdateRes.status).toBe(409);
      expect(staleUpdateRes.headers.get("Cache-Control")).toBe("no-store");
      expect(await staleUpdateRes.json()).toMatchObject({
        error: { code: "VERSION_CONFLICT" },
      });

      // 9. 200 OK on DELETE /bindings/GREETER removing it, and GET /bindings no longer lists it
      const deleteRes = await SELF.fetch(greeterUrl, {
        method: "DELETE",
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(deleteRes.status).toBe(200);
      expect(deleteRes.headers.get("Cache-Control")).toBe("no-store");
      const deletedPayload = (await deleteRes.json()) as ConsoleBindingDeleteResponse;
      expect(deletedPayload).toEqual({ deleted: true, name: "GREETER" });

      const listAfterDeleteRes = await SELF.fetch(bindingsUrl, {
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(listAfterDeleteRes.status).toBe(200);
      const listAfterDelete = (await listAfterDeleteRes.json()) as ConsoleDatabaseBindingsResponse;
      expect(listAfterDelete.bindings).toEqual([]);
    } finally {
      restore();
    }
  });
});
