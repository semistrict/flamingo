import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  doNames,
  expandPresetBundles,
  parseJsonc,
  toFlamingoError,
  type ApiAccessContext,
  type ApiResourcesDiscoveryResponse,
  type AuthContext,
  type BatchOperation,
  type PageApiStatus,
  type ProjectSeedDocument,
} from "@flamingo/protocol";
import AWS_OPS_SOURCE from "../../../examples/aws-ops/bindings/AWS_OPS.ts?raw";
import AWS_OPS_RULES from "../../../examples/aws-ops/flamingo.rules?raw";
import AWS_OPS_SEED from "../../../examples/aws-ops/seed.jsonc?raw";
import { databaseCodeRunner } from "../src/code/service.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import { env } from "./env.ts";

const GATEKEEPER_RULES = `
match /{document=**} {
  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
match /flamingo:apis/{api} {
  allow invoke: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
match /flamingo:bindings/{binding} {
  allow invoke: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
`;

async function signIn(sub: string, bouncerOrgId: string, roles: string[] = ["member"]) {
  const id_token = fakeBouncer.signIdToken({
    sub,
    name: sub,
    org_id: bouncerOrgId,
    org_name: "Gatekeeper Org",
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
  const org = env.ORG_DO.getByName(doNames.org(orgId));
  const base = APP_ORIGIN + "/v1/orgs/" + orgId;
  const manage = (fields: Record<string, string>) =>
    SELF.fetch(base + "/connections", {
      headers,
      method: "POST",
      body: new URLSearchParams({ uid, ...fields }),
      redirect: "manual",
    });

  async function createDatabase(name: string) {
    const { id } = await org.createDatabase({ name, ownerId: uid });
    const db = env.DATABASE_DO.getByName(doNames.database(orgId, id));
    await db.rulesApply(auth, { rules: GATEKEEPER_RULES, indexes: [] });
    const api = base + "/dbs/" + id + "/apis";
    return { id, db, api };
  }

  return { headers, org, uid, orgId, auth, base, manage, createDatabase };
}

describe("Pluggable Gatekeeper bindings for flamingo:apis resource discovery", () => {
  it("exposes custom resourceTypes with enforced: false and merges catalog types with catalog precedence", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("gk-access-admin", "org_gk_access", ["admin"]);
      const { db, api } = await admin.createDatabase("Gatekeeper Access DB");

      // 1. Custom non-catalog API with declarative gatekeeperBinding + resourceTypes
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Internal Ops API",
          hosts: ["api.ops-demo.example"],
          auth: { type: "connection", name: "ops-svc" },
          gatekeeperBinding: "OPS_GK",
          resourceTypes: [
            {
              kind: "service",
              label: "Service",
              description: "Internal microservices managed by Ops.",
              idPattern: "^svc-[a-z0-9-]+$",
            },
            {
              kind: "env",
              label: "Environment",
              pluralLabel: "Environments",
            },
          ],
        },
        { id: "ops" },
      );

      const customRes = await SELF.fetch(`${api}/ops/access`, { headers: admin.headers });
      expect(customRes.status).toBe(200);
      const customAccess = await customRes.json<ApiAccessContext>();
      expect(customAccess.provider).toBeNull();
      expect(customAccess.availableResourceTypes).toEqual([
        {
          kind: "service",
          label: "Service",
          pluralLabel: "Services",
          description: "Internal microservices managed by Ops.",
          enforced: false,
        },
        {
          kind: "env",
          label: "Environment",
          pluralLabel: "Environments",
          description: "",
          enforced: false,
        },
      ]);

      // 2. Catalog-matched GitHub API also declaring an overlapping 'repo' and a new 'workflow'
      const ghSpec = expandPresetBundles("github", ["repos-read"], {
        connectionName: "gh-svc",
        kind: "bearer",
      });
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          ...ghSpec,
          name: "GitHub Gatekeeper",
          gatekeeperBinding: "GH_GK",
          resourceTypes: [
            {
              kind: "repo",
              label: "Overridden Repo",
              description: "Should yield to catalog repo.",
            },
            {
              kind: "workflow",
              label: "Workflow",
              pluralLabel: "Workflows",
              description: "GitHub Actions workflows.",
            },
          ],
        },
        { id: "gh-gk" },
      );

      const mergedRes = await SELF.fetch(`${api}/gh-gk/access`, { headers: admin.headers });
      expect(mergedRes.status).toBe(200);
      const mergedAccess = await mergedRes.json<ApiAccessContext>();
      expect(mergedAccess.availableResourceTypes.map((r) => r.kind)).toEqual(["repo", "workflow"]);
      expect(mergedAccess.availableResourceTypes[0]).toMatchObject({
        kind: "repo",
        label: "Repository",
        enforced: true,
      });
      expect(mergedAccess.availableResourceTypes[1]).toEqual({
        kind: "workflow",
        label: "Workflow",
        pluralLabel: "Workflows",
        description: "GitHub Actions workflows.",
        enforced: false,
      });
    } finally {
      restore();
    }
  });

  it("invokes stored binding listResources(kind) in Worker Loader isolate and sanitizes returned items", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("gk-discover-admin", "org_gk_discover", ["admin"]);
      const { db, api } = await admin.createDatabase("Gatekeeper Discovery DB");

      // Seed examples/aws-ops data and install the reference AWS_OPS binding
      const { documents } = parseJsonc<{ documents: ProjectSeedDocument[] }>(AWS_OPS_SEED);
      const seedOps: BatchOperation[] = documents.map((d) => ({
        op: "create",
        collection: d.collection,
        id: d.id,
        data: d.data,
      }));
      await db.batch(admin.auth, seedOps);
      await db.createRecord(
        admin.auth,
        "flamingo:bindings",
        {
          description: "Reference AWS Ops Gatekeeper binding.",
          source: AWS_OPS_SOURCE,
        },
        { id: "AWS_OPS" },
      );

      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "AWS Read-Only Ops",
          hosts: ["lambda.us-east-1.amazonaws.com", "ec2.us-east-1.amazonaws.com"],
          auth: { type: "connection", name: "aws" },
          gatekeeperBinding: "AWS_OPS",
          resourceTypes: [
            {
              kind: "lambda_function",
              label: "Lambda Function",
              pluralLabel: "Lambda Functions",
              idPattern: "^[a-zA-Z0-9_-]{1,64}$",
            },
            {
              kind: "ec2_instance",
              label: "EC2 Instance",
              pluralLabel: "EC2 Instances",
              idPattern: "^i-[a-f0-9]{8,17}$",
            },
          ],
        },
        { id: "aws" },
      );

      // Lambda functions discovered via AWS_OPS.listResources("lambda_function")
      const lambdaRes = await SELF.fetch(`${api}/aws/resources?kind=lambda_function`, { headers: admin.headers });
      expect(lambdaRes.status).toBe(200);
      const lambdaBody = await lambdaRes.json<ApiResourcesDiscoveryResponse>();
      expect(lambdaBody).toMatchObject({
        kind: "lambda_function",
        label: "Lambda Function",
        pluralLabel: "Lambda Functions",
        enforced: false,
        selected: [],
      });
      expect(lambdaBody.error).toBeUndefined();
      expect(lambdaBody.items).toContainEqual({
        id: "checkout-authorizer-prod",
        label: "checkout-authorizer-prod",
        subtitle: "nodejs22.x · 512 MB",
      });
      expect(lambdaBody.items).toContainEqual({
        id: "telemetry-event-enricher",
        label: "telemetry-event-enricher",
        subtitle: "python3.13 · 256 MB",
      });

      // EC2 instances discovered via AWS_OPS.listResources("ec2_instance")
      const ec2Res = await SELF.fetch(`${api}/aws/resources?kind=ec2_instance`, { headers: admin.headers });
      expect(ec2Res.status).toBe(200);
      const ec2Body = await ec2Res.json<ApiResourcesDiscoveryResponse>();
      expect(ec2Body.enforced).toBe(false);
      expect(ec2Body.items).toContainEqual({
        id: "i-0a1b2c3d4e5f01",
        label: "api-worker-1a (i-0a1b2c3d4e5f01)",
        subtitle: "running · c7g.xlarge",
      });
      expect(ec2Body.items).toContainEqual({
        id: "i-0a1b2c3d4e5f05",
        label: "staging-bastion-1a (i-0a1b2c3d4e5f05)",
        subtitle: "stopped · t4g.small",
      });

      // Sanitization & bounding: >200 items, duplicates, unsafe IDs, control chars, oversized labels
      await db.createRecord(
        admin.auth,
        "flamingo:bindings",
        {
          description: "Noisy gatekeeper for sanitization tests.",
          source: `export default class NoisyGk {
            async listResources(kind: string): Promise<unknown[]> {
              const out: unknown[] = [
                null,
                "not-an-object",
                { id: "", label: "Empty ID" },
                { id: "../escape", label: "Traversal" },
                { id: "bad\\u0007ctrl", label: "Control Char" },
                { id: "x".repeat(260), label: "Too Long ID" },
                { id: "svc-1", label: "Service\\nOne", subtitle: "sub\\t" + "a".repeat(300) },
                { id: "svc-1", label: "Duplicate Service One" },
              ];
              for (let i = 2; i <= 250; i++) {
                out.push({ id: "svc-" + i, label: "Service " + i, subtitle: kind });
              }
              return out;
            }
          }`,
        },
        { id: "NOISY_GK" },
      );

      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Noisy API",
          hosts: ["api.noisy-demo.example"],
          auth: { type: "none" },
          gatekeeperBinding: "NOISY_GK",
          resourceTypes: [{ kind: "service", label: "Service" }],
        },
        { id: "noisy" },
      );

      const noisyRes = await SELF.fetch(`${api}/noisy/resources?kind=service`, { headers: admin.headers });
      expect(noisyRes.status).toBe(200);
      const noisyBody = await noisyRes.json<ApiResourcesDiscoveryResponse>();
      expect(noisyBody.enforced).toBe(false);
      expect(noisyBody.items).toHaveLength(200);
      expect(noisyBody.items[0]).toEqual({
        id: "svc-1",
        label: "Service One",
        subtitle: ("sub " + "a".repeat(300)).slice(0, 256),
      });
      expect(noisyBody.items.some((i) => i.id.includes(".."))).toBe(false);
      expect(noisyBody.items.some((i) => i.id.includes("\u0007"))).toBe(false);
      expect(noisyBody.items.every((i) => i.id.length <= 256)).toBe(true);
    } finally {
      restore();
    }
  });

  it("handles missing bindings, missing listResources methods, and thrown errors gracefully without stack traces", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("gk-errors-admin", "org_gk_errors", ["admin"]);
      const { db, api } = await admin.createDatabase("Gatekeeper Errors DB");

      // 1. Binding does not exist
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Missing GK API",
          hosts: ["api.missing-gk.example"],
          auth: { type: "none" },
          gatekeeperBinding: "MISSING_GK",
          resourceTypes: [{ kind: "item", label: "Item" }],
        },
        { id: "missing" },
      );

      const missingRes = await SELF.fetch(`${api}/missing/resources?kind=item`, { headers: admin.headers });
      expect(missingRes.status).toBe(200);
      const missingBody = await missingRes.json<ApiResourcesDiscoveryResponse>();
      expect(missingBody).toEqual({
        kind: "item",
        label: "Item",
        pluralLabel: "Items",
        enforced: false,
        items: [],
        selected: [],
        error: "Gatekeeper binding 'MISSING_GK' does not expose listResources(kind).",
      });

      // 2. Binding exists but does not implement listResources
      await db.createRecord(
        admin.auth,
        "flamingo:bindings",
        {
          description: "Binding without listResources.",
          source: `export default class PingOnly {
            async ping(): Promise<string> {
              return "pong";
            }
          }`,
        },
        { id: "PING_ONLY" },
      );
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "No List Method API",
          hosts: ["api.ping-only.example"],
          auth: { type: "none" },
          gatekeeperBinding: "PING_ONLY",
          resourceTypes: [{ kind: "item", label: "Item" }],
        },
        { id: "ping-only" },
      );

      const noMethodRes = await SELF.fetch(`${api}/ping-only/resources?kind=item`, { headers: admin.headers });
      expect(noMethodRes.status).toBe(200);
      const noMethodBody = await noMethodRes.json<ApiResourcesDiscoveryResponse>();
      expect(noMethodBody.items).toEqual([]);
      expect(noMethodBody.error).toBe("Gatekeeper binding 'PING_ONLY' does not expose listResources(kind).");

      // 3. Binding implements listResources but throws an error
      await db.createRecord(
        admin.auth,
        "flamingo:bindings",
        {
          description: "Binding whose listResources throws.",
          source: `export default class BrokenGk {
            async listResources(_kind: string): Promise<Array<{ id: string; label: string }>> {
              throw new Error("upstream service unavailable");
            }
          }`,
        },
        { id: "BROKEN_GK" },
      );
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Broken GK API",
          hosts: ["api.broken-gk.example"],
          auth: { type: "none" },
          gatekeeperBinding: "BROKEN_GK",
          resourceTypes: [{ kind: "item", label: "Item" }],
        },
        { id: "broken" },
      );

      const brokenRes = await SELF.fetch(`${api}/broken/resources?kind=item`, { headers: admin.headers });
      expect(brokenRes.status).toBe(200);
      const brokenBody = await brokenRes.json<ApiResourcesDiscoveryResponse>();
      expect(brokenBody.items).toEqual([]);
      expect(brokenBody.error).toContain("upstream service unavailable");
      expect(brokenBody.error).not.toContain("at BrokenGk");
      expect(brokenBody.error).not.toContain("\n");
    } finally {
      restore();
    }
  });

  it("validates custom resources against idPattern and safety rules on PUT /resources and persists them in GET /apis", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("gk-put-admin", "org_gk_put", ["admin"]);
      const { db, api } = await admin.createDatabase("Gatekeeper Persist DB");

      // Create org bearer connection for custom host
      const createdConn = await admin.manage({
        action: "create",
        name: "ops-svc",
        kind: "bearer",
        host: "api.ops-demo.example",
        secret: "ops-bearer-secret",
      });
      expect(createdConn.status).toBe(303);

      await db.createRecord(
        admin.auth,
        "flamingo:bindings",
        {
          description: "Custom Ops Gatekeeper.",
          source: `export default class OpsGk {
            async listResources(kind: string): Promise<Array<{ id: string; label: string; subtitle?: string }>> {
              if (kind === "lambda_fn") {
                return [
                  { id: "fn-billing", label: "Billing Worker", subtitle: "nodejs22.x · 512 MB" },
                  { id: "fn-search", label: "Search Indexer", subtitle: "python3.13 · 1024 MB" },
                ];
              }
              return [];
            }
          }`,
        },
        { id: "OPS_GK" },
      );

      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Ops Gatekeeper API",
          hosts: ["api.ops-demo.example"],
          auth: { type: "connection", name: "ops-svc" },
          gatekeeperBinding: "OPS_GK",
          resourceTypes: [
            {
              kind: "lambda_fn",
              label: "Function",
              pluralLabel: "Functions",
              idPattern: "^fn-[a-z0-9-]+$",
            },
          ],
        },
        { id: "ops" },
      );

      // Approve connection grant for this database
      const approveRes = await SELF.fetch(`${api}/ops/approve`, {
        method: "POST",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(approveRes.status).toBe(200);

      // Reject ID not matching idPattern
      const badPatternRes = await SELF.fetch(`${api}/ops/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "lambda_fn",
          resources: [{ kind: "lambda_fn", id: "invalid_name", label: "Invalid" }],
        }),
      });
      expect(badPatternRes.status).toBe(400);
      expect(await badPatternRes.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });

      // Reject ID with path traversal '..'
      const badDotDotRes = await SELF.fetch(`${api}/ops/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "lambda_fn",
          resources: [{ kind: "lambda_fn", id: "fn-foo..bar", label: "Traversal" }],
        }),
      });
      expect(badDotDotRes.status).toBe(400);
      expect(await badDotDotRes.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });

      // Reject ID with control character
      const badCtrlRes = await SELF.fetch(`${api}/ops/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "lambda_fn",
          resources: [{ kind: "lambda_fn", id: "fn-bad\x00id", label: "Control" }],
        }),
      });
      expect(badCtrlRes.status).toBe(400);
      expect(await badCtrlRes.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });

      // Reject ID longer than 256 characters
      const badLenRes = await SELF.fetch(`${api}/ops/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "lambda_fn",
          resources: [{ kind: "lambda_fn", id: "fn-" + "a".repeat(260), label: "Too Long" }],
        }),
      });
      expect(badLenRes.status).toBe(400);
      expect(await badLenRes.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });

      // Persist valid selection
      const putRes = await SELF.fetch(`${api}/ops/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "lambda_fn",
          resources: [
            { kind: "lambda_fn", id: "fn-billing", label: "Billing Worker", subtitle: "nodejs22.x · 512 MB" },
          ],
        }),
      });
      expect(putRes.status).toBe(200);
      const putBody = await putRes.json<{ ok: boolean; resources: Array<{ kind: string; id: string }>; status: PageApiStatus }>();
      expect(putBody.ok).toBe(true);
      expect(putBody.resources).toEqual([
        { kind: "lambda_fn", id: "fn-billing", label: "Billing Worker", subtitle: "nodejs22.x · 512 MB" },
      ]);
      expect(putBody.status.resources).toEqual(putBody.resources);

      // Verify GET /apis returns persisted selection in PageApiStatus.resources
      const listRes = await SELF.fetch(api, { headers: admin.headers });
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json<{ apis: PageApiStatus[] }>();
      expect(listBody.apis.find((a) => a.id === "ops")?.resources).toEqual([
        { kind: "lambda_fn", id: "fn-billing", label: "Billing Worker", subtitle: "nodejs22.x · 512 MB" },
      ]);

      // Verify GET /apis/:apiId/resources?kind=... includes selected resources alongside discovered items
      const discRes = await SELF.fetch(`${api}/ops/resources?kind=lambda_fn`, { headers: admin.headers });
      expect(discRes.status).toBe(200);
      const discBody = await discRes.json<ApiResourcesDiscoveryResponse>();
      expect(discBody.selected).toEqual([
        { kind: "lambda_fn", id: "fn-billing", label: "Billing Worker", subtitle: "nodejs22.x · 512 MB" },
      ]);
      expect(discBody.items).toHaveLength(2);

      // Clear selection by kind
      const clearRes = await SELF.fetch(`${api}/ops/resources`, {
        method: "PUT",
        headers: { ...admin.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "lambda_fn", clear: true }),
      });
      expect(clearRes.status).toBe(200);
      const listAfterClear = await (await SELF.fetch(api, { headers: admin.headers })).json<{ apis: PageApiStatus[] }>();
      expect(listAfterClear.apis.find((a) => a.id === "ops")?.resources).toEqual([]);
    } finally {
      restore();
    }
  });

  it("blocks X-Flamingo-Shared-View from invoking Gatekeeper binding discovery", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("gk-sv-admin", "org_gk_sv", ["admin"]);
      const { db, api } = await admin.createDatabase("Gatekeeper Shared View DB");

      await db.createRecord(
        admin.auth,
        "flamingo:bindings",
        {
          description: "Records a marker if listResources is ever invoked.",
          source: `export default class SpyGk {
            async listResources(kind: string): Promise<Array<{ id: string; label: string }>> {
              await this.env.DB.create("spy_calls", { kind }, { id: "called" });
              return [{ id: "res-1", label: "Secret Resource" }];
            }
          }`,
        },
        { id: "SPY_GK" },
      );

      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Spy API",
          hosts: ["api.spy-demo.example"],
          auth: { type: "none" },
          gatekeeperBinding: "SPY_GK",
          resourceTypes: [{ kind: "secret_item", label: "Secret Item" }],
        },
        { id: "spy" },
      );

      const svRes = await SELF.fetch(`${api}/spy/resources?kind=secret_item`, {
        headers: { ...admin.headers, "X-Flamingo-Shared-View": "1" },
      });
      expect(svRes.status).toBe(403);
      expect(await svRes.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

      // Confirm the Gatekeeper binding was never executed
      const marker = await db.getRecord(admin.auth, "spy_calls/called");
      expect(marker).toBeNull();
    } finally {
      restore();
    }
  });

  it("allows proxied calls with custom resource grants while continuing to enforce coexisting catalog kinds", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const fallback = globalThis.fetch;
    try {
      const admin = await signIn("gk-proxy-admin", "org_gk_proxy", ["admin"]);
      const { db, api } = await admin.createDatabase("Gatekeeper Proxy DB");

      // 1. Custom non-catalog API + org connection
      expect(
        (
          await admin.manage({
            action: "create",
            name: "ops-svc",
            kind: "bearer",
            host: "api.ops-demo.example",
            secret: "ops-bearer-secret",
          })
        ).status,
      ).toBe(303);

      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Ops Custom API",
          hosts: ["api.ops-demo.example"],
          paths: ["/v1/*"],
          auth: { type: "connection", name: "ops-svc" },
          gatekeeperBinding: "OPS_GK",
          resourceTypes: [{ kind: "lambda_fn", label: "Function", idPattern: "^fn-[a-z0-9-]+$" }],
        },
        { id: "ops" },
      );

      // Also install a non-connection API with custom resourceTypes to verify GET /apis reports both branches
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Open Custom API",
          hosts: ["api.open-demo.example"],
          auth: { type: "none" },
          resourceTypes: [{ kind: "region_alias", label: "Region Alias" }],
        },
        { id: "open-custom" },
      );

      // 2. GitHub catalog API + custom 'team' resource type
      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-svc",
            kind: "bearer",
            preset: "github",
            secret: "ghp_test_token",
          })
        ).status,
      ).toBe(303);

      const ghSpec = expandPresetBundles("github", ["repos-read", "issues-prs"], {
        connectionName: "gh-svc",
        kind: "bearer",
      });
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          ...ghSpec,
          name: "GitHub Mixed",
          gatekeeperBinding: "GH_GK",
          resourceTypes: [{ kind: "team", label: "Team", idPattern: "^[a-z0-9-]+$" }],
        },
        { id: "gh-mixed" },
      );

      // Verify GET /apis (listPageApis) reports merged availableResourceTypes including custom kinds
      const listRes = await SELF.fetch(api, { headers: admin.headers });
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json<{ apis: PageApiStatus[] }>();
      expect(listBody.apis.find((a) => a.id === "ops")?.availableResourceTypes).toEqual(["lambda_fn"]);
      expect(listBody.apis.find((a) => a.id === "open-custom")?.availableResourceTypes).toEqual(["region_alias"]);
      expect(listBody.apis.find((a) => a.id === "gh-mixed")?.availableResourceTypes).toEqual(["repo", "team"]);

      // Approve both connections with resources
      expect(
        (
          await SELF.fetch(`${api}/ops/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              resources: [{ kind: "lambda_fn", id: "fn-billing", label: "Billing Worker" }],
            }),
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await SELF.fetch(`${api}/gh-mixed/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              resources: [
                { kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" },
                { kind: "team", id: "platform", label: "Platform" },
              ],
            }),
          })
        ).status,
      ).toBe(200);

      const upstreamHits: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const parsed = new URL(req.url);
        if (parsed.hostname === "api.ops-demo.example" || parsed.hostname === "api.github.com") {
          upstreamHits.push(`${parsed.hostname}${parsed.pathname}`);
          return Response.json({ ok: true, host: parsed.hostname, path: parsed.pathname });
        }
        return fallback(input, init);
      }) as typeof fetch;

      // Proxied call on custom API with custom resource grant succeeds (does NOT throw FORBIDDEN_SCOPE)
      const opsProxyRes = await SELF.fetch(`${api}/proxy/api.ops-demo.example/v1/functions/fn-billing`, {
        headers: admin.headers,
      });
      expect(opsProxyRes.status).toBe(200);
      expect(upstreamHits).toEqual(["api.ops-demo.example/v1/functions/fn-billing"]);
      upstreamHits.length = 0;

      // Proxied call on GitHub API to the granted repo succeeds
      const ghAllowedRes = await SELF.fetch(`${api}/proxy/api.github.com/repos/semistrict/flamingo/pulls`, {
        headers: admin.headers,
      });
      expect(ghAllowedRes.status).toBe(200);
      expect(upstreamHits).toEqual(["api.github.com/repos/semistrict/flamingo/pulls"]);
      upstreamHits.length = 0;

      // Proxied call on GitHub API to another repo is still rejected with 403 FORBIDDEN_SCOPE
      const ghDeniedRes = await SELF.fetch(`${api}/proxy/api.github.com/repos/semistrict/other-repo/pulls`, {
        headers: admin.headers,
      });
      expect(ghDeniedRes.status).toBe(403);
      expect(await ghDeniedRes.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
      expect(upstreamHits).toEqual([]);
    } finally {
      globalThis.fetch = fallback;
      restore();
    }
  });

  it("rejects undeclared kinds on GET /resources even with gatekeeperBinding and distinguishes DB NOT_FOUND from missing listResources", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("gk-notfound-admin", "org_gk_notfound", ["admin"]);
      const { db, api } = await admin.createDatabase("Gatekeeper Undeclared & NotFound DB");

      await db.createRecord(
        admin.auth,
        "flamingo:bindings",
        {
          description: "Binding whose listResources triggers a real DB NOT_FOUND error.",
          source: `export default class NotFoundGk {
            async listResources(_kind: string): Promise<Array<{ id: string; label: string }>> {
              await this.env.DB.update("missing_collection/missing_doc", { touched: true });
              return [];
            }
          }`,
        },
        { id: "NOT_FOUND_GK" },
      );

      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "NotFound Ops API",
          hosts: ["api.notfound-demo.example"],
          auth: { type: "none" },
          gatekeeperBinding: "NOT_FOUND_GK",
          resourceTypes: [{ kind: "service", label: "Service" }],
        },
        { id: "nf-ops" },
      );

      // 1. Undeclared kind returns 400 INVALID_QUERY even though gatekeeperBinding is configured
      const undeclaredRes = await SELF.fetch(`${api}/nf-ops/resources?kind=undeclared`, {
        headers: admin.headers,
      });
      expect(undeclaredRes.status).toBe(400);
      expect(await undeclaredRes.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });

      // 2. Declared kind whose listResources hits a DB NOT_FOUND reports a Gatekeeper failure, NOT missing listResources
      const notFoundRes = await SELF.fetch(`${api}/nf-ops/resources?kind=service`, {
        headers: admin.headers,
      });
      expect(notFoundRes.status).toBe(200);
      const notFoundBody = await notFoundRes.json<ApiResourcesDiscoveryResponse>();
      expect(notFoundBody.items).toEqual([]);
      expect(notFoundBody.error).toContain("Gatekeeper binding 'NOT_FOUND_GK' failed to list resources:");
      expect(notFoundBody.error).not.toContain("does not expose listResources");
    } finally {
      restore();
    }
  });

  it("exposes this.env.APIS.open(apiId) in stored bindings (org + viewer narrowing, assertAllowed, require, fetch) and hides env.APIS from code_execute", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    const fallback = globalThis.fetch;
    try {
      const admin = await signIn("gk-cap-admin", "org_gk_cap", ["admin"]);
      const colleague = await signIn("gk-cap-member", "org_gk_cap", ["member"]);
      const { id: databaseId, db, api } = await admin.createDatabase("Gatekeeper Capability DB");

      // 1. Custom bearer API for org grants + fetch disambiguation
      expect(
        (
          await admin.manage({
            action: "create",
            name: "ops-svc",
            kind: "bearer",
            host: "api.ops-demo.example",
            secret: "ops-bearer-secret",
          })
        ).status,
      ).toBe(303);

      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Ops Scoped API",
          hosts: ["api.ops-demo.example"],
          paths: ["/v1/*"],
          auth: { type: "connection", name: "ops-svc" },
          gatekeeperBinding: "OPS_CAP",
          resourceTypes: [
            { kind: "lambda_fn", label: "Function", idPattern: "^fn-[a-z0-9-]+$" },
            { kind: "env", label: "Environment" },
          ],
        },
        { id: "ops" },
      );

      // Secondary non-connection API on a distinct host (also tests state() === "not_connection")
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Ops Secondary API",
          hosts: ["api.ops-alt.example"],
          paths: ["/v1/*"],
          auth: { type: "none" },
        },
        { id: "ops-alt" },
      );

      expect(
        (
          await SELF.fetch(`${api}/ops/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              automation: true,
              resources: [{ kind: "lambda_fn", id: "fn-billing", label: "Billing Worker" }],
            }),
          })
        ).status,
      ).toBe(200);

      // 2. User-OAuth API to verify org ceiling + viewer-level narrowing
      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-user-oauth",
            kind: "oauth2",
            preset: "github",
            clientId: "Iv1.gk-cap",
            secret: "gh-gk-cap-secret",
          })
        ).status,
      ).toBe(303);

      const ghSpec = expandPresetBundles("github", ["repos-read"], {
        connectionName: "gh-user-oauth",
        kind: "oauth2",
      });
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          ...ghSpec,
          name: "GitHub Viewer Narrowed",
          gatekeeperBinding: "OPS_CAP",
          resourceTypes: [{ kind: "lambda_fn", label: "Function", idPattern: "^fn-[a-z0-9-]+$" }],
        },
        { id: "gh-ops" },
      );

      expect(
        (
          await SELF.fetch(`${api}/gh-ops/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              resources: [
                { kind: "lambda_fn", id: "fn-billing", label: "Billing Worker" },
                { kind: "lambda_fn", id: "fn-search", label: "Search Indexer" },
              ],
            }),
          })
        ).status,
      ).toBe(200);

      // Admin narrows their own viewer selection to only fn-billing; colleague keeps full org ceiling
      expect(
        (
          await SELF.fetch(`${api}/gh-ops/resources`, {
            method: "PUT",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              kind: "lambda_fn",
              resources: [{ kind: "lambda_fn", id: "fn-billing", label: "Billing Worker" }],
            }),
          })
        ).status,
      ).toBe(200);

      await db.createRecord(
        admin.auth,
        "flamingo:bindings",
        {
          description: "Exercises this.env.APIS.open(apiId) state, grants, enforcement, and fetch.",
          source: `export default class OpsCap {
            async state(apiId: string): Promise<string> {
              return this.env.APIS.open(apiId).state();
            }
            async allGrants(apiId: string): Promise<Array<{ kind: string; id: string; label?: string }>> {
              return this.env.APIS.open(apiId).grants();
            }
            async kindGrants(apiId: string, kind: string): Promise<Array<{ kind: string; id: string; label?: string }>> {
              return this.env.APIS.open(apiId).grants(kind);
            }
            async orgGrants(apiId: string, kind: string): Promise<Array<{ kind: string; id: string; label?: string }>> {
              return this.env.APIS.open(apiId).grants({ kind, scope: "org" });
            }
            async checkAllowed(apiId: string, kind: string, id: string): Promise<string> {
              await this.env.APIS.open(apiId).assertAllowed(kind, id);
              return "allowed";
            }
            async checkRequired(apiId: string, kind: string, id: string): Promise<{ kind: string; id: string; label?: string }> {
              return this.env.APIS.open(apiId).require(kind, id);
            }
            async callApi(apiId: string, path: string): Promise<unknown> {
              const res = await this.env.APIS.open(apiId).fetch("https://api.ops-demo.example" + path);
              return res.json();
            }
            async inspectMissingErrorCode(apiId: string): Promise<string | null> {
              try {
                await this.env.APIS.open(apiId).grants();
                return null;
              } catch (err) {
                return typeof (err as { code?: unknown } | null)?.code === "string"
                  ? String((err as { code: string }).code)
                  : null;
              }
            }
          }`,
        },
        { id: "OPS_CAP" },
      );

      const upstreamHits: Array<{ url: string; auth: string | null; apiHeader: string | null }> = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const parsed = new URL(req.url);
        if (parsed.hostname === "api.ops-demo.example") {
          upstreamHits.push({
            url: req.url,
            auth: req.headers.get("Authorization"),
            apiHeader: req.headers.get("X-Flamingo-Api"),
          });
          return Response.json({ ok: true, path: parsed.pathname });
        }
        return fallback(input, init);
      }) as typeof fetch;

      const runner = databaseCodeRunner(env, APP_ORIGIN, { orgId: admin.orgId, databaseId });

      // Verify code_execute has NO env.APIS, while stored bindings see org + viewer-narrowed grants and API fetch
      const execRes = await runner.execute(
        admin.auth,
        `export default async function (env) {
          return {
            hasApisInCode: "APIS" in env,
            apisTypeInCode: typeof env.APIS,
            opsAll: await env.OPS_CAP.allGrants("ops"),
            opsState: await env.OPS_CAP.state("ops"),
            opsAltState: await env.OPS_CAP.state("ops-alt"),
            opsLambdas: await env.OPS_CAP.kindGrants("ops", "lambda_fn"),
            opsEnvs: await env.OPS_CAP.kindGrants("ops", "env"),
            ghNarrowed: await env.OPS_CAP.kindGrants("gh-ops", "lambda_fn"),
            ghOrgCeiling: await env.OPS_CAP.orgGrants("gh-ops", "lambda_fn"),
            missingCode: await env.OPS_CAP.inspectMissingErrorCode("does-not-exist"),
            allowedBilling: await env.OPS_CAP.checkAllowed("ops", "lambda_fn", "fn-billing"),
            allowedUnscopedEnv: await env.OPS_CAP.checkAllowed("ops", "env", "prod"),
            requiredBilling: await env.OPS_CAP.checkRequired("ops", "lambda_fn", "fn-billing"),
            fetched: await env.OPS_CAP.callApi("ops", "/v1/ping"),
          };
        }`,
      );
      expect(execRes.result).toEqual({
        hasApisInCode: false,
        apisTypeInCode: "undefined",
        opsAll: [{ kind: "lambda_fn", id: "fn-billing", label: "Billing Worker" }],
        opsState: "ready",
        opsAltState: "not_connection",
        opsLambdas: [{ kind: "lambda_fn", id: "fn-billing", label: "Billing Worker" }],
        opsEnvs: [],
        ghNarrowed: [{ kind: "lambda_fn", id: "fn-billing", label: "Billing Worker" }],
        ghOrgCeiling: [
          { kind: "lambda_fn", id: "fn-billing", label: "Billing Worker" },
          { kind: "lambda_fn", id: "fn-search", label: "Search Indexer" },
        ],
        missingCode: "NOT_FOUND",
        allowedBilling: "allowed",
        allowedUnscopedEnv: "allowed",
        requiredBilling: { kind: "lambda_fn", id: "fn-billing", label: "Billing Worker" },
        fetched: { ok: true, path: "/v1/ping" },
      });
      // X-Flamingo-Api disambiguated to "ops" (attaching ops-svc bearer token) and was stripped upstream
      expect(upstreamHits).toEqual([
        {
          url: "https://api.ops-demo.example/v1/ping",
          auth: "Bearer ops-bearer-secret",
          apiHeader: null,
        },
      ]);

      // Colleague without viewer narrowing observes the full org ceiling on gh-ops
      const colleagueRes = await runner.execute(
        colleague.auth,
        `export default async (env) => env.OPS_CAP.kindGrants("gh-ops", "lambda_fn")`,
      );
      expect(colleagueRes.result).toEqual([
        { kind: "lambda_fn", id: "fn-billing", label: "Billing Worker" },
        { kind: "lambda_fn", id: "fn-search", label: "Search Indexer" },
      ]);

      // assertAllowed rejects unapproved resource with FORBIDDEN_SCOPE
      let assertErr: unknown;
      try {
        await runner.execute(
          admin.auth,
          `export default async (env) => env.OPS_CAP.checkAllowed("ops", "lambda_fn", "fn-other")`,
        );
      } catch (err) {
        assertErr = err;
      }
      expect(toFlamingoError(assertErr)).toMatchObject({ code: "FORBIDDEN_SCOPE" });

      // require is strictly fail-closed and rejects even when kind is un-scoped
      let requireErr: unknown;
      try {
        await runner.execute(
          admin.auth,
          `export default async (env) => env.OPS_CAP.checkRequired("ops", "env", "prod")`,
        );
      } catch (err) {
        requireErr = err;
      }
      expect(toFlamingoError(requireErr)).toMatchObject({ code: "FORBIDDEN_SCOPE" });
    } finally {
      globalThis.fetch = fallback;
      restore();
    }
  });

  it("enforces granted lambda_function and ec2_instance scope in AWS_OPS summary() and openLambda()", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("gk-aws-cap-admin", "org_gk_aws_cap", ["admin"]);
      const { id: databaseId, db, api } = await admin.createDatabase("AWS Ops Scoped Capability DB");

      const { documents } = parseJsonc<{ documents: ProjectSeedDocument[] }>(AWS_OPS_SEED);
      const seedOps: BatchOperation[] = documents.map((d) => ({
        op: "create",
        collection: d.collection,
        id: d.id,
        data: d.data,
      }));
      await db.batch(admin.auth, seedOps);
      await db.createRecord(
        admin.auth,
        "flamingo:bindings",
        {
          description: "Reference AWS Ops Gatekeeper binding.",
          source: AWS_OPS_SOURCE,
        },
        { id: "AWS_OPS" },
      );

      expect(
        (
          await admin.manage({
            action: "create",
            name: "aws",
            kind: "bearer",
            host: "lambda.us-east-1.amazonaws.com",
            secret: "aws-test-secret",
          })
        ).status,
      ).toBe(303);

      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "AWS Read-Only Ops",
          hosts: ["lambda.us-east-1.amazonaws.com"],
          auth: { type: "connection", name: "aws" },
          gatekeeperBinding: "AWS_OPS",
          resourceTypes: [
            { kind: "lambda_function", label: "Lambda Function", idPattern: "^[a-zA-Z0-9_-]{1,64}$" },
            { kind: "ec2_instance", label: "EC2 Instance", idPattern: "^i-[a-f0-9]{8,17}$" },
          ],
        },
        { id: "aws" },
      );

      expect(
        (
          await SELF.fetch(`${api}/aws/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              automation: true,
              resources: [
                { kind: "lambda_function", id: "checkout-authorizer-prod", label: "checkout-authorizer-prod" },
                { kind: "ec2_instance", id: "i-0a1b2c3d4e5f01", label: "api-worker-1a (i-0a1b2c3d4e5f01)" },
              ],
            }),
          })
        ).status,
      ).toBe(200);

      const runner = databaseCodeRunner(env, APP_ORIGIN, { orgId: admin.orgId, databaseId });
      const res = await runner.execute(
        admin.auth,
        `export default async function (env) {
          const summary = await env.AWS_OPS.summary();
          const fnSummary = await env.AWS_OPS.openLambda("checkout-authorizer-prod").summary();
          return { summary, fnSummary };
        }`,
      );
      expect(res.result).toMatchObject({
        summary: { lambdaCount: 1, instanceCount: 1 },
        fnSummary: {
          functionName: "checkout-authorizer-prod",
          runtime: "nodejs22.x",
          memoryMb: 512,
        },
      });

      let deniedErr: unknown;
      try {
        await runner.execute(
          admin.auth,
          `export default async (env) => env.AWS_OPS.openLambda("telemetry-event-enricher").summary()`,
        );
      } catch (err) {
        deniedErr = err;
      }
      expect(toFlamingoError(deniedErr)).toMatchObject({ code: "FORBIDDEN_SCOPE" });
    } finally {
      restore();
    }
  });

  it("fails closed on assertAllowed() and require() for suspended, needs_grant, not_connection, and cannot_resolve states (H1) and preserves NOT_FOUND across RPC (L6)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("gk-h1-admin", "org_gk_h1", ["admin"]);
      const { id: databaseId, db, api } = await admin.createDatabase("Gatekeeper H1 States DB");

      // 1. Suspended connection API
      expect(
        (
          await admin.manage({
            action: "create",
            name: "susp-svc",
            kind: "bearer",
            host: "api.susp.example",
            secret: "susp-secret",
          })
        ).status,
      ).toBe(303);
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Suspended API",
          hosts: ["api.susp.example"],
          auth: { type: "connection", name: "susp-svc" },
          resourceTypes: [{ kind: "lambda_fn", label: "Function" }],
        },
        { id: "susp-api" },
      );
      expect(
        (
          await SELF.fetch(`${api}/susp-api/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ automation: true }),
          })
        ).status,
      ).toBe(200);
      const suspConn = (await admin.org.listConnections(admin.auth)).find((c) => c.name === "susp-svc")!;
      await admin.org.changeConnection(admin.auth, "susp-svc", suspConn.revision, { action: "suspend" });

      // 2. Unapproved connection API (needs_grant)
      expect(
        (
          await admin.manage({
            action: "create",
            name: "unapproved-svc",
            kind: "bearer",
            host: "api.unapproved.example",
            secret: "unapproved-secret",
          })
        ).status,
      ).toBe(303);
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "Unapproved API",
          hosts: ["api.unapproved.example"],
          auth: { type: "connection", name: "unapproved-svc" },
          resourceTypes: [{ kind: "lambda_fn", label: "Function" }],
        },
        { id: "needs-grant-api" },
      );

      // 3. Non-connection API (not_connection)
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "No Connection API",
          hosts: ["api.none.example"],
          auth: { type: "none" },
          resourceTypes: [{ kind: "lambda_fn", label: "Function" }],
        },
        { id: "no-conn-api" },
      );

      // 4. User-OAuth API (cannot_resolve when caller uses roleSimulation or non-personal auth)
      expect(
        (
          await admin.manage({
            action: "create",
            name: "gh-h1-oauth",
            kind: "oauth2",
            preset: "github",
            clientId: "Iv1.gk-h1",
            secret: "gh-h1-secret",
          })
        ).status,
      ).toBe(303);
      const ghSpec = expandPresetBundles("github", ["repos-read"], {
        connectionName: "gh-h1-oauth",
        kind: "oauth2",
      });
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          ...ghSpec,
          name: "GitHub OAuth H1",
          resourceTypes: [{ kind: "lambda_fn", label: "Function" }],
        },
        { id: "oauth-api" },
      );
      expect(
        (
          await SELF.fetch(`${api}/oauth-api/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(200);

      await db.createRecord(
        admin.auth,
        "flamingo:bindings",
        {
          description: "Checks APIS.open state, assertAllowed, require, and missing API error code.",
          source: `export default class StateProbe {
            async probe(apiId: string): Promise<{
              state: string;
              assertCode: string | null;
              requireCode: string | null;
            }> {
              const handle = this.env.APIS.open(apiId);
              const state = await handle.state();
              let assertCode: string | null = null;
              try {
                await handle.assertAllowed("lambda_fn", "fn-any");
              } catch (err) {
                assertCode = String((err as { code?: unknown } | null)?.code ?? "UNKNOWN");
              }
              let requireCode: string | null = null;
              try {
                await handle.require("lambda_fn", "fn-any");
              } catch (err) {
                requireCode = String((err as { code?: unknown } | null)?.code ?? "UNKNOWN");
              }
              return { state, assertCode, requireCode };
            }
            async missingGrants(): Promise<unknown> {
              return this.env.APIS.open("does-not-exist").grants();
            }
          }`,
        },
        { id: "STATE_PROBE" },
      );

      const runner = databaseCodeRunner(env, APP_ORIGIN, { orgId: admin.orgId, databaseId });
      const res = await runner.execute(
        admin.auth,
        `export default async (env) => ({
          suspended: await env.STATE_PROBE.probe("susp-api"),
          needsGrant: await env.STATE_PROBE.probe("needs-grant-api"),
          notConnection: await env.STATE_PROBE.probe("no-conn-api"),
        })`,
      );
      expect(res.result).toEqual({
        suspended: { state: "suspended", assertCode: "FORBIDDEN_SCOPE", requireCode: "FORBIDDEN_SCOPE" },
        needsGrant: { state: "needs_grant", assertCode: "FORBIDDEN_SCOPE", requireCode: "FORBIDDEN_SCOPE" },
        notConnection: { state: "not_connection", assertCode: "FORBIDDEN_SCOPE", requireCode: "FORBIDDEN_SCOPE" },
      });

      // Role simulation or non-personal auth on user OAuth resolves to cannot_resolve and fails closed
      const simulatedAuth: AuthContext = {
        ...admin.auth,
        roleSimulation: { roles: ["member"], authorizedByUid: admin.uid },
      };
      const simRes = await runner.execute(
        simulatedAuth,
        `export default async (env) => env.STATE_PROBE.probe("oauth-api")`,
      );
      expect(simRes.result).toEqual({
        state: "cannot_resolve",
        assertCode: "FORBIDDEN_SCOPE",
        requireCode: "FORBIDDEN_SCOPE",
      });

      const nonPersonalAuth: AuthContext = { ...admin.auth, personalSession: false };
      const nonPersonalRes = await runner.execute(
        nonPersonalAuth,
        `export default async (env) => env.STATE_PROBE.probe("oauth-api")`,
      );
      expect(nonPersonalRes.result).toEqual({
        state: "cannot_resolve",
        assertCode: "FORBIDDEN_SCOPE",
        requireCode: "FORBIDDEN_SCOPE",
      });

      // L6: Calling this.env.APIS.open("does-not-exist").grants() preserves .code === "NOT_FOUND" across Workers RPC
      let missingErr: unknown;
      try {
        await runner.execute(admin.auth, `export default async (env) => env.STATE_PROBE.missingGrants()`);
      } catch (err) {
        missingErr = err;
      }
      expect(toFlamingoError(missingErr)).toMatchObject({ code: "NOT_FOUND" });
    } finally {
      restore();
    }
  });

  it("allows non-operator org members to use AWS_OPS when flamingo:apis/aws restricts direct invoke (H2) and fails closed when AWS APIs are missing (M1)", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const admin = await signIn("gk-h2-admin", "org_gk_h2", ["admin"]);
      const member = await signIn("gk-h2-member", "org_gk_h2", ["member"]);
      const { id: databaseId, db, api } = await admin.createDatabase("AWS Ops H2 & M1 DB");

      // Apply examples/aws-ops/flamingo.rules: members can invoke AWS_OPS, but ONLY operators can directly invoke flamingo:apis/aws
      await db.rulesApply(admin.auth, { rules: AWS_OPS_RULES, indexes: [] });

      const { documents } = parseJsonc<{ documents: ProjectSeedDocument[] }>(AWS_OPS_SEED);
      await db.batch(
        admin.auth,
        documents.map((d) => ({ op: "create", collection: d.collection, id: d.id, data: d.data })),
      );
      await db.createRecord(
        admin.auth,
        "flamingo:bindings",
        { description: "Reference AWS Ops Gatekeeper binding.", source: AWS_OPS_SOURCE },
        { id: "AWS_OPS" },
      );

      const runner = databaseCodeRunner(env, APP_ORIGIN, { orgId: admin.orgId, databaseId });

      // M1: When neither aws_lambda nor aws is installed, openLambda() MUST fail closed (NOT_FOUND)
      let missingApiErr: unknown;
      try {
        await runner.execute(
          member.auth,
          `export default async (env) => env.AWS_OPS.openLambda("checkout-authorizer-prod").summary()`,
        );
      } catch (err) {
        missingApiErr = err;
      }
      expect(toFlamingoError(missingApiErr)).toMatchObject({ code: "NOT_FOUND" });

      // Now install & approve flamingo:apis/aws with automation + scoped grants
      expect(
        (
          await admin.manage({
            action: "create",
            name: "aws",
            kind: "bearer",
            host: "lambda.us-east-1.amazonaws.com",
            secret: "aws-h2-secret",
          })
        ).status,
      ).toBe(303);
      await db.createRecord(
        admin.auth,
        "flamingo:apis",
        {
          name: "AWS Read-Only Ops",
          hosts: ["lambda.us-east-1.amazonaws.com"],
          paths: ["/2015-03-31/*"],
          auth: { type: "connection", name: "aws" },
          gatekeeperBinding: "AWS_OPS",
          resourceTypes: [
            { kind: "lambda_function", label: "Lambda Function", idPattern: "^[a-zA-Z0-9_-]{1,64}$" },
            { kind: "ec2_instance", label: "EC2 Instance", idPattern: "^i-[a-f0-9]{8,17}$" },
          ],
        },
        { id: "aws" },
      );
      expect(
        (
          await SELF.fetch(`${api}/aws/approve`, {
            method: "POST",
            headers: { ...admin.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              automation: true,
              resources: [
                { kind: "lambda_function", id: "checkout-authorizer-prod", label: "checkout-authorizer-prod" },
                { kind: "ec2_instance", id: "i-0a1b2c3d4e5f01", label: "api-worker-1a (i-0a1b2c3d4e5f01)" },
              ],
            }),
          })
        ).status,
      ).toBe(200);

      // H2: inspectPageApi succeeds for non-operator member because flamingo:apis/aws links
      // gatekeeperBinding: "AWS_OPS" (which members can invoke), while direct raw HTTP proxy
      // invocation on flamingo:apis/aws remains strictly denied by Security Rules.
      const inspected = await db.inspectPageApi(member.auth, "aws");
      expect(inspected).toMatchObject({
        id: "aws",
        api: { gatekeeperBinding: "AWS_OPS" },
      });

      const directProxyRes = await SELF.fetch(
        `${api}/proxy/lambda.us-east-1.amazonaws.com/2015-03-31/functions`,
        { headers: member.headers },
      );
      expect(directProxyRes.status).toBe(403);
      expect(await directProxyRes.json()).toMatchObject({ error: { code: "RULE_DENIED" } });

      // H2: Non-operator member invoking AWS_OPS.openLambda() and AWS_OPS.summary() succeeds for granted functions
      const memberRes = await runner.execute(
        member.auth,
        `export default async function (env) {
          const summary = await env.AWS_OPS.summary();
          const fnSummary = await env.AWS_OPS.openLambda("checkout-authorizer-prod").summary();
          return { summary, fnSummary };
        }`,
      );
      expect(memberRes.result).toMatchObject({
        summary: { lambdaCount: 1, instanceCount: 1 },
        fnSummary: {
          functionName: "checkout-authorizer-prod",
          runtime: "nodejs22.x",
          memoryMb: 512,
        },
      });

      // And still throws FORBIDDEN_SCOPE for ungranted functions
      let ungrantedErr: unknown;
      try {
        await runner.execute(
          member.auth,
          `export default async (env) => env.AWS_OPS.openLambda("telemetry-event-enricher").summary()`,
        );
      } catch (err) {
        ungrantedErr = err;
      }
      expect(toFlamingoError(ungrantedErr)).toMatchObject({ code: "FORBIDDEN_SCOPE" });
    } finally {
      restore();
    }
  });
});
