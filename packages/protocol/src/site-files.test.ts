import { describe, expect, it } from "vitest";
import { isIgnoredSiteFile } from "./site-files.ts";

describe("isIgnoredSiteFile", () => {
  it.each([
    [".env", []],
    ["assets/.well-known/key.json", []],
    ["node_modules/react/index.js", []],
    ["vendor/Node_Modules/x.js", []],
    ["img/Thumbs.db", []],
    [".DS_Store", []],
    ["app.map", ["*.map"]],
    ["assets/app.js.map", ["*.map"]],
    ["drafts/post.html", ["drafts"]],
    ["blog/drafts/post.html", ["drafts"]],
    ["blog/drafts/post.html", ["blog/drafts"]],
    ["notes.txt", ["notes.txt"]],
  ])("leaves out %s with %j", (path, ignore) => {
    expect(isIgnoredSiteFile(path, ignore)).toBe(true);
  });

  it.each([
    ["index.html", []],
    ["assets/app.js", ["*.map", ""]],
    ["drafts-2/post.html", ["drafts"]],
    ["other/blog/drafts/post.html", ["blog/drafts"]],
    ["node_modules.html", []],
  ])("keeps %s with %j", (path, ignore) => {
    expect(isIgnoredSiteFile(path, ignore)).toBe(false);
  });

  it("leaves out a project's configuration only where the site directory is the project's own", () => {
    for (const path of ["flamingo.jsonc", "flamingo.rules", "package.json", "apis/github.jsonc", "bindings/mail.ts"]) {
      expect(isIgnoredSiteFile(path, [], { isProjectDir: true }), path).toBe(true);
      expect(isIgnoredSiteFile(path, []), path).toBe(false);
      expect(isIgnoredSiteFile(`docs/${path}`, [], { isProjectDir: true }), path).toBe(false);
    }
  });
});
