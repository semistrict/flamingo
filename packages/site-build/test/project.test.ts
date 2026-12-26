import { describe, expect, it } from "vitest";
import own from "../package.json" with { type: "json" };
import { MDX_VERSIONS, ROUTES_VERSIONS, TOOL_VERSIONS } from "../src/project.ts";
import lock from "../tools/package-lock.json" with { type: "json" };
import tools from "../tools/package.json" with { type: "json" };

/** Sites are built with the same versions by the CLI, in this repository, and once they are ejected. */
describe("the versions of what builds a site", () => {
  const versions = { ...TOOL_VERSIONS, ...MDX_VERSIONS, ...ROUTES_VERSIONS };

  it("are those that the CLI installs", () => {
    expect(tools.dependencies).toEqual(versions);
    expect(lock.packages[""].dependencies).toEqual(versions);
  });

  it("are those that this package has", () => {
    expect(own.devDependencies).toMatchObject(versions);
  });
});
