import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

const REPO_ROOT = new URL("../../../", import.meta.url).pathname;

/** What people and agents outside this repository read: guides, READMEs, templates, starters and skills. */
const PUBLIC_TEXTS = [
  ...["README.md", "llms.txt", "packages/cli/README.md", "packages/react/README.md"],
  ...["docs", "apps/cloudflare/src/docs", "templates", "packages/cli/starters"].flatMap((dir) =>
    readdirSync(join(REPO_ROOT, dir), { recursive: true, encoding: "utf8" })
      .filter((name) => /\.(?:md|mdx|txt)$/.test(name))
      .map((name) => join(dir, name)),
  ),
]
  .map((path) => ({ path, text: readFileSync(join(REPO_ROOT, path), "utf8") }))
  .concat(EMBEDDED_SKILLS.map(({ name, markdown }) => ({ path: `skill ${name}`, text: markdown })));

/** A command that fetches a package of the `@flamingo` scope from the npm registry. */
const INSTALLS_FLAMINGO_SCOPE =
  /\b(?:(?:npm|pnpm|yarn|bun|deno)(?:\s+-\S+)*\s+(?:i|install|add|dlx|x)|npm\s+exec|npx|pnpx|bunx)\s[^\n`]*@flamingo\/[^\n`]*/g;

/** `@flamingo/*` names only this workspace's packages. The scope on npm is not ours: whoever registers it could run code on readers' machines. */
describe("install commands in public docs", () => {
  it("recognizes the commands that install from npm, and not those of this workspace", () => {
    const installs = (command: string) => command.match(INSTALLS_FLAMINGO_SCOPE) !== null;
    for (const command of ["pnpm add @flamingo/client", "npm install -g @flamingo/cli", "npm i zod @flamingo/client", "npx --yes @flamingo/cli dev", "bun add flamingo@npm:@flamingo/client"]) {
      expect(installs(command), command).toBe(true);
    }
    for (const command of ["pnpm --filter @flamingo/cli sync:docs", "npm install @semistrict/flamingo-react", "npx @semistrict/flamingo dev"]) {
      expect(installs(command), command).toBe(false);
    }
  });

  it("name no package of the @flamingo scope", () => {
    const found = PUBLIC_TEXTS.flatMap(({ path, text }) => (text.match(INSTALLS_FLAMINGO_SCOPE) ?? []).map((command) => `${path}: ${command}`));
    expect(found).toEqual([]);
  });
});
