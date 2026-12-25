import { describe, expect, it } from "vitest";
import type { GitStatusInfo } from "../git/site-repo.ts";
import { requireSiteBuilds } from "./require-site-builds.ts";

const gitUrl = "https://flamingo.example.com/v1/orgs/org_1/sites/site_1/git";
const record = { commit: "a".repeat(40), ref: "refs/heads/main", deployedAt: "", deployedBy: null };
const oldDeployRef = { name: "refs/flamingo/deploy", oid: "b".repeat(40) };

describe("requireSiteBuilds", () => {
  it.each([
    ["a site nobody has deployed", { deploy: null, refs: [] }],
    ["a site served from its branch", { deploy: { ...record, buildId: null }, refs: [] }],
    ["a site whose old deploy is still to be moved", { deploy: { ...record, buildId: null }, refs: [oldDeployRef] }],
  ])("accepts %s", (_, repo) => {
    expect(() => requireSiteBuilds({ ...repo, gitUrl })).not.toThrow();
  });

  it.each([
    ["a deploy record that names no build", { deploy: record as GitStatusInfo["deploy"], refs: [] }],
    ["a deploy ref without a record", { deploy: null, refs: [oldDeployRef] }],
  ])("refuses a server that shows %s", (_, repo) => {
    expect(() => requireSiteBuilds({ ...repo, gitUrl })).toThrow(/https:\/\/flamingo\.example\.com is too old/);
  });
});
