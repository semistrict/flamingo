import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { doNames, type AuthContext } from "@flamingo/protocol";
import {
  inspectStoredBindings,
  type ConsoleDatabaseBindingsResponse,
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

const CLEAN_BINDING_SOURCE = `/** Reference AWS Ops Gatekeeper binding. */
export default class AwsOps {
  /** Discover grantable resources for a given kind. */
  async listResources(kind: string): Promise<Array<{ id: string; label: string }>> {
    return kind === "lambda_function" ? [{ id: "checkout-prod", label: "checkout-prod" }] : [];
  }

  /** Open a scoped Lambda inspection summary. */
  async openLambda(name: string): Promise<{ name: string; region: string }> {
    return { name, region: "us-east-1" };
  }
}`;

const UNTYPED_BINDING_SOURCE = `export default class UntypedHelper {
  async run(payload) {
    return payload;
  }
}`;

describe("Wave 11B — Console Database Inspector Bindings API", () => {
  it("enforces auth (401) and owner/admin authz (403), and returns extracted binding types, warnings, methods, source, and installed APIs", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const bouncerOrgId = "org_wave11b_bindings";
      const adminSub = "sub_w11b_admin";
      const ownerSub = "sub_w11b_owner";
      const memberSub = "sub_w11b_member";
      const guestSub = "sub_w11b_guest";

      const adminCookie = await fakeBouncer.signIn({
        id_token: fakeBouncer.signIdToken({
          sub: adminSub,
          name: "Ada Admin",
          org_id: bouncerOrgId,
          org_name: "Wave11B Org",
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
          org_name: "Wave11B Org",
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
          org_name: "Wave11B Org",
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
          org_name: "Wave11B Org",
          role: "guest",
          roles: ["guest"],
          permissions: [],
        }),
      });

      // Owner creates a database (automatically becomes database owner)
      const createDbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
        method: "POST",
        headers: sameOriginHeaders(ownerCookie, true),
        body: JSON.stringify({ name: "Bindings Explorer DB" }),
      });
      expect(createDbRes.status).toBe(201);
      const dbMeta = (await createDbRes.json()) as { id: string; orgId: string; name: string };
      const bindingsUrl = `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/bindings`;

      // 1. Unauthenticated caller receives 401 UNAUTHENTICATED
      const unauthRes = await SELF.fetch(bindingsUrl, {
        headers: { Origin: APP_ORIGIN },
      });
      expect(unauthRes.status).toBe(401);
      expect(await unauthRes.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });

      // 2. Non-owner member and guest receive 403 FORBIDDEN_SCOPE
      const memberRes = await SELF.fetch(bindingsUrl, {
        headers: sameOriginHeaders(memberCookie),
      });
      expect(memberRes.status).toBe(403);
      expect(await memberRes.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

      const guestRes = await SELF.fetch(bindingsUrl, {
        headers: sameOriginHeaders(guestCookie),
      });
      expect(guestRes.status).toBe(403);
      expect(await guestRes.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

      // 3. Empty database returns empty bindings & apis with Cache-Control: no-store
      const emptyRes = await SELF.fetch(bindingsUrl, {
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(emptyRes.status).toBe(200);
      expect(emptyRes.headers.get("Cache-Control")).toBe("no-store");
      expect((await emptyRes.json()) as ConsoleDatabaseBindingsResponse).toEqual({
        bindings: [],
        apis: [],
      });

      // Seed two stored bindings (one clean, one missing isolatedDeclarations annotations) + one linked API
      const ownerUid = await deriveUserId(BOUNCER_ISSUER, ownerSub);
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

      await Promise.all([
        db.createRecord(
          ownerAuth,
          "flamingo:bindings",
          {
            description: "Reference AWS Ops Gatekeeper binding.",
            source: CLEAN_BINDING_SOURCE,
          },
          { id: "AWS_OPS" },
        ),
        db.createRecord(
          ownerAuth,
          "flamingo:bindings",
          {
            description: "Helper binding without explicit return/param annotations.",
            source: UNTYPED_BINDING_SOURCE,
          },
          { id: "UNTYPED_HELPER" },
        ),
        db.createRecord(
          ownerAuth,
          "flamingo:apis",
          {
            name: "AWS Read-Only Ops",
            hosts: ["lambda.us-east-1.amazonaws.com"],
            auth: { type: "connection", name: "aws" },
            gatekeeperBinding: "AWS_OPS",
            resourceTypes: [
              {
                kind: "lambda_function",
                label: "Lambda Function",
                pluralLabel: "Lambda Functions",
              },
              {
                kind: "ec2_instance",
                label: "EC2 Instance",
                pluralLabel: "EC2 Instances",
              },
            ],
          },
          { id: "aws" },
        ),
      ]);

      // 4. Both database owner and org admin receive full binding metadata, extracted .d.ts, warnings, and APIs
      for (const cookie of [ownerCookie, adminCookie]) {
        const res = await SELF.fetch(bindingsUrl, {
          headers: sameOriginHeaders(cookie),
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("Cache-Control")).toBe("no-store");

        const payload = (await res.json()) as ConsoleDatabaseBindingsResponse;
        expect(payload.bindings.map((b) => b.name)).toEqual(["AWS_OPS", "UNTYPED_HELPER"]);

        const awsBinding = payload.bindings.find((b) => b.name === "AWS_OPS")!;
        expect(awsBinding.description).toBe("Reference AWS Ops Gatekeeper binding.");
        expect(awsBinding.methods).toEqual(expect.arrayContaining(["listResources", "openLambda"]));
        expect(awsBinding.types).toContain("listResources(kind: string)");
        expect(awsBinding.types).toContain("openLambda(name: string)");
        expect(awsBinding.typeWarnings).toEqual([]);
        expect(awsBinding.source).toBe(CLEAN_BINDING_SOURCE);

        const untypedBinding = payload.bindings.find((b) => b.name === "UNTYPED_HELPER")!;
        expect(untypedBinding.methods).toEqual(["run"]);
        expect(untypedBinding.types).toContain("run(");
        expect(untypedBinding.typeWarnings.length).toBeGreaterThan(0);
        expect(untypedBinding.source).toBe(UNTYPED_BINDING_SOURCE);

        expect(payload.apis).toHaveLength(1);
        expect(payload.apis[0]).toMatchObject({
          id: "aws",
          name: "AWS Read-Only Ops",
          hosts: ["lambda.us-east-1.amazonaws.com"],
          connectionName: "aws",
          gatekeeperBinding: "AWS_OPS",
          grantState: "needs_setup",
          availableResourceTypes: ["region", "s3_bucket", "lambda_function", "ec2_instance"],
        });
      }

      // 5. Broken binding resilience: a corrupted binding in storage yields inspectError without
      //    failing the endpoint or disturbing sibling valid bindings.
      await db.createRecord(
        ownerAuth,
        "flamingo:bindings",
        {
          description: "Binding that will later fail inspection.",
          source: CLEAN_BINDING_SOURCE,
        },
        { id: "BROKEN_BINDING" },
      );
      const brokenSource = "export default class Broken { invalid(";
      await runInDurableObject(db, (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE _records SET data_json = ? WHERE path = ?",
          JSON.stringify({
            description: "Binding that will later fail inspection.",
            source: brokenSource,
          }),
          "flamingo:bindings/BROKEN_BINDING",
        );
      });

      const resilientRes = await SELF.fetch(bindingsUrl, {
        headers: sameOriginHeaders(ownerCookie),
      });
      expect(resilientRes.status).toBe(200);
      const resilientPayload = (await resilientRes.json()) as ConsoleDatabaseBindingsResponse;
      expect(resilientPayload.bindings.map((b) => b.name)).toEqual([
        "AWS_OPS",
        "BROKEN_BINDING",
        "UNTYPED_HELPER",
      ]);

      const intactAws = resilientPayload.bindings.find((b) => b.name === "AWS_OPS")!;
      expect(intactAws.inspectError).toBeUndefined();
      expect(intactAws.methods).toEqual(expect.arrayContaining(["listResources", "openLambda"]));

      const broken = resilientPayload.bindings.find((b) => b.name === "BROKEN_BINDING")!;
      expect(broken.methods).toEqual([]);
      expect(broken.types).toBe("");
      expect(broken.typeWarnings).toEqual([]);
      expect(broken.source).toBe(brokenSource);
      expect(broken.inspectError).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("isolates both thrown and rejected inspections per binding in inspectStoredBindings", async () => {
    const results = await inspectStoredBindings(
      [
        { name: "Z_REJECTED", definition: { description: "Rejects", source: "export default class Z { a(): void {} }" } },
        { name: "A_VALID", definition: { description: "Valid", source: "export default class A { ok(): boolean { return true; } }" } },
        { name: "M_THROWN", definition: { description: "Throws", source: "export default class M { bad(" } },
      ],
      async (mod) => {
        if (mod.source.includes("class Z")) throw new Error("Isolate crashed");
        if (mod.source.includes("class M")) return { thrown: { name: "SyntaxError", message: "Unexpected EOF" } };
        return { methods: ["ok"], types: "export default class A { ok(): boolean; }", typeWarnings: [] };
      },
    );

    expect(results.map((r) => r.name)).toEqual(["A_VALID", "M_THROWN", "Z_REJECTED"]);
    expect(results[0]).toMatchObject({
      name: "A_VALID",
      methods: ["ok"],
      types: "export default class A { ok(): boolean; }",
      typeWarnings: [],
    });
    expect(results[0]!.inspectError).toBeUndefined();
    expect(results[1]).toMatchObject({
      name: "M_THROWN",
      methods: [],
      types: "",
      typeWarnings: [],
      inspectError: "Unexpected EOF",
    });
    expect(results[2]).toMatchObject({
      name: "Z_REJECTED",
      methods: [],
      types: "",
      typeWarnings: [],
      inspectError: "Isolate crashed",
    });
  });
});
