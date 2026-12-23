import { describe, expect, it } from "vitest";
import {
  ApiAccessRequestOptionsSchema,
  ApiApproveBodySchema,
  findProviderById,
  matchProviderByHosts,
  SITE_API_GRANT_STATES,
  SiteApiGrantStateSchema,
  SiteApiSchema,
  ProjectApiSpecSchema,
  PROVIDER_CATALOG,
} from "./index.ts";

describe("provider-catalog & simplified API access contracts", () => {
  it("exposes lean provider presets without bundles or sub-account resource types", () => {
    const expectedIds = [
      "github",
      "google-workspace",
      "notion",
      "slack",
      "linear",
      "stripe",
      "discord",
      "jira",
      "figma",
      "openai",
      "anthropic",
      "cloudflare",
      "aws",
      "custom",
    ];
    expect(PROVIDER_CATALOG.map((p) => p.id)).toEqual(expectedIds);
    for (const provider of PROVIDER_CATALOG) {
      expect("bundles" in provider).toBe(false);
      expect("resourceTypes" in provider).toBe(false);
    }
    expect(findProviderById("google")).toBe(findProviderById("google-workspace"));
    expect(matchProviderByHosts(["api.github.com"])?.id).toBe("github");
    expect(matchProviderByHosts(["api.cloudflare.com"])?.id).toBe("cloudflare");
    expect(matchProviderByHosts(["s3.us-east-1.amazonaws.com", "ce.us-east-1.amazonaws.com"])?.id).toBe("aws");
    expect(matchProviderByHosts(["secretsmanager.eu-west-1.amazonaws.com", "iam.amazonaws.com"])?.id).toBe("aws");
    expect(matchProviderByHosts(["api.unknown.example"])).toBeUndefined();
    expect("services" in (findProviderById("aws")?.awsOidc ?? {})).toBe(false);
  });

  it("uses the simplified grant states and access request / approval schemas", () => {
    expect(SITE_API_GRANT_STATES).toEqual(["ready", "needs_setup", "needs_grant", "needs_connect"]);
    for (const state of SITE_API_GRANT_STATES) {
      expect(SiteApiGrantStateSchema.parse(state)).toBe(state);
    }
    expect(SiteApiGrantStateSchema.safeParse("needs_resource").success).toBe(false);

    expect(ApiAccessRequestOptionsSchema.parse({})).toEqual({});
    expect(ApiAccessRequestOptionsSchema.parse({ reason: "Sync pull requests" })).toEqual({
      reason: "Sync pull requests",
    });
    expect(ApiAccessRequestOptionsSchema.safeParse({ reason: "x".repeat(241) }).success).toBe(false);

    expect(ApiApproveBodySchema.parse({})).toEqual({});
    expect(ApiApproveBodySchema.parse({ automation: true })).toEqual({ automation: true });
    expect(ApiApproveBodySchema.safeParse({ resources: [] }).success).toBe(false);
  });

  it("rejects removed API subsetting, gatekeeper, and resource fields on SiteApiSchema and ProjectApiSpecSchema", () => {
    const base = {
      name: "GitHub",
      hosts: ["api.github.com"],
      auth: { type: "connection", name: "github" },
    };
    expect(SiteApiSchema.parse(base)).toMatchObject({
      name: "GitHub",
      hosts: ["api.github.com"],
      paths: ["/"],
      auth: { type: "connection", name: "github", scopes: [], tools: [] },
    });
    expect(ProjectApiSpecSchema.parse(base)).toMatchObject({
      name: "GitHub",
      hosts: ["api.github.com"],
      paths: ["/"],
      auth: { type: "connection", name: "github", scopes: [], tools: [] },
    });

    for (const bad of [
      { ...base, gatekeeperBinding: "GITHUB" },
      { ...base, resourceTypes: [{ kind: "repo", label: "Repo" }] },
      { ...base, auth: { type: "connection", name: "github", allowedOperations: [{ header: "X-Amz-Target", values: ["Get"] }] } },
    ]) {
      expect(SiteApiSchema.safeParse(bad).success).toBe(false);
      expect(ProjectApiSpecSchema.safeParse(bad).success).toBe(false);
    }
    expect(ProjectApiSpecSchema.safeParse({ preset: "github", bundles: ["profile"] }).success).toBe(false);
  });
});
