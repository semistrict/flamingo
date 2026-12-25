import { SITE_PACKAGES } from "@flamingo/core";
import { FLAMINGO_UI_KIT } from "@flamingo/protocol";
import { describe, expect, it } from "vitest";
import { EMBEDDED_DOCS, EMBEDDED_SKILLS } from "./docs.ts";

/** Agents write what they have read of: a package that no guide names would be drawn or written by hand. */
describe.each([...SITE_PACKAGES, "flamingo/icons/<name>"])("the built-in package %s", (name) => {
  it("is in the guide to React, in the skill for sites, and in what `org inspect theme` answers", () => {
    expect(EMBEDDED_DOCS.find(({ slug }) => slug === "react")?.markdown).toContain(`\`${name}\``);
    if (name === "react-dom") return;
    expect(EMBEDDED_SKILLS.find((skill) => skill.name === "hosted-sites")?.markdown).toContain(`\`${name}\``);
    if (name === "react") return;
    expect([FLAMINGO_UI_KIT.react, ...Object.keys(FLAMINGO_UI_KIT.packages)]).toContain(name);
  });
});
