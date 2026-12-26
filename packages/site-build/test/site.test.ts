import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseJsonc, SiteProjectManifestSchema } from "@flamingo/protocol";
import { describe, expect, it } from "vitest";
import { buildSite, withCheckout } from "../src/index.ts";
import { directoryOf } from "./site.ts";

const APP = 'import logo from "./logo.png";\nexport default () => <img src={logo} alt="" />;';
const TEMPLATES = join(import.meta.dirname, "../../../templates");

describe("buildSite", () => {
  it("serves the app and the site's other files, without its source", async () => {
    const dir = await directoryOf({
      "pages/app.jsx": APP,
      "pages/logo.png": "png",
      "pages/about.html": "<h1>About</h1>",
      "pages/parts/types.ts": "export type A = 1;",
      "pages/drafts/next.html": "",
    });
    const built = await buildSite({ dir, site: { dir: "pages", theme: "none", ignore: ["drafts"] } });

    expect(built.entry).toBe("app.jsx");
    expect(built.settings).toMatchObject({ theme: "none", app: { entry: expect.stringMatching(/^assets\/app-/) } });
    const paths = built.files.map(({ path }) => path);
    expect(paths.filter((path) => !path.startsWith("assets/")).sort()).toEqual(["about.html", "logo.png"]);
    expect(paths).toContain(built.settings.app!.entry);
  });

  it("leaves pages of HTML, and what site.build wrote, as they are", async () => {
    const dir = await directoryOf({ "site/index.html": "<h1>Hi</h1>", "dist/app.jsx": "not for us" });
    expect(await buildSite({ dir, site: undefined })).toMatchObject({ entry: null, files: [{ path: "index.html" }] });
    expect(await buildSite({ dir, site: { dir: "dist", build: "make" } })).toMatchObject({ entry: null, files: [{ path: "app.jsx" }] });
  });

  it("says everything that is wrong", async () => {
    const dir = await directoryOf({ "site/app.jsx": 'import _ from "lodash";\nimport "./gone.css";\nexport default () => _;' });
    await expect(buildSite({ dir, site: {} })).rejects.toMatchObject({
      code: "INVALID_QUERY",
      message: expect.stringMatching(/site\/app\.jsx:1:\d+: .*lodash[^]*site\/app\.jsx:2:\d+: .*gone\.css/),
    });
  });

  it.each(readdirSync(TEMPLATES).filter((name) => existsSync(join(TEMPLATES, name, "flamingo.jsonc"))))("builds the template %s", async (name) => {
    const dir = join(TEMPLATES, name);
    const { site } = SiteProjectManifestSchema.parse(parseJsonc(readFileSync(join(dir, "flamingo.jsonc"), "utf8"), name));
    expect((await buildSite({ dir, site })).files.length).toBeGreaterThan(0);
  });
});

describe("withCheckout", () => {
  it("has a commit's files, whatever the working tree and its index hold", async () => {
    const repo = await directoryOf({ "site/app.jsx": "committed", "sub/dir/a.txt": "deep" });
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "one");
    writeFileSync(join(repo, "site/app.jsx"), "changed");
    writeFileSync(join(repo, "new.txt"), "staged");
    git("add", "new.txt");
    const before = git("status", "--porcelain");

    let place = "";
    await withCheckout({ repo, tree: "HEAD" }, async (dir) => {
      place = dir;
      expect(readFileSync(join(dir, "site/app.jsx"), "utf8")).toBe("committed");
      expect(existsSync(join(dir, "new.txt"))).toBe(false);
    });
    await withCheckout({ repo, tree: "HEAD:sub" }, async (dir) => expect(readdirSync(dir)).toEqual(["dir"]));

    expect(existsSync(place)).toBe(false);
    expect(git("status", "--porcelain")).toBe(before);
  });
});
