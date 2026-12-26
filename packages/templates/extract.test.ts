import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extractTemplates } from "./extract.ts";

describe("extractTemplates", () => {
  let root: string;
  let repo: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const write = (path: string, content: string) => {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  const commit = (message: string) => {
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", message);
  };
  const extract = () => extractTemplates({ repo, cacheDir: join(root, "cache") });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "flamingo-templates-"));
    repo = join(root, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    write("README.md", "the monorepo");
    write("templates/one/flamingo.jsonc", `{ "name": "one", "site": { "routes": { "/": { "title": "Number One" } } } } // the first`);
    write("templates/two/flamingo.jsonc", `{ "name": "two", "description": "The second" }`);
    commit("Add two templates");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("gives each template a history of its own that a clone can read", async () => {
    write("templates/one/pages/index.html", "<h1>One</h1>");
    commit("Give one a page");

    const [one, two] = await extract();
    expect(one).toMatchObject({ name: "one", title: "Number One", description: "" });
    expect(two).toMatchObject({ name: "two", title: "two", description: "The second" });

    const clone = join(root, "clone");
    mkdirSync(clone);
    git(clone, "init", "-q");
    execFileSync("git", ["index-pack", "--stdin"], { cwd: clone, input: Buffer.from(one!.pack, "base64"), stdio: ["pipe", "ignore", "pipe"] });
    expect(git(clone, "ls-tree", "-r", "--name-only", one!.commit).split("\n")).toEqual(["flamingo.jsonc", "pages/index.html"]);
    expect(git(clone, "log", "--format=%s", one!.commit).split("\n")).toEqual(["Give one a page", "Add two templates"]);
  });

  it("brings along what an app is built to, and nothing for pages of HTML", async () => {
    write("templates/one/site/app.jsx", "export default () => <p>One</p>;");
    write("templates/two/site/index.html", "<h1>Two</h1>");
    commit("Give both a site");

    const [one, two] = await extract();
    const { entry } = one!.build!.settings.app!;
    expect(one!.build!.files.map(({ path }) => path)).toEqual([entry]);
    expect(Buffer.from(one!.build!.files[0]!.content, "base64").toString()).toContain("One");
    expect(two!.build).toBeNull();
  });

  it("moves only the template that changed, to a descendant of the commit it had", async () => {
    const before = await extract();
    write("README.md", "changed");
    write("templates/two/seed.jsonc", "[]");
    commit("Seed two");
    const after = await extract();

    expect(after[0]).toEqual(before[0]);
    expect(after[1]!.commit).not.toBe(before[1]!.commit);
    git(repo, "merge-base", "--is-ancestor", before[1]!.commit, after[1]!.commit);
  });

  it("refuses a shallow clone, whose commits would not descend from the ones imported before", async () => {
    write("README.md", "changed");
    commit("Change the README");
    const shallow = join(root, "shallow");
    git(root, "clone", "-q", "--depth=1", `file://${repo}`, shallow);
    await expect(extractTemplates({ repo: shallow, cacheDir: join(root, "cache") })).rejects.toThrow(/whole Git history/);
  });
});
