import { describe, expect, it } from "vitest";
import {
  ApiAccessRequestOptionsSchema,
  ApiResourceRequestSchema,
  checkGrantedResourceAccess,
  findProviderById,
  findProviderResourceType,
  FlamingoError,
  GrantedResourceSchema,
  PAGE_API_GRANT_STATES,
  PageApiGrantStateSchema,
  validateGrantedResource,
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
        discovery: { itemsPath: "result", idField: "id", labelField: "name" },
      });
      expect(findProviderResourceType("cloudflare", "zone")).toMatchObject({
        kind: "zone",
        enforced: true,
        discovery: { itemsPath: "result", idField: "id", labelField: "name", subtitleField: "status" },
      });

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

      expect(findProviderResourceType("aws", "s3_bucket")).toMatchObject({
        kind: "s3_bucket",
        enforced: true,
        discovery: { format: "aws_s3_buckets_xml", idField: "Name", labelField: "Name" },
      });

      const googleCal = findProviderResourceType("google-workspace", "calendar");
      expect(googleCal).toMatchObject({
        kind: "calendar",
        enforced: true,
        discovery: { itemsPath: "items", idField: "id", labelField: "summary", subtitleField: "timeZone" },
      });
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

    it("enforces Cloudflare account and zone grants including GraphQL and combined grants", () => {
      const accA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const accB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      const zone1 = "11111111111111111111111111111111";
      const zone2 = "22222222222222222222222222222222";

      const accountOnly: GrantedResource[] = [{ kind: "account", id: accA, label: "Account A" }];
      for (const path of [
        `/client/v4/accounts/${accA}`,
        `/client/v4/accounts/${accA}/workers/scripts`,
        `/client/v4/accounts/${accA}/d1/database/db1/query`,
        "/client/v4/graphql",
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
        "/client/v4/graphql/extra",
      ]) {
        expect(
          checkGrantedResourceAccess({
            providerId: "cloudflare",
            resources: accountOnly,
            host: "api.cloudflare.com",
            pathname: path,
          }).ok,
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

    it("enforces Google calendar grants with URL-encoded and unencoded email IDs", () => {
      const calendars: GrantedResource[] = [
        { kind: "calendar", id: "team+ops@example.com", label: "Team Ops" },
      ];

      for (const providerId of ["google", "google-workspace"] as const) {
        for (const allowed of [
          "/calendar/v3/calendars/team%2Bops%40example.com",
          "/calendar/v3/calendars/team%2bops%40example.com/events",
          "/calendar/v3/calendars/team+ops@example.com/events",
          "/calendar/v3/calendars/team+ops@example.com/events/evt_123",
          "/mcp",
        ]) {
          expect(
            checkGrantedResourceAccess({
              providerId,
              resources: calendars,
              host: "www.googleapis.com",
              pathname: allowed,
            }),
            `expected ${providerId} '${allowed}' to be allowed`,
          ).toEqual({ ok: true });
        }

        for (const blocked of [
          "/calendar/v3/calendars/other%40example.com/events",
          "/calendar/v3/calendars/primary/events",
          "/calendar/v3/calendars/team%2Bops%40example.com.evil/events",
          "/calendar/v3/calendars/team%2Bops%40example.com%2F..%2Fother/events",
          "/calendar/v3/calendars/team+ops@example.com/../other/events",
          "/calendar/v3/users/me/calendarList",
          "/mcp/other",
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

    it("fails closed on unknown resource kinds or malformed granted resource IDs", () => {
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
});
