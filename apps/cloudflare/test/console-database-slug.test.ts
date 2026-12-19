import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ConsoleDatabaseSlugResponse } from "../src/api/console-databases-api.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";

function sameOriginHeaders(cookie: string, withJson = false): Record<string, string> {
  return {
    Cookie: cookie,
    Origin: APP_ORIGIN,
    ...(withJson ? { "Content-Type": "application/json" } : {}),
  };
}

async function setupConsoleUsers(bouncerOrgId: string, prefix: string) {
  // Sequential signIn calls (fakeBouncer uses stateful per-sign-in cookies)
  const adminCookie = await fakeBouncer.signIn({
    id_token: fakeBouncer.signIdToken({
      sub: `${prefix}_admin`,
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
      sub: `${prefix}_owner`,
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
      sub: `${prefix}_member`,
      name: "Maya Member",
      org_id: bouncerOrgId,
      org_name: `${prefix} Org`,
      role: "member",
      roles: ["member"],
      permissions: ["db:manage"],
    }),
  });

  const createDbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
    method: "POST",
    headers: sameOriginHeaders(ownerCookie, true),
    body: JSON.stringify({ name: "Slug Test DB" }),
  });
  expect(createDbRes.status).toBe(201);
  const dbMeta = (await createDbRes.json()) as {
    id: string;
    orgId: string;
    name: string;
    slug: string | null;
  };

  return { adminCookie, ownerCookie, memberCookie, dbMeta };
}

describe("Console Database Slug API", () => {
  it(
    "enforces 401/403/405 and returns current slug, canonical URL, and permanent redirect aliases",
    { timeout: 30_000 },
    async () => {
      fakeBouncer.reset();
      const restore = fakeBouncer.install();
      try {
        const { adminCookie, ownerCookie, memberCookie, dbMeta } = await setupConsoleUsers(
          "org_console_slug_api",
          "sub_cslug",
        );
        const slugUrl = `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/slug`;
        const dbUrl = `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}`;

        // 401 unauthenticated
        const unauthRes = await SELF.fetch(slugUrl, { method: "GET" });
        expect(unauthRes.status).toBe(401);

        // 403 non-owner member
        const memberRes = await SELF.fetch(slugUrl, {
          method: "GET",
          headers: sameOriginHeaders(memberCookie),
        });
        expect(memberRes.status).toBe(403);

        // 405 unsupported methods with Allow: GET
        for (const method of ["POST", "PATCH", "DELETE"]) {
          const badMethodRes = await SELF.fetch(slugUrl, {
            method,
            headers: sameOriginHeaders(ownerCookie, true),
            ...(method === "DELETE" ? {} : { body: JSON.stringify({ slug: "nope" }) }),
          });
          expect(badMethodRes.status).toBe(405);
          expect(badMethodRes.headers.get("Allow")).toBe("GET");
          expect(badMethodRes.headers.get("Cache-Control")).toBe("no-store");
          const errBody = (await badMethodRes.json()) as { error?: { code?: string } };
          expect(errBody.error?.code).toBe("METHOD_NOT_ALLOWED");
        }

        // Owner GET returns initial slug + empty aliases + no-store
        const initialRes = await SELF.fetch(slugUrl, {
          method: "GET",
          headers: sameOriginHeaders(ownerCookie),
        });
        expect(initialRes.status).toBe(200);
        expect(initialRes.headers.get("Cache-Control")).toBe("no-store");
        const initial = (await initialRes.json()) as ConsoleDatabaseSlugResponse;
        expect(initial.databaseId).toBe(dbMeta.id);
        expect(initial.slug).toBe(dbMeta.slug);
        expect(initial.aliases).toEqual([]);
        expect(initial.canonicalUrl).toContain(APP_ORIGIN);
        expect(initial.canonicalUrl).toContain(
          initial.orgSlug && initial.slug
            ? `/s/${initial.orgSlug}/${initial.slug}/`
            : `/sites/${encodeURIComponent(dbMeta.orgId)}/${encodeURIComponent(dbMeta.id)}/`,
        );

        // Org admin can also inspect slug metadata
        const adminRes = await SELF.fetch(slugUrl, {
          method: "GET",
          headers: sameOriginHeaders(adminCookie),
        });
        expect(adminRes.status).toBe(200);

        // Owner renames slug via PATCH → prior slug appears in aliases
        const patchRes = await SELF.fetch(dbUrl, {
          method: "PATCH",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ slug: "ops-portal" }),
        });
        expect(patchRes.status).toBe(200);

        const afterFirstRenameRes = await SELF.fetch(slugUrl, {
          method: "GET",
          headers: sameOriginHeaders(ownerCookie),
        });
        expect(afterFirstRenameRes.status).toBe(200);
        expect(afterFirstRenameRes.headers.get("Cache-Control")).toBe("no-store");
        const afterFirstRename = (await afterFirstRenameRes.json()) as ConsoleDatabaseSlugResponse;
        expect(afterFirstRename.slug).toBe("ops-portal");
        expect(afterFirstRename.aliases).toEqual([initial.slug]);

        // Second rename keeps both prior slugs in aliases
        const patchRes2 = await SELF.fetch(dbUrl, {
          method: "PATCH",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ slug: "team-hub" }),
        });
        expect(patchRes2.status).toBe(200);

        const afterSecondRename = (await (
          await SELF.fetch(slugUrl, {
            method: "GET",
            headers: sameOriginHeaders(ownerCookie),
          })
        ).json()) as ConsoleDatabaseSlugResponse;
        expect(afterSecondRename.slug).toBe("team-hub");
        expect(afterSecondRename.aliases).toEqual([initial.slug, "ops-portal"]);
      } finally {
        restore();
      }
    },
  );
});
