import { describe, expect, it } from "vitest";
import {
  API_ID_RE,
  ApiAccessRequestOptionsSchema,
  ApiApproveBodySchema,
  ApiRequestAdminBodySchema,
  ApiResourceRequestSchema,
  ApiResourcesPutBodySchema,
  checkGrantedResourceAccess,
  findProviderById,
  findProviderResourceType,
  FlamingoError,
  GrantedResourceSchema,
  isValidApiId,
  isWithinOrgResources,
  narrowGrantedResources,
  PAGE_API_GRANT_STATES,
  PageApiGrantStateSchema,
  validateGrantedResource,
  type ApiAccessContext,
  type ApiAccessResourceTypeInfo,
  type ApiApproveBody,
  type ApiRequestAdminBody,
  type ApiResourcesDiscoveryResponse,
  type GrantedResource,
  type PageApiStatus,
} from "./index.ts";

describe("sub-account resource grants", () => {
  describe("schemas and types", () => {
    it("validates GrantedResourceSchema, ApiResourceRequestSchema, and ApiAccessRequestOptionsSchema", () => {
      const resource = GrantedResourceSchema.parse({
        kind: "s3_bucket",
        id: "prod-logs",
        label: "prod-logs",
        subtitle: "us-east-1",
        meta: { region: "us-east-1" },
      });
      expect(resource).toEqual({
        kind: "s3_bucket",
        id: "prod-logs",
        label: "prod-logs",
        subtitle: "us-east-1",
        meta: { region: "us-east-1" },
      });

      for (const bad of [
        { kind: "", id: "a", label: "a" },
        { kind: "BadKind", id: "a", label: "a" },
        { kind: "-bad", id: "a", label: "a" },
        { kind: "repo/sub", id: "a", label: "a" },
        { kind: "repo", id: "", label: "a" },
        { kind: "repo", id: "a", label: "" },
        { kind: "repo", id: "x".repeat(257), label: "a" },
        { kind: "repo", id: "a", label: "a", meta: { k: "v".repeat(257) } },
      ]) {
        expect(GrantedResourceSchema.safeParse(bad).success).toBe(false);
      }

      expect(
        ApiResourceRequestSchema.parse({
          kind: "repo",
          multiple: true,
          label: "Choose repositories",
          required: true,
        }),
      ).toEqual({
        kind: "repo",
        multiple: true,
        label: "Choose repositories",
        required: true,
      });
      expect(ApiResourceRequestSchema.safeParse({ kind: "" }).success).toBe(false);
      expect(ApiResourceRequestSchema.safeParse({ kind: "repo", label: "x".repeat(81) }).success).toBe(false);

      expect(
        ApiAccessRequestOptionsSchema.parse({
          reason: "Sync pull requests for this project.",
          resource: { kind: "repo", multiple: false, required: true },
        }),
      ).toEqual({
        reason: "Sync pull requests for this project.",
        resource: { kind: "repo", multiple: false, required: true },
      });
      expect(ApiAccessRequestOptionsSchema.safeParse({ reason: "x".repeat(241) }).success).toBe(false);

      for (const state of PAGE_API_GRANT_STATES) {
        expect(PageApiGrantStateSchema.parse(state)).toBe(state);
      }

      // PageApiStatus supports optional sub-account resource grant fields while staying backwards compatible.
      const legacyStatus: PageApiStatus = {
        id: "github",
        provider: "github",
        name: "GitHub",
        hosts: ["api.github.com"],
        auth: "connection",
        tokens: "viewer",
        connected: true,
        connectUrl: null,
      };
      const extendedStatus: PageApiStatus = {
        ...legacyStatus,
        connectionName: "github",
        grantState: "needs_resource",
        resources: [resource],
        availableResourceTypes: ["repo"],
      };
      expect(extendedStatus.grantState).toBe("needs_resource");
      expect(extendedStatus.availableResourceTypes).toEqual(["repo"]);
    });

    it("validates shared shell/server request schemas, response types, and API IDs", () => {
      const repo: GrantedResource = {
        kind: "repo",
        id: "semistrict/flamingo",
        label: "semistrict/flamingo",
      };

      // ApiApproveBodySchema
      const approveBody: ApiApproveBody = ApiApproveBodySchema.parse({
        automation: true,
        resources: [repo],
      });
      expect(approveBody).toEqual({ automation: true, resources: [repo] });
      expect(ApiApproveBodySchema.parse({})).toEqual({});
      expect(ApiApproveBodySchema.safeParse({ extra: true }).success).toBe(false);
      expect(
        ApiApproveBodySchema.safeParse({
          resources: Array.from({ length: 51 }, (_, i) => ({
            kind: "repo",
            id: `org/repo-${i}`,
            label: `org/repo-${i}`,
          })),
        }).success,
      ).toBe(false);

      // ApiResourcesPutBodySchema — must reject empty [] without explicit clear: true
      expect(ApiResourcesPutBodySchema.parse({ resources: [repo] })).toEqual({ resources: [repo] });
      expect(ApiResourcesPutBodySchema.parse({ kind: "repo", resources: [repo] })).toEqual({
        kind: "repo",
        resources: [repo],
      });
      expect(ApiResourcesPutBodySchema.parse({ kind: "repo", clear: true })).toEqual({
        kind: "repo",
        clear: true,
      });
      for (const badPut of [
        { resources: [] },
        { kind: "repo", resources: [] },
        { clear: true },
        { kind: "repo", clear: false },
        { kind: "repo", clear: true, resources: [repo] },
        { kind: "", clear: true },
        { kind: "repo", resources: [repo], extra: 1 },
        {
          kind: "repo",
          resources: Array.from({ length: 51 }, (_, i) => ({
            kind: "repo",
            id: `org/repo-${i}`,
            label: `org/repo-${i}`,
          })),
        },
      ]) {
        expect(ApiResourcesPutBodySchema.safeParse(badPut).success, JSON.stringify(badPut)).toBe(false);
      }

      // ApiRequestAdminBodySchema
      const reqAdmin: ApiRequestAdminBody = ApiRequestAdminBodySchema.parse({
        reason: "Need repository access for PR dashboard",
      });
      expect(reqAdmin.reason).toBe("Need repository access for PR dashboard");
      expect(ApiRequestAdminBodySchema.parse({})).toEqual({});
      expect(ApiRequestAdminBodySchema.safeParse({ reason: "x".repeat(241) }).success).toBe(false);
      expect(ApiRequestAdminBodySchema.safeParse({ reason: "ok", extra: 1 }).success).toBe(false);

      // Shared response interfaces include enforced metadata (M1 / L3)
      const typeInfo: ApiAccessResourceTypeInfo = {
        kind: "channel",
        label: "Channel",
        pluralLabel: "Channels",
        description: "Select specific Slack channels for this workspace.",
        enforced: false,
      };
      const accessCtx: ApiAccessContext = {
        apiId: "slack",
        apiName: "Slack",
        provider: "slack",
        providerName: "Slack",
        hosts: ["slack.com"],
        auth: "connection",
        tokens: "viewer",
        connectionName: "slack",
        grantState: "ready",
        connected: true,
        connectUrl: null,
        canSetup: false,
        canApprove: false,
        canEditResources: true,
        setupUrl: "/settings/connections",
        databaseTitle: "Team Ops",
        requestedScopes: ["channels:read"],
        requestedAutomation: false,
        availableResourceTypes: [typeInfo],
        resources: [],
      };
      const discovery: ApiResourcesDiscoveryResponse = {
        kind: "channel",
        label: "Channel",
        pluralLabel: "Channels",
        enforced: false,
        items: [{ id: "C0123456789", label: "general" }],
        selected: [],
      };
      expect(accessCtx.availableResourceTypes[0]?.enforced).toBe(false);
      expect(discovery.enforced).toBe(false);

      // API_ID_RE & isValidApiId (L4)
      for (const goodId of ["github", "gh-1_v2", "api.v2", "A123"]) {
        expect(API_ID_RE.test(goodId)).toBe(true);
        expect(isValidApiId(goodId)).toBe(true);
      }
      for (const badId of [
        "",
        ".",
        "..",
        "../x",
        "a/b",
        "a\\b",
        "a..b",
        "api name",
        "api\nname",
        "api?x=1",
        "x".repeat(129),
      ]) {
        expect(isValidApiId(badId), `expected '${badId}' to be rejected`).toBe(false);
      }
      expect(API_ID_RE.test(".")).toBe(false);
      expect(API_ID_RE.test("..")).toBe(false);
    });
  });

  describe("provider resource catalog", () => {
    it("declares curated resource types on github, cloudflare, aws, google-workspace, and slack", () => {
      expect(findProviderResourceType("github", "repo")).toMatchObject({
        kind: "repo",
        label: "Repository",
        pluralLabel: "Repositories",
        enforced: true,
        pathTemplates: ["/repos/{id}", "/repos/{id}/*"],
      });

      expect(findProviderResourceType("cloudflare", "account")).toMatchObject({
        kind: "account",
        enforced: true,
        pathTemplates: ["/client/v4/accounts/{id}", "/client/v4/accounts/{id}/*"],
        discovery: { itemsPath: "result", idField: "id", labelField: "name" },
      });
      expect(findProviderResourceType("cloudflare", "zone")).toMatchObject({
        kind: "zone",
        enforced: true,
        discovery: { itemsPath: "result", idField: "id", labelField: "name", subtitleField: "status" },
      });
      expect(findProviderResourceType("cloudflare", "worker")).toMatchObject({
        kind: "worker",
        label: "Worker",
        pluralLabel: "Workers",
        enforced: true,
        appliesTo: {
          hosts: ["api.cloudflare.com"],
          pathPattern: "^/client/v4/accounts/[^/]+/workers/(scripts|services|workers)/",
        },
        pathTemplates: [
          "/client/v4/accounts/{parent}/workers/scripts/{leaf}",
          "/client/v4/accounts/{parent}/workers/scripts/{leaf}/*",
          "/client/v4/accounts/{parent}/workers/services/{leaf}",
          "/client/v4/accounts/{parent}/workers/services/{leaf}/*",
          "/client/v4/accounts/{parent}/workers/workers/{leaf}",
          "/client/v4/accounts/{parent}/workers/workers/{leaf}/*",
        ],
        discovery: {
          method: "GET",
          url: "https://api.cloudflare.com/client/v4/accounts/{parent}/workers/scripts",
          itemsPath: "result",
          idField: "id",
          labelField: "id",
          parentKind: "account",
          scopeIdToParent: true,
        },
      });
      expect(findProviderResourceType("cloudflare", "d1")).toMatchObject({
        kind: "d1",
        label: "D1 Database",
        pluralLabel: "D1 Databases",
        enforced: true,
        appliesTo: {
          hosts: ["api.cloudflare.com"],
          pathPattern: "^/client/v4/accounts/[^/]+/d1/database/",
        },
        pathTemplates: [
          "/client/v4/accounts/*/d1/database/{id}",
          "/client/v4/accounts/*/d1/database/{id}/*",
        ],
        discovery: {
          method: "GET",
          url: "https://api.cloudflare.com/client/v4/accounts/{parent}/d1/database",
          itemsPath: "result",
          idField: "uuid",
          labelField: "name",
          subtitleField: "uuid",
          parentKind: "account",
        },
      });
      expect(findProviderResourceType("cloudflare", "r2_bucket")).toMatchObject({
        kind: "r2_bucket",
        label: "R2 Bucket",
        pluralLabel: "R2 Buckets",
        enforced: true,
        appliesTo: {
          hosts: ["api.cloudflare.com"],
          pathPattern: "^/client/v4/accounts/[^/]+/r2/buckets/",
        },
        pathTemplates: [
          "/client/v4/accounts/{parent}/r2/buckets/{leaf}",
          "/client/v4/accounts/{parent}/r2/buckets/{leaf}/*",
        ],
        discovery: {
          method: "GET",
          url: "https://api.cloudflare.com/client/v4/accounts/{parent}/r2/buckets",
          itemsPath: "result.buckets",
          idField: "name",
          labelField: "name",
          parentKind: "account",
          scopeIdToParent: true,
        },
      });
      expect(findProviderResourceType("linear", "team")).toMatchObject({
        kind: "team",
        label: "Linear Team",
        pluralLabel: "Linear Teams",
        enforced: false,
        discovery: {
          method: "POST",
          url: "https://api.linear.app/graphql",
          body: JSON.stringify({ query: "{ teams { nodes { id name key } } }" }),
          headers: { "Content-Type": "application/json" },
          itemsPath: "data.teams.nodes",
          idField: "id",
          labelField: "name",
          subtitleField: "key",
        },
      });
      const notionDb = findProviderResourceType("notion", "database");
      expect(notionDb).toMatchObject({
        kind: "database",
        label: "Notion Database",
        pluralLabel: "Notion Databases",
        enforced: true,
        idNormalize: "strip-hyphens",
        appliesTo: { hosts: ["api.notion.com"], pathPrefixes: ["/v1/databases/"] },
        pathTemplates: ["/v1/databases/{id}", "/v1/databases/{id}/*"],
        discovery: {
          method: "POST",
          url: "https://api.notion.com/v1/search",
          body: JSON.stringify({ filter: { value: "database", property: "object" }, page_size: 50 }),
          headers: { "Content-Type": "application/json", "Notion-Version": "2022-06-28" },
          itemsPath: "results",
          idField: "id",
          labelField: "title.0.plain_text",
          subtitleField: "url",
        },
      });
      expect(notionDb?.description).toContain("/v1/databases/*");
      expect(notionDb?.description).toContain("connection scopes");

      const awsRegion = findProviderResourceType("aws", "region");
      expect(awsRegion?.enforced).toBe(true);
      expect(awsRegion?.discovery.staticOptions?.map((o) => o.id)).toEqual([
        "us-east-1",
        "us-east-2",
        "us-west-2",
        "eu-west-1",
        "eu-central-1",
        "af-south-1",
        "ap-southeast-1",
        "ap-northeast-1",
      ]);

      const awsBucket = findProviderResourceType("aws", "s3_bucket");
      expect(awsBucket).toMatchObject({
        kind: "s3_bucket",
        enforced: true,
        discovery: { format: "xml", xmlItemTag: "Bucket", idField: "Name", labelField: "Name" },
      });
      expect(awsBucket?.disallowPattern).toBeTruthy();
      expect(awsBucket?.appliesTo?.hosts?.length).toBeGreaterThan(0);
      expect(awsBucket?.matchRules?.length).toBeGreaterThan(0);
      expect(awsBucket?.hostTemplates).toBeUndefined();
      expect(awsBucket?.pathTemplates).toBeUndefined();

      const googleCal = findProviderResourceType("google-workspace", "calendar");
      expect(googleCal).toMatchObject({
        kind: "calendar",
        enforced: true,
        appliesTo: { hosts: ["www.googleapis.com"], pathPrefixes: ["/calendar/v3/calendars/"] },
        pathTemplates: ["/calendar/v3/calendars/{encodedId}", "/calendar/v3/calendars/{encodedId}/*"],
        discovery: { itemsPath: "items", idField: "id", labelField: "summary", subtitleField: "timeZone" },
      });
      expect(googleCal?.pathTemplates).not.toContain("/mcp");
      expect(findProviderResourceType("google", "calendar")).toBe(googleCal);

      expect(findProviderResourceType("slack", "channel")).toMatchObject({
        kind: "channel",
        enforced: false,
        discovery: { itemsPath: "channels", idField: "id", labelField: "name" },
      });

      expect(findProviderResourceType("github", "nonexistent")).toBeNull();
      expect(findProviderResourceType("custom", "repo")).toBeNull();
      expect(findProviderById("github")?.resourceTypes?.map((r) => r.kind)).toEqual(["repo"]);
    });
  });

  describe("validateGrantedResource", () => {
    it("accepts valid provider resources", () => {
      expect(
        validateGrantedResource("github", {
          kind: "repo",
          id: "semistrict/flamingo",
          label: "semistrict/flamingo",
        }).id,
      ).toBe("semistrict/flamingo");

      expect(
        validateGrantedResource("cloudflare", {
          kind: "account",
          id: "0123456789abcdef0123456789abcdef",
          label: "Acme Corp",
        }).id,
      ).toBe("0123456789abcdef0123456789abcdef");

      expect(
        validateGrantedResource("cloudflare", {
          kind: "zone",
          id: "ABCDEF0123456789abcdef0123456789",
          label: "example.com",
        }).id,
      ).toBe("ABCDEF0123456789abcdef0123456789");

      expect(
        validateGrantedResource("aws", {
          kind: "region",
          id: "eu-west-1",
          label: "Europe (Ireland)",
        }).id,
      ).toBe("eu-west-1");

      expect(
        validateGrantedResource("aws", {
          kind: "s3_bucket",
          id: "my.prod-bucket-01",
          label: "my.prod-bucket-01",
        }).id,
      ).toBe("my.prod-bucket-01");

      expect(
        validateGrantedResource("google", {
          kind: "calendar",
          id: "team.eng+alerts@example.com",
          label: "Engineering",
        }).id,
      ).toBe("team.eng+alerts@example.com");

      expect(
        validateGrantedResource("slack", {
          kind: "channel",
          id: "C0123456789",
          label: "engineering",
        }).id,
      ).toBe("C0123456789");

      expect(
        validateGrantedResource("cloudflare", {
          kind: "worker",
          id: "0123456789abcdef0123456789abcdef/api_gateway-v2",
          label: "api_gateway-v2",
        }).id,
      ).toBe("0123456789abcdef0123456789abcdef/api_gateway-v2");

      expect(
        validateGrantedResource("cloudflare", {
          kind: "d1",
          id: "11111111-2222-3333-4444-555555555555",
          label: "analytics-db",
        }).id,
      ).toBe("11111111-2222-3333-4444-555555555555");

      expect(
        validateGrantedResource("cloudflare", {
          kind: "r2_bucket",
          id: "0123456789abcdef0123456789abcdef/prod-assets-01",
          label: "prod-assets-01",
        }).id,
      ).toBe("0123456789abcdef0123456789abcdef/prod-assets-01");

      expect(
        validateGrantedResource("linear", {
          kind: "team",
          id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          label: "Engineering",
        }).id,
      ).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");

      expect(
        validateGrantedResource("notion", {
          kind: "database",
          id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
          label: "Roadmap",
        }).id,
      ).toBe("a1b2c3d4-e5f6-7890-abcd-ef1234567890");

      expect(
        validateGrantedResource("notion", {
          kind: "database",
          id: "a1b2c3d4e5f67890abcdef1234567890",
          label: "Roadmap",
        }).id,
      ).toBe("a1b2c3d4e5f67890abcdef1234567890");
    });

    it("rejects traversal, smuggling, control characters, and pattern mismatches", () => {
      const cases: Array<[Parameters<typeof validateGrantedResource>[0], GrantedResource]> = [
        // Unsupported kind
        ["github", { kind: "zone", id: "abc", label: "abc" }],
        ["custom", { kind: "repo", id: "a/b", label: "a/b" }],
        // GitHub traversal & bad repo format
        ["github", { kind: "repo", id: "../secret", label: "bad" }],
        ["github", { kind: "repo", id: "semistrict/..", label: "bad" }],
        ["github", { kind: "repo", id: "semistrict/.", label: "bad" }],
        ["github", { kind: "repo", id: "./flamingo", label: "bad" }],
        ["github", { kind: "repo", id: "semistrict/a..b", label: "bad" }],
        ["github", { kind: "repo", id: "semistrict/flamingo/extra", label: "bad" }],
        ["github", { kind: "repo", id: "semistrict/flamingo\n", label: "bad" }],
        ["github", { kind: "repo", id: "semistrict/flamingo?x=1", label: "bad" }],
        ["github", { kind: "repo", id: "semistrict/%2e%2e", label: "bad" }],
        ["github", { kind: "repo", id: "only-one-segment", label: "bad" }],
        // Cloudflare non-hex or wrong length
        ["cloudflare", { kind: "account", id: "short-id", label: "bad" }],
        ["cloudflare", { kind: "account", id: "g".repeat(32), label: "bad" }],
        ["cloudflare", { kind: "zone", id: "0123456789abcdef0123456789abcdef/..", label: "bad" }],
        // AWS invalid region & bucket
        ["aws", { kind: "region", id: "us-east-1/evil", label: "bad" }],
        ["aws", { kind: "region", id: "US-EAST-1", label: "bad" }],
        ["aws", { kind: "s3_bucket", id: "192.168.1.1", label: "bad" }],
        ["aws", { kind: "s3_bucket", id: "My-Upper-Bucket", label: "bad" }],
        ["aws", { kind: "s3_bucket", id: "bad..bucket", label: "bad" }],
        ["aws", { kind: "s3_bucket", id: "bad.-bucket", label: "bad" }],
        ["aws", { kind: "s3_bucket", id: "bad-.bucket", label: "bad" }],
        ["aws", { kind: "s3_bucket", id: "a/b", label: "bad" }],
        // Google calendar whitespace, slashes, query/hash, traversal
        ["google", { kind: "calendar", id: "a/b", label: "bad" }],
        ["google", { kind: "calendar", id: "a b@example.com", label: "bad" }],
        ["google", { kind: "calendar", id: "cal?foo=1", label: "bad" }],
        ["google", { kind: "calendar", id: "cal#frag", label: "bad" }],
        ["google", { kind: "calendar", id: "..", label: "bad" }],
        ["google", { kind: "calendar", id: "cal\x00evil", label: "bad" }],
        // Slack invalid channel ID
        ["slack", { kind: "channel", id: "X123456789", label: "bad" }],
        ["slack", { kind: "channel", id: "C123", label: "bad" }],
        // Cloudflare worker, d1, r2_bucket invalid IDs (worker and r2_bucket require <32-hex-account>/<name>)
        ["cloudflare", { kind: "worker", id: "api-worker", label: "bad" }],
        ["cloudflare", { kind: "worker", id: "short/api-worker", label: "bad" }],
        ["cloudflare", { kind: "worker", id: "0123456789abcdef0123456789abcdef/UpperCase", label: "bad" }],
        ["cloudflare", { kind: "worker", id: "0123456789abcdef0123456789abcdef/-leading-dash", label: "bad" }],
        ["cloudflare", { kind: "worker", id: "0123456789abcdef0123456789abcdef/worker/extra", label: "bad" }],
        ["cloudflare", { kind: "worker", id: `0123456789abcdef0123456789abcdef/${"a".repeat(64)}`, label: "bad" }],
        ["cloudflare", { kind: "d1", id: "not-a-uuid", label: "bad" }],
        ["cloudflare", { kind: "d1", id: "11111111-2222-3333-4444-555555555555/..", label: "bad" }],
        ["cloudflare", { kind: "r2_bucket", id: "prod-assets", label: "bad" }],
        ["cloudflare", { kind: "r2_bucket", id: "short/prod-assets", label: "bad" }],
        ["cloudflare", { kind: "r2_bucket", id: "0123456789abcdef0123456789abcdef/ab", label: "bad" }],
        ["cloudflare", { kind: "r2_bucket", id: "0123456789abcdef0123456789abcdef/Upper-Bucket", label: "bad" }],
        ["cloudflare", { kind: "r2_bucket", id: "0123456789abcdef0123456789abcdef/bucket.with.dots", label: "bad" }],
        ["cloudflare", { kind: "r2_bucket", id: "0123456789abcdef0123456789abcdef/-bad-bucket", label: "bad" }],
        ["cloudflare", { kind: "r2_bucket", id: "0123456789abcdef0123456789abcdef/bad-bucket-", label: "bad" }],
        // Linear team invalid IDs
        ["linear", { kind: "team", id: "ENG", label: "bad" }],
        ["linear", { kind: "team", id: "gggggggg-bbbb-cccc-dddd-eeeeeeeeeeee", label: "bad" }],
        // Notion database invalid IDs
        ["notion", { kind: "database", id: "short-db", label: "bad" }],
        ["notion", { kind: "database", id: "-".repeat(36), label: "bad" }],
        ["notion", { kind: "database", id: "a1b2c3d4-e5f6-7890-abcd-ef123456789", label: "bad" }],
        ["notion", { kind: "database", id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890/..", label: "bad" }],
      ];

      for (const [providerId, resource] of cases) {
        expect(() => validateGrantedResource(providerId, resource)).toThrow(FlamingoError);
      }
    });
  });

  describe("checkGrantedResourceAccess", () => {
    it("allows requests when no resources are granted or only non-enforced resources are granted", () => {
      expect(
        checkGrantedResourceAccess({
          providerId: "github",
          resources: [],
          host: "api.github.com",
          pathname: "/user/repos",
        }),
      ).toEqual({ ok: true });

      expect(
        checkGrantedResourceAccess({
          providerId: "slack",
          resources: [{ kind: "channel", id: "C0123456789", label: "general" }],
          host: "slack.com",
          pathname: "/api/chat.postMessage",
        }),
      ).toEqual({ ok: true });
    });

    it("enforces GitHub repo boundaries, multi-repo union, and blocks traversal/smuggling", () => {
      const singleRepo: GrantedResource[] = [
        { kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" },
      ];

      for (const allowed of [
        "/repos/semistrict/flamingo",
        "/repos/semistrict/flamingo/",
        "/repos/semistrict/flamingo/pulls",
        "/repos/semistrict/flamingo/issues/42/comments",
        "/repos/semistrict/flamingo/contents/docs/my%20file.md",
      ]) {
        expect(
          checkGrantedResourceAccess({
            providerId: "github",
            resources: singleRepo,
            host: "api.github.com",
            pathname: allowed,
          }),
        ).toEqual({ ok: true });
      }

      for (const blocked of [
        "/repos/semistrict/flamingo-secret",
        "/repos/semistrict/flamingo-secret/pulls",
        "/repos/semistrict/other",
        "/repos/other/flamingo",
        "/repos/semistrict",
        "/user/repos",
        "/graphql",
        "/repos/semistrict/flamingo/../other",
        "/repos/semistrict/flamingo/./pulls",
        "/repos/semistrict/flamingo/%2e%2e/other",
        "/repos/semistrict/flamingo/%2E%2E/other",
        "/repos/semistrict/flamingo%2f..%2fother",
        "/repos/semistrict/flamingo%2Fsecret/pulls",
        "/repos/semistrict/flamingo/%252e%252e/other",
        "/repos/semistrict/flamingo//pulls",
        "/repos/semistrict/flamingo\\..\\other",
        "/repos/semistrict/flamingo/pulls?state=open",
        "/repos/semistrict/flamingo/pulls#top",
        "/repos/semistrict/flamingo/%ZZ",
      ]) {
        const res = checkGrantedResourceAccess({
          providerId: "github",
          resources: singleRepo,
          host: "api.github.com",
          pathname: blocked,
        });
        expect(res.ok, `expected '${blocked}' to be blocked`).toBe(false);
      }

      const multiRepo: GrantedResource[] = [
        { kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" },
        { kind: "repo", id: "semistrict/bouncer", label: "semistrict/bouncer" },
      ];
      expect(
        checkGrantedResourceAccess({
          providerId: "github",
          resources: multiRepo,
          host: "api.github.com",
          pathname: "/repos/semistrict/bouncer/pulls",
        }),
      ).toEqual({ ok: true });
      expect(
        checkGrantedResourceAccess({
          providerId: "github",
          resources: multiRepo,
          host: "api.github.com",
          pathname: "/repos/semistrict/private/pulls",
        }).ok,
      ).toBe(false);
    });

    it("enforces Cloudflare account and zone grants, blocks GraphQL under account grants, and supports combined grants", () => {
      const accA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const accB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      const zone1 = "11111111111111111111111111111111";
      const zone2 = "22222222222222222222222222222222";

      const accountOnly: GrantedResource[] = [{ kind: "account", id: accA, label: "Account A" }];
      for (const path of [
        `/client/v4/accounts/${accA}`,
        `/client/v4/accounts/${accA}/workers/scripts`,
        `/client/v4/accounts/${accA}/d1/database/db1/query`,
      ]) {
        expect(
          checkGrantedResourceAccess({
            providerId: "cloudflare",
            resources: accountOnly,
            host: "api.cloudflare.com",
            pathname: path,
          }),
        ).toEqual({ ok: true });
      }
      for (const path of [
        `/client/v4/accounts/${accB}/workers/scripts`,
        `/client/v4/accounts/${accA}extra/workers`,
        "/client/v4/accounts",
        `/client/v4/zones/${zone1}/dns_records`,
        "/client/v4/graphql",
        "/client/v4/graphql/extra",
      ]) {
        expect(
          checkGrantedResourceAccess({
            providerId: "cloudflare",
            resources: accountOnly,
            host: "api.cloudflare.com",
            pathname: path,
          }).ok,
          `expected '${path}' to be blocked`,
        ).toBe(false);
      }

      const zoneOnly: GrantedResource[] = [{ kind: "zone", id: zone1, label: "example.com" }];
      expect(
        checkGrantedResourceAccess({
          providerId: "cloudflare",
          resources: zoneOnly,
          host: "api.cloudflare.com",
          pathname: `/client/v4/zones/${zone1}/dns_records`,
        }),
      ).toEqual({ ok: true });
      expect(
        checkGrantedResourceAccess({
          providerId: "cloudflare",
          resources: zoneOnly,
          host: "api.cloudflare.com",
          pathname: `/client/v4/zones/${zone2}/dns_records`,
        }).ok,
      ).toBe(false);
      expect(
        checkGrantedResourceAccess({
          providerId: "cloudflare",
          resources: zoneOnly,
          host: "api.cloudflare.com",
          pathname: `/client/v4/accounts/${accA}/workers/scripts`,
        }).ok,
      ).toBe(false);

      // Combined account + zone grants allow both granted scopes while rejecting all others
      const combined: GrantedResource[] = [
        { kind: "account", id: accA, label: "Account A" },
        { kind: "zone", id: zone1, label: "example.com" },
      ];
      expect(
        checkGrantedResourceAccess({
          providerId: "cloudflare",
          resources: combined,
          host: "api.cloudflare.com",
          pathname: `/client/v4/accounts/${accA}/workers/scripts`,
        }),
      ).toEqual({ ok: true });
      expect(
        checkGrantedResourceAccess({
          providerId: "cloudflare",
          resources: combined,
          host: "api.cloudflare.com",
          pathname: `/client/v4/zones/${zone1}/dns_records`,
        }),
      ).toEqual({ ok: true });
      for (const path of [
        `/client/v4/accounts/${accB}/workers/scripts`,
        `/client/v4/zones/${zone2}/dns_records`,
        "/client/v4/user",
        "/client/v4/accounts",
        "/client/v4/zones",
      ]) {
        expect(
          checkGrantedResourceAccess({
            providerId: "cloudflare",
            resources: combined,
            host: "api.cloudflare.com",
            pathname: path,
          }).ok,
        ).toBe(false);
      }
    });

    it("enforces AWS region and S3 bucket boundaries (path-style and virtual-hosted) without blocking non-S3 hosts", () => {
      const bucketOnly: GrantedResource[] = [
        { kind: "s3_bucket", id: "logs-prod", label: "logs-prod" },
      ];

      // S3 path-style & virtual-hosted allowed for granted bucket
      for (const [host, pathname] of [
        ["s3.us-east-1.amazonaws.com", "/logs-prod"],
        ["s3.us-east-1.amazonaws.com", "/logs-prod/"],
        ["s3.us-east-1.amazonaws.com", "/logs-prod/2026/app.log"],
        ["s3.amazonaws.com", "/logs-prod/object.json"],
        ["logs-prod.s3.us-east-1.amazonaws.com", "/"],
        ["logs-prod.s3.us-east-1.amazonaws.com", "/2026/app.log"],
        ["logs-prod.s3.amazonaws.com", "/2026/app.log"],
        ["logs-prod.s3.dualstack.eu-west-1.amazonaws.com", "/2026/app.log"],
        // Non-S3 AWS services are NOT blocked by s3_bucket
        ["monitoring.us-east-1.amazonaws.com", "/"],
        ["ce.us-east-1.amazonaws.com", "/"],
        ["lambda.us-east-1.amazonaws.com", "/2015-03-31/functions"],
        ["ec2.us-east-1.amazonaws.com", "/"],
      ] as const) {
        expect(
          checkGrantedResourceAccess({
            providerId: "aws",
            resources: bucketOnly,
            host,
            pathname,
          }),
          `expected ${host}${pathname} to be allowed`,
        ).toEqual({ ok: true });
      }

      // S3 root listing, other buckets, prefix collisions, virtual-host mismatch, and traversal blocked
      for (const [host, pathname] of [
        ["s3.us-east-1.amazonaws.com", "/"],
        ["s3.amazonaws.com", "/"],
        ["s3.us-east-1.amazonaws.com", "/other-bucket"],
        ["s3.us-east-1.amazonaws.com", "/other-bucket/secret.txt"],
        ["s3.us-east-1.amazonaws.com", "/logs-prod-secret/a"],
        ["s3.us-east-1.amazonaws.com", "/logs-prod/../other-bucket/a"],
        ["s3.us-east-1.amazonaws.com", "/logs-prod/%2e%2e/other-bucket/a"],
        ["other-bucket.s3.us-east-1.amazonaws.com", "/"],
        ["other-bucket.s3.us-east-1.amazonaws.com", "/logs-prod/a"],
        ["other.dotted.bucket.s3.us-east-1.amazonaws.com", "/a"],
        ["s3.other-bucket.s3.us-east-1.amazonaws.com", "/logs-prod/secret"],
        ["other-bucket.s3-us-east-1.amazonaws.com", "/a"],
        ["logs-prod-2.s3.amazonaws.com", "/a"],
        ["ab.s3.us-east-1.amazonaws.com", "/a"],
      ] as const) {
        expect(
          checkGrantedResourceAccess({
            providerId: "aws",
            resources: bucketOnly,
            host,
            pathname,
          }).ok,
          `expected ${host}${pathname} to be blocked`,
        ).toBe(false);
      }

      // Dotted S3 bucket names work in both virtual-hosted and path-style URLs
      const dottedBucket: GrantedResource[] = [
        { kind: "s3_bucket", id: "my.prod-bucket-01", label: "my.prod-bucket-01" },
      ];
      expect(
        checkGrantedResourceAccess({
          providerId: "aws",
          resources: dottedBucket,
          host: "my.prod-bucket-01.s3.us-east-1.amazonaws.com",
          pathname: "/reports/q1.csv",
        }),
      ).toEqual({ ok: true });
      expect(
        checkGrantedResourceAccess({
          providerId: "aws",
          resources: dottedBucket,
          host: "s3.us-east-1.amazonaws.com",
          pathname: "/my.prod-bucket-01/reports/q1.csv",
        }),
      ).toEqual({ ok: true });
      expect(
        checkGrantedResourceAccess({
          providerId: "aws",
          resources: dottedBucket,
          host: "evil.my.prod-bucket-01.s3.us-east-1.amazonaws.com",
          pathname: "/reports/q1.csv",
        }).ok,
      ).toBe(false);

      // Combined region + s3_bucket intersection
      const regionAndBucket: GrantedResource[] = [
        { kind: "region", id: "us-east-1", label: "US East (N. Virginia)" },
        { kind: "s3_bucket", id: "logs-prod", label: "logs-prod" },
      ];

      for (const [host, pathname] of [
        ["s3.us-east-1.amazonaws.com", "/logs-prod/a.json"],
        ["logs-prod.s3.us-east-1.amazonaws.com", "/a.json"],
        ["monitoring.us-east-1.amazonaws.com", "/"],
        ["ce.us-east-1.amazonaws.com", "/"],
        ["sts.amazonaws.com", "/"],
        ["sts.us-east-1.amazonaws.com", "/"],
      ] as const) {
        expect(
          checkGrantedResourceAccess({
            providerId: "aws",
            resources: regionAndBucket,
            host,
            pathname,
          }),
          `expected ${host}${pathname} to be allowed`,
        ).toEqual({ ok: true });
      }

      for (const [host, pathname] of [
        // Wrong region, right bucket
        ["s3.eu-west-1.amazonaws.com", "/logs-prod/a.json"],
        ["logs-prod.s3.eu-west-1.amazonaws.com", "/a.json"],
        // Right region, wrong bucket / root
        ["s3.us-east-1.amazonaws.com", "/"],
        ["s3.us-east-1.amazonaws.com", "/other-bucket/a.json"],
        ["other-bucket.s3.us-east-1.amazonaws.com", "/a.json"],
        // Wrong region, non-S3 service
        ["monitoring.eu-west-1.amazonaws.com", "/"],
        ["lambda.ap-northeast-1.amazonaws.com", "/2015-03-31/functions"],
        // Spoofed hostname boundaries
        ["evil-us-east-1.amazonaws.com", "/"],
        ["s3.us-east-1.amazonaws.com.evil.org", "/logs-prod/a.json"],
      ] as const) {
        expect(
          checkGrantedResourceAccess({
            providerId: "aws",
            resources: regionAndBucket,
            host,
            pathname,
          }).ok,
          `expected ${host}${pathname} to be blocked`,
        ).toBe(false);
      }
    });

    it("enforces Google calendar grants without breaking Gmail, Drive/Docs/Sheets, or calendarList", () => {
      const calendars: GrantedResource[] = [
        { kind: "calendar", id: "team+ops@example.com", label: "Team Ops" },
      ];

      for (const providerId of ["google", "google-workspace"] as const) {
        for (const [host, allowed] of [
          ["www.googleapis.com", "/calendar/v3/calendars/team%2Bops%40example.com"],
          ["www.googleapis.com", "/calendar/v3/calendars/team%2bops%40example.com/events"],
          ["www.googleapis.com", "/calendar/v3/calendars/team+ops@example.com/events"],
          ["www.googleapis.com", "/calendar/v3/calendars/team+ops@example.com/events/evt_123"],
          // Unrelated Google Workspace APIs and calendarList must not be broken by calendar scoping
          ["www.googleapis.com", "/calendar/v3/users/me/calendarList"],
          ["www.googleapis.com", "/drive/v3/files"],
          ["gmail.googleapis.com", "/gmail/v1/users/me/messages"],
          ["docs.googleapis.com", "/v1/documents/doc_123"],
          ["sheets.googleapis.com", "/v4/spreadsheets/sheet_123"],
        ] as const) {
          expect(
            checkGrantedResourceAccess({
              providerId,
              resources: calendars,
              host,
              pathname: allowed,
            }),
            `expected ${providerId} ${host}${allowed} to be allowed`,
          ).toEqual({ ok: true });
        }

        for (const blocked of [
          "/calendar/v3/calendars/other%40example.com/events",
          "/calendar/v3/calendars/primary/events",
          "/calendar/v3/calendars/team%2Bops%40example.com.evil/events",
          "/calendar/v3/calendars/team%2Bops%40example.com%2F..%2Fother/events",
          "/calendar/v3/calendars/team+ops@example.com/../other/events",
          "/%63alendar/v3/calendars/other@example.com/events",
        ]) {
          expect(
            checkGrantedResourceAccess({
              providerId,
              resources: calendars,
              host: "www.googleapis.com",
              pathname: blocked,
            }).ok,
            `expected ${providerId} '${blocked}' to be blocked`,
          ).toBe(false);
        }
      }
    });

    it("enforces account-scoped Cloudflare worker (scripts/services/workers), d1, and r2_bucket boundaries (H1 & H2)", () => {
      const accA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const accB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      const zone1 = "11111111111111111111111111111111";
      const db1 = "11111111-2222-3333-4444-555555555555";
      const db2 = "99999999-8888-7777-6666-555555555555";

      // 1. Worker grant constrains /workers/{scripts,services,workers}/* paths AND binds to the granted account (H1 & H2)
      const workerOnly: GrantedResource[] = [{ kind: "worker", id: `${accA}/api`, label: "api" }];
      for (const allowed of [
        `/client/v4/accounts/${accA}/workers/scripts/api`,
        `/client/v4/accounts/${accA}/workers/scripts/api/settings`,
        `/client/v4/accounts/${accA}/workers/scripts/api/deployments`,
        `/client/v4/accounts/${accA}/workers/services/api`,
        `/client/v4/accounts/${accA}/workers/services/api/environments/production`,
        `/client/v4/accounts/${accA}/workers/workers/api`,
        `/client/v4/accounts/${accA}/workers/workers/api/versions`,
        // Unrelated Cloudflare sub-APIs remain unaffected
        `/client/v4/accounts/${accA}/workers/subdomain`,
        `/client/v4/accounts/${accA}/d1/database/${db1}/query`,
        `/client/v4/accounts/${accA}/r2/buckets/any-bucket`,
        `/client/v4/zones/${zone1}/dns_records`,
      ]) {
        expect(
          checkGrantedResourceAccess({
            providerId: "cloudflare",
            resources: workerOnly,
            host: "api.cloudflare.com",
            pathname: allowed,
          }),
          `expected worker path '${allowed}' to be allowed`,
        ).toEqual({ ok: true });
      }
      for (const blocked of [
        // H1: other workers across scripts, services, and workers endpoints
        `/client/v4/accounts/${accA}/workers/scripts/other`,
        `/client/v4/accounts/${accA}/workers/scripts/other/settings`,
        `/client/v4/accounts/${accA}/workers/scripts/api-2`,
        `/client/v4/accounts/${accA}/workers/services/other`,
        `/client/v4/accounts/${accA}/workers/services/other/environments/production`,
        `/client/v4/accounts/${accA}/workers/workers/other`,
        `/client/v4/accounts/${accA}/workers/workers/other/versions`,
        // H2: same worker name on a DIFFERENT account MUST be denied
        `/client/v4/accounts/${accB}/workers/scripts/api`,
        `/client/v4/accounts/${accB}/workers/scripts/api/settings`,
        `/client/v4/accounts/${accB}/workers/services/api`,
        `/client/v4/accounts/${accB}/workers/services/api/environments/production`,
        `/client/v4/accounts/${accB}/workers/workers/api`,
        // Collection root listing and traversal/smuggling
        `/client/v4/accounts/${accA}/workers/scripts/`,
        `/client/v4/accounts/${accA}/workers/services/`,
        `/client/v4/accounts/${accA}/workers/workers/`,
        `/client/v4/accounts/${accA}/workers/scripts/api/../other`,
        `/client/v4/accounts/${accA}/workers/scripts/api/%2e%2e/other`,
        `/client/v4/accounts/${accA}%2f${accB}/workers/scripts/api`,
        `/client/v4/accounts/../workers/scripts/api`,
        `/client/v4/accounts//workers/scripts/api`,
      ]) {
        expect(
          checkGrantedResourceAccess({
            providerId: "cloudflare",
            resources: workerOnly,
            host: "api.cloudflare.com",
            pathname: blocked,
          }).ok,
          `expected worker path '${blocked}' to be blocked`,
        ).toBe(false);
      }

      // Unscoped worker ID (missing parent/) fails closed
      expect(
        checkGrantedResourceAccess({
          providerId: "cloudflare",
          resources: [{ kind: "worker", id: "api", label: "api" }],
          host: "api.cloudflare.com",
          pathname: `/client/v4/accounts/${accA}/workers/scripts/api`,
        }).ok,
      ).toBe(false);

      // 2. D1 grant constrains only /d1/database/* paths (UUIDs are globally unique)
      const d1Only: GrantedResource[] = [{ kind: "d1", id: db1, label: "analytics" }];
      for (const allowed of [
        `/client/v4/accounts/${accA}/d1/database/${db1}`,
        `/client/v4/accounts/${accA}/d1/database/${db1}/query`,
        `/client/v4/accounts/${accA}/d1/database/${db1}/raw`,
        // Unrelated Cloudflare sub-APIs remain unaffected
        `/client/v4/accounts/${accA}/workers/scripts/api-worker`,
        `/client/v4/accounts/${accA}/r2/buckets/prod-assets`,
      ]) {
        expect(
          checkGrantedResourceAccess({
            providerId: "cloudflare",
            resources: d1Only,
            host: "api.cloudflare.com",
            pathname: allowed,
          }),
          `expected d1 path '${allowed}' to be allowed`,
        ).toEqual({ ok: true });
      }
      for (const blocked of [
        `/client/v4/accounts/${accA}/d1/database/${db2}`,
        `/client/v4/accounts/${accA}/d1/database/${db2}/query`,
        `/client/v4/accounts/${accA}/d1/database/${db1}extra/query`,
        `/client/v4/accounts/${accA}/d1/database/`,
        `/client/v4/accounts/${accA}/d1/database/extra/${db1}/query`,
        `/client/v4/accounts/${accA}/d1/database/${db1}/../${db2}/query`,
        `/client/v4/accounts/${accA}/d1/database/${db1}/%2e%2e/${db2}/query`,
        `/client/v4/accounts/${accA}%2fextra/d1/database/${db1}/query`,
      ]) {
        expect(
          checkGrantedResourceAccess({
            providerId: "cloudflare",
            resources: d1Only,
            host: "api.cloudflare.com",
            pathname: blocked,
          }).ok,
          `expected d1 path '${blocked}' to be blocked`,
        ).toBe(false);
      }

      // 3. R2 bucket grant constrains /r2/buckets/* paths AND binds to the granted account (H2)
      const r2Only: GrantedResource[] = [{ kind: "r2_bucket", id: `${accA}/logs`, label: "logs" }];
      for (const allowed of [
        `/client/v4/accounts/${accA}/r2/buckets/logs`,
        `/client/v4/accounts/${accA}/r2/buckets/logs/usage`,
        `/client/v4/accounts/${accA}/d1/database/${db1}/query`,
        `/client/v4/accounts/${accA}/workers/scripts/api-worker`,
      ]) {
        expect(
          checkGrantedResourceAccess({
            providerId: "cloudflare",
            resources: r2Only,
            host: "api.cloudflare.com",
            pathname: allowed,
          }),
          `expected r2 path '${allowed}' to be allowed`,
        ).toEqual({ ok: true });
      }
      for (const blocked of [
        // H2: same bucket name on a DIFFERENT account MUST be denied
        `/client/v4/accounts/${accB}/r2/buckets/logs`,
        `/client/v4/accounts/${accB}/r2/buckets/logs/usage`,
        `/client/v4/accounts/${accA}/r2/buckets/other-bucket`,
        `/client/v4/accounts/${accA}/r2/buckets/logs-backup/usage`,
        `/client/v4/accounts/${accA}/r2/buckets/`,
        `/client/v4/accounts/${accA}/r2/buckets/logs/../other-bucket`,
        `/client/v4/accounts/${accA}%2f${accB}/r2/buckets/logs`,
      ]) {
        expect(
          checkGrantedResourceAccess({
            providerId: "cloudflare",
            resources: r2Only,
            host: "api.cloudflare.com",
            pathname: blocked,
          }).ok,
          `expected r2 path '${blocked}' to be blocked`,
        ).toBe(false);
      }

      // Unscoped r2_bucket ID (missing parent/) fails closed
      expect(
        checkGrantedResourceAccess({
          providerId: "cloudflare",
          resources: [{ kind: "r2_bucket", id: "logs", label: "logs" }],
          host: "api.cloudflare.com",
          pathname: `/client/v4/accounts/${accA}/r2/buckets/logs`,
        }).ok,
      ).toBe(false);

      // 4. Combined account + d1 grant enforces BOTH constraints (intersection)
      const accountAndD1: GrantedResource[] = [
        { kind: "account", id: accA, label: "Account A" },
        { kind: "d1", id: db1, label: "analytics" },
      ];
      expect(
        checkGrantedResourceAccess({
          providerId: "cloudflare",
          resources: accountAndD1,
          host: "api.cloudflare.com",
          pathname: `/client/v4/accounts/${accA}/d1/database/${db1}/query`,
        }),
      ).toEqual({ ok: true });
      expect(
        checkGrantedResourceAccess({
          providerId: "cloudflare",
          resources: accountAndD1,
          host: "api.cloudflare.com",
          pathname: `/client/v4/accounts/${accA}/workers/scripts/api-worker`,
        }),
      ).toEqual({ ok: true });
      for (const blocked of [
        // Right account, wrong D1 database
        `/client/v4/accounts/${accA}/d1/database/${db2}/query`,
        // Wrong account, right D1 database
        `/client/v4/accounts/${accB}/d1/database/${db1}/query`,
        // Wrong account, unrelated sub-API
        `/client/v4/accounts/${accB}/workers/scripts/api-worker`,
        // Extra segment & encoded multi-segment smuggling under combined account + d1
        `/client/v4/accounts/${accA}/d1/database/extra/${db1}/query`,
        `/client/v4/accounts/${accA}%2f${accB}/d1/database/${db1}/query`,
        `/client/v4/accounts/${accA}/d1/database/${db1}/../${db2}/query`,
      ]) {
        expect(
          checkGrantedResourceAccess({
            providerId: "cloudflare",
            resources: accountAndD1,
            host: "api.cloudflare.com",
            pathname: blocked,
          }).ok,
          `expected combined account+d1 path '${blocked}' to be blocked`,
        ).toBe(false);
      }
    });

    it("treats Linear team grants as advisory (enforced: false) and enforces Notion database grants with UUID normalization", () => {
      // Linear team is advisory (GraphQL body variables) and must not block /graphql
      expect(
        checkGrantedResourceAccess({
          providerId: "linear",
          resources: [
            { kind: "team", id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", label: "Engineering", subtitle: "ENG" },
          ],
          host: "api.linear.app",
          pathname: "/graphql",
        }),
      ).toEqual({ ok: true });

      const dbHyphenated = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
      const dbCompact = "a1b2c3d4e5f67890abcdef1234567890";
      const otherHyphenated = "00000000-0000-0000-0000-000000000000";
      const otherCompact = "00000000000000000000000000000000";

      for (const grantedId of [dbHyphenated, dbCompact]) {
        const notionGrant: GrantedResource[] = [{ kind: "database", id: grantedId, label: "Roadmap" }];

        for (const allowed of [
          `/v1/databases/${dbHyphenated}`,
          `/v1/databases/${dbHyphenated}/query`,
          `/v1/databases/${dbCompact}`,
          `/v1/databases/${dbCompact}/query`,
          `/v1/databases/${dbHyphenated.toUpperCase()}/query`,
          `/v1/databases/${dbCompact.toUpperCase()}/query`,
          // Non-database Notion APIs are unaffected
          "/v1/pages/page-123",
          "/v1/blocks/block-123/children",
          "/v1/users/me",
        ]) {
          expect(
            checkGrantedResourceAccess({
              providerId: "notion",
              resources: notionGrant,
              host: "api.notion.com",
              pathname: allowed,
            }),
            `expected Notion path '${allowed}' to be allowed for grant '${grantedId}'`,
          ).toEqual({ ok: true });
        }

        for (const blocked of [
          `/v1/databases/${otherHyphenated}`,
          `/v1/databases/${otherHyphenated}/query`,
          `/v1/databases/${otherCompact}/query`,
          `/v1/databases/${dbHyphenated}-extra/query`,
          `/v1/databases/${dbCompact}00/query`,
          "/v1/databases/",
          `/v1/databases/${dbHyphenated}/../${otherHyphenated}/query`,
          `/v1/databases/${dbHyphenated}/%2e%2e/${otherHyphenated}/query`,
          `/v1/databases/a1b2c3d4--e5f6-7890-abcd-ef1234567890/query`,
        ]) {
          expect(
            checkGrantedResourceAccess({
              providerId: "notion",
              resources: notionGrant,
              host: "api.notion.com",
              pathname: blocked,
            }).ok,
            `expected Notion path '${blocked}' to be blocked for grant '${grantedId}'`,
          ).toBe(false);
        }
      }
    });

    it("fails closed on missing/unrecognized provider, unknown resource kinds, or malformed granted resource IDs", () => {
      const repo: GrantedResource[] = [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }];

      // Empty resources still allowed even when providerId is null/undefined
      expect(
        checkGrantedResourceAccess({
          providerId: null,
          resources: [],
          host: "api.example.com",
          pathname: "/v1/data",
        }),
      ).toEqual({ ok: true });
      expect(
        checkGrantedResourceAccess({
          providerId: undefined,
          resources: [],
          host: "api.example.com",
          pathname: "/v1/data",
        }),
      ).toEqual({ ok: true });

      // Non-empty resources with null/undefined/unknown provider MUST fail closed (L1)
      for (const providerId of [null, undefined, "not-a-provider" as unknown as null]) {
        const res = checkGrantedResourceAccess({
          providerId,
          resources: repo,
          host: "api.github.com",
          pathname: "/repos/semistrict/flamingo",
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.reason).toBe("Resource-scoped grants require a recognized provider.");
        }
      }

      expect(
        checkGrantedResourceAccess({
          providerId: "github",
          resources: [{ kind: "unknown_kind", id: "x", label: "x" }],
          host: "api.github.com",
          pathname: "/user",
        }).ok,
      ).toBe(false);

      expect(
        checkGrantedResourceAccess({
          providerId: "github",
          resources: [{ kind: "repo", id: "../evil", label: "evil" }],
          host: "api.github.com",
          pathname: "/repos/semistrict/flamingo",
        }).ok,
      ).toBe(false);
    });
  });

  describe("org ceiling intersection (narrowGrantedResources & isWithinOrgResources)", () => {
    const repoA: GrantedResource = { kind: "repo", id: "semistrict/flamingo", label: "flamingo" };
    const repoB: GrantedResource = { kind: "repo", id: "semistrict/bouncer", label: "bouncer" };
    const repoC: GrantedResource = { kind: "repo", id: "semistrict/secret", label: "secret" };
    const regionUs: GrantedResource = { kind: "region", id: "us-east-1", label: "US East" };
    const bucketA: GrantedResource = { kind: "s3_bucket", id: "logs-prod", label: "logs-prod" };
    const bucketB: GrantedResource = { kind: "s3_bucket", id: "logs-staging", label: "logs-staging" };

    it("intersects viewer selections within org ceilings and never widens", () => {
      // Valid narrowing within org ceiling
      expect(narrowGrantedResources([repoA, repoB], [repoB])).toEqual([repoB]);

      // Viewer tries to widen with repoC alongside repoB -> repoC is stripped
      expect(narrowGrantedResources([repoA, repoB], [repoB, repoC])).toEqual([repoB]);

      // Viewer supplies a completely disjoint list -> falls back to org ceiling, never empty
      expect(narrowGrantedResources([repoA, repoB], [repoC])).toEqual([repoA, repoB]);

      // Viewer has no selections for org-constrained kind -> keeps org ceiling
      expect(narrowGrantedResources([repoA, repoB], [])).toEqual([repoA, repoB]);

      // No org ceiling -> keeps viewer selections
      expect(narrowGrantedResources([], [repoA, repoB])).toEqual([repoA, repoB]);

      // Multi-kind: org constrains region, viewer constrains s3_bucket -> keeps both
      expect(narrowGrantedResources([regionUs], [bucketA])).toEqual([regionUs, bucketA]);

      // Multi-kind: org constrains region + s3_bucket, viewer sends disjoint bucket -> falls back to org bucket
      expect(narrowGrantedResources([regionUs, bucketA], [bucketB])).toEqual([regionUs, bucketA]);

      // Deduplicates duplicate IDs within the same kind
      expect(narrowGrantedResources([repoA, repoA, repoB], [repoB, repoB])).toEqual([repoB]);
    });

    it("checks candidate resources against org-level ceilings via isWithinOrgResources", () => {
      // No org ceiling -> anything allowed
      expect(isWithinOrgResources([], repoC)).toBe(true);

      // Org constrains repo to [repoA, repoB]
      expect(isWithinOrgResources([repoA, repoB], repoA)).toBe(true);
      expect(isWithinOrgResources([repoA, repoB], repoB)).toBe(true);
      expect(isWithinOrgResources([repoA, repoB], repoC)).toBe(false);

      // Org places no ceiling on s3_bucket -> bucketA is allowed even when regionUs is constrained
      expect(isWithinOrgResources([regionUs], bucketA)).toBe(true);
      expect(isWithinOrgResources([regionUs, bucketA], bucketA)).toBe(true);
      expect(isWithinOrgResources([regionUs, bucketA], bucketB)).toBe(false);
    });
  });
});
