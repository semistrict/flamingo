import { describe, expect, it } from "vitest";
import {
  checkGrantedResourceAccess,
  CustomResourceTypeSchema,
  isSafeCustomResourceIdPattern,
  mergeApiAvailableResourceTypes,
  type CustomResourceType,
  type GrantedResource,
} from "./index.ts";

describe("mergeApiAvailableResourceTypes", () => {
  it("merges catalog and custom resource types with catalog precedence", () => {
    const custom: CustomResourceType[] = [
      {
        kind: "repo",
        label: "Overridden Repo",
        description: "Must not override catalog repo",
      },
      {
        kind: "team",
        label: "Team",
        description: "Advisory team selection.",
      },
      {
        kind: "environment",
        label: "Environment",
        pluralLabel: "Environments",
      },
    ];

    const merged = mergeApiAvailableResourceTypes("github", custom);
    expect(merged.map((t) => t.kind)).toEqual(["repo", "team", "environment"]);
    expect(merged[0]).toMatchObject({
      kind: "repo",
      label: "Repository",
      pluralLabel: "Repositories",
      enforced: true,
    });
    expect(merged[1]).toEqual({
      kind: "team",
      label: "Team",
      pluralLabel: "Teams",
      description: "Advisory team selection.",
      enforced: false,
    });
    expect(merged[2]).toEqual({
      kind: "environment",
      label: "Environment",
      pluralLabel: "Environments",
      description: "",
      enforced: false,
    });
  });

  it("handles null/undefined providers and deduplicates duplicate custom kinds", () => {
    const custom: CustomResourceType[] = [
      { kind: "service", label: "Service" },
      { kind: "service", label: "Duplicate Service" },
    ];

    expect(mergeApiAvailableResourceTypes(null, custom)).toEqual([
      {
        kind: "service",
        label: "Service",
        pluralLabel: "Services",
        description: "",
        enforced: false,
      },
    ]);
    expect(mergeApiAvailableResourceTypes(undefined, [])).toEqual([]);
  });

  it("preserves enforced: false on advisory catalog resource types", () => {
    const merged = mergeApiAvailableResourceTypes("slack", [{ kind: "workflow", label: "Workflow" }]);
    expect(merged).toEqual([
      expect.objectContaining({ kind: "channel", enforced: false }),
      {
        kind: "workflow",
        label: "Workflow",
        pluralLabel: "Workflows",
        description: "",
        enforced: false,
      },
    ]);
  });
});

