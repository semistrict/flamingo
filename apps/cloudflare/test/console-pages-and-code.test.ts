import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { doNames, type AuthContext } from "@flamingo/protocol";
import type { ConsoleDatabaseBindingsResponse } from "../src/api/console-databases-api.ts";
import { deriveUserId } from "../src/bouncer.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";
import { deployTestConfigDo } from "./git-site-helper.ts";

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

describe("Console Bindings Read-Only API (Git-managed)", () => {
  it("enforces authz, method checks, removes code/execute and item write endpoints (404), and lists Git-deployed bindings", { timeout: 30_000 }, async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { ownerCookie, memberCookie, guestCookie, ownerUid, dbMeta } = await setupConsoleUsers(
        "org_console_bindings_readonly",
        "sub_cbindings",
      );
      const dbBase = `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}`;
      const bindingsUrl = `${dbBase}/bindings`;
      const greeterUrl = `${bindingsUrl}/GREETER`;
      const executeUrl = `${dbBase}/code/execute`;

      // 1. Removed interactive code runner endpoint returns 404
      const removedExecuteRes = await SELF.fetch(executeUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ code: "export default async function () { return 1; }" }),
      });
      expect(removedExecuteRes.status).toBe(404);

      // 2. 401 unauthenticated rejection on GET /bindings
      const unauthGet = await SELF.fetch(bindingsUrl, {
        headers: { Origin: APP_ORIGIN },
      });
      expect(unauthGet.status).toBe(401);
      expect(unauthGet.headers.get("Cache-Control")).toBe("no-store");
      expect(await unauthGet.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });

      // 3. 403 non-owner rejections (member and guest) on GET /bindings
      for (const cookie of [memberCookie, guestCookie]) {
        const forbiddenGet = await SELF.fetch(bindingsUrl, {
          headers: sameOriginHeaders(cookie),
        });
        expect(forbiddenGet.status).toBe(403);
        expect(forbiddenGet.headers.get("Cache-Control")).toBe("no-store");
        expect(await forbiddenGet.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      }

      // 4. 405 METHOD_NOT_ALLOWED on POST /bindings, and 404 on removed item endpoints
      const postBindings = await SELF.fetch(bindingsUrl, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({}),
      });
      expect(postBindings.status).toBe(405);
      expect(postBindings.headers.get("Allow")).toBe("GET");
      expect(postBindings.headers.get("Cache-Control")).toBe("no-store");
      expect(await postBindings.json()).toMatchObject({ error: { code: "METHOD_NOT_ALLOWED" } });

      for (const method of ["GET", "PUT", "DELETE"]) {
        const itemRes = await SELF.fetch(greeterUrl, {
          method,
          headers: sameOriginHeaders(ownerCookie, method === "PUT"),
          ...(method === "PUT"
            ? { body: JSON.stringify({ description: "Greeter", source: MATH_BINDING_SOURCE }) }
            : {}),
        });
        expect(itemRes.status).toBe(404);
      }

      // 5. Deploy a binding via Git and inspect via GET /bindings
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
      await deployTestConfigDo(db, ownerAuth, {
        bindings: {
          GREETER: {
            description: "Arithmetic helper binding.",
            source: MATH_BINDING_SOURCE,
          },
        },
      });

      const listRes = await SELF.fetch(bindingsUrl, {
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(listRes.status).toBe(200);
      expect(listRes.headers.get("Cache-Control")).toBe("no-store");
      const listPayload = (await listRes.json()) as ConsoleDatabaseBindingsResponse;
      expect(listPayload.bindings.map((b) => b.name)).toEqual(["GREETER"]);
      expect(listPayload.bindings[0]!.methods).toEqual(["add"]);
      expect(listPayload.bindings[0]!.version).toBe(1);

      // 6. Removing the binding in Git removes it from GET /bindings
      await deployTestConfigDo(db, ownerAuth, {
        bindings: { GREETER: null },
      });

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
