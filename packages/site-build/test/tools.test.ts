import { describe, expect, it } from "vitest";
import own from "../package.json" with { type: "json" };
import tools from "../tools/package.json" with { type: "json" };

describe("the versions of what builds a site", () => {
  it("are the same in this repository as those that the CLI installs, and that ejected projects have", () => {
    expect(own.devDependencies).toMatchObject(tools.dependencies);
  });
});