describe("checkGrantedResourceAccess with customResourceTypes", () => {
  it("allows calls when only declared custom resource kinds are granted (null provider or catalog provider)", () => {
    const customTypes: CustomResourceType[] = [
      { kind: "lambda_function", label: "Lambda Function" },
      { kind: "service", label: "Service" },
    ];

    // Custom (non-catalog) API with providerId: null
    expect(
      checkGrantedResourceAccess({
        providerId: null,
        resources: [{ kind: "service", id: "svc-billing", label: "Billing" }],
        host: "api.ops-demo.example",
        pathname: "/v1/services/svc-billing/status",
        customResourceTypes: customTypes,
      }),
    ).toEqual({ ok: true });

    // Catalog AWS API with custom lambda_function resource
    expect(
      checkGrantedResourceAccess({
        providerId: "aws",
        resources: [{ kind: "lambda_function", id: "checkout-authorizer", label: "checkout-authorizer" }],
        host: "lambda.us-east-1.amazonaws.com",
        pathname: "/2015-03-31/functions/checkout-authorizer",
        customResourceTypes: customTypes,
      }),
    ).toEqual({ ok: true });

    // Catalog GitHub API with custom team resource
    expect(
      checkGrantedResourceAccess({
        providerId: "github",
        resources: [{ kind: "team", id: "platform", label: "Platform" }],
        host: "api.github.com",
        pathname: "/orgs/acme/teams/platform",
        customResourceTypes: [{ kind: "team", label: "Team" }],
      }),
    ).toEqual({ ok: true });
  });

  it("still strictly enforces catalog resource kinds when coexisting with custom kinds", () => {
    const resources: GrantedResource[] = [
      { kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" },
      { kind: "team", id: "platform", label: "Platform" },
    ];
    const customResourceTypes: CustomResourceType[] = [{ kind: "team", label: "Team" }];

    // Granted repo + custom team -> allowed
    expect(
      checkGrantedResourceAccess({
        providerId: "github",
        resources,
        host: "api.github.com",
        pathname: "/repos/semistrict/flamingo/pulls",
        customResourceTypes,
      }),
    ).toEqual({ ok: true });

    // Different repo + custom team -> still rejected by catalog repo enforcement
    const denied = checkGrantedResourceAccess({
      providerId: "github",
      resources,
      host: "api.github.com",
      pathname: "/repos/semistrict/other-repo/pulls",
      customResourceTypes,
    });
    expect(denied.ok).toBe(false);

    // AWS region (enforced catalog) + custom lambda_function (advisory)
    const awsResources: GrantedResource[] = [
      { kind: "region", id: "us-east-1", label: "US East" },
      { kind: "lambda_function", id: "checkout-authorizer", label: "checkout-authorizer" },
    ];
    const awsCustom: CustomResourceType[] = [{ kind: "lambda_function", label: "Lambda Function" }];
    expect(
      checkGrantedResourceAccess({
        providerId: "aws",
        resources: awsResources,
        host: "lambda.us-east-1.amazonaws.com",
        pathname: "/2015-03-31/functions/checkout-authorizer",
        customResourceTypes: awsCustom,
      }),
    ).toEqual({ ok: true });
    expect(
      checkGrantedResourceAccess({
        providerId: "aws",
        resources: awsResources,
        host: "lambda.eu-west-1.amazonaws.com",
        pathname: "/2015-03-31/functions/checkout-authorizer",
        customResourceTypes: awsCustom,
      }).ok,
    ).toBe(false);
  });

  it("never allows a custom resource type to disarm an enforced catalog kind of the same name", () => {
    const res = checkGrantedResourceAccess({
      providerId: "github",
      resources: [{ kind: "repo", id: "semistrict/flamingo", label: "semistrict/flamingo" }],
      host: "api.github.com",
      pathname: "/repos/semistrict/other-repo/pulls",
      customResourceTypes: [{ kind: "repo", label: "Shadow Repo" }],
    });
    expect(res.ok).toBe(false);
  });

  it("fails closed for undeclared unknown resource kinds", () => {
    // Null provider with undeclared kind
    const noProviderRes = checkGrantedResourceAccess({
      providerId: null,
      resources: [{ kind: "undeclared", id: "x", label: "x" }],
      host: "api.ops-demo.example",
      pathname: "/v1/items",
      customResourceTypes: [{ kind: "service", label: "Service" }],
    });
    expect(noProviderRes.ok).toBe(false);
    if (!noProviderRes.ok) {
      expect(noProviderRes.reason).toBe("Resource-scoped grants require a recognized provider.");
    }

    // Catalog provider with undeclared kind
    const ghRes = checkGrantedResourceAccess({
      providerId: "github",
      resources: [{ kind: "undeclared", id: "x", label: "x" }],
      host: "api.github.com",
      pathname: "/user",
      customResourceTypes: [{ kind: "team", label: "Team" }],
    });
    expect(ghRes.ok).toBe(false);
    if (!ghRes.ok) {
      expect(ghRes.reason).toContain("Unsupported resource kind 'undeclared'");
    }
  });
});

describe("CustomResourceTypeSchema.idPattern ReDoS guard", () => {
  it("accepts safe ID validation patterns", () => {
    const validPatterns = [
      "^[a-zA-Z0-9_-]{1,64}$",
      "^svc-[a-z0-9-]+$",
      "^i-[a-f0-9]{8,17}$",
      "^(?:prod|staging)-[a-z0-9]{1,32}$",
      "^[a-z0-9]+(?:-[a-z0-9]+)?$",
      "^[+*?]+$",
      "^\\(a+\\)+$",
    ];
    for (const idPattern of validPatterns) {
      expect(isSafeCustomResourceIdPattern(idPattern), idPattern).toBe(true);
      expect(
        CustomResourceTypeSchema.safeParse({ kind: "item", label: "Item", idPattern }).success,
        idPattern,
      ).toBe(true);
    }
  });

  it("rejects catastrophic-backtracking patterns, backreferences, invalid syntax, and overlong patterns", () => {
    const rejectedPatterns = [
      "^(a+)+$",
      "^(a*)*$",
      "^([a-zA-Z0-9]+)*$",
      "^((a+))+$",
      "^(a+){2,}$",
      "^(a{1,5})+$",
      "^(a+?)+$",
      "^(?:a|aa)+$",
      "^([a-z]+)\\1$",
      "^(?<id>[a-z]+)\\k<id>$",
      "^[unterminated",
      "^" + "a".repeat(128) + "$",
    ];
    for (const idPattern of rejectedPatterns) {
      expect(isSafeCustomResourceIdPattern(idPattern), idPattern).toBe(false);
      expect(
        CustomResourceTypeSchema.safeParse({ kind: "item", label: "Item", idPattern }).success,
        idPattern,
      ).toBe(false);
    }
  });
});
