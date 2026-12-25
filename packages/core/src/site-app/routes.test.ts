import { describe, expect, it } from "vitest";
import { normalizeSiteRoute, siteContentType, siteRouteAnswers } from "./index.ts";

describe("what answers a route", () => {
  const app = (route: string) => siteRouteAnswers(route, { app: true });
  const files = (route: string, spa?: boolean) => siteRouteAnswers(route, { app: false, spa });

  it("is an app's page unless a file does, or a file is missing", () => {
    expect(app("/")).toMatchObject({ app: true });
    expect(app("/tasks/42")).toMatchObject({ app: true });
    expect(app("/tasks/v1.2")).toMatchObject({ app: true });
    expect(app("/about").files).toContain("/about.html");
    for (const route of ["/gone.js", "/parts/gone.jsx", "/gone.css", "/logo.PNG"]) {
      expect(app(route), route).toEqual({ files: expect.not.arrayContaining(["/index.html"]), app: false });
    }
  });

  it("is index.html in a site without one, where site.spa says so", () => {
    expect(files("/")).toEqual({ files: expect.arrayContaining(["/index.html"]), app: false });
    expect(files("/tasks/42").files.at(-1)).toBe("/index.html");
    expect(files("/tasks/42", false).files).not.toContain("/index.html");
    expect(files("/", false).files).toContain("/index.html");
    expect(files("/gone.js").files).not.toContain("/index.html");
  });
});

it("brings a route to one form, and refuses one that leaves the site", () => {
  expect(normalizeSiteRoute("")).toBe("/");
  expect(normalizeSiteRoute("a//b/?q=1#x")).toBe("/a/b");
  expect(normalizeSiteRoute("/my%20file.txt")).toBe("/my file.txt");
  expect(normalizeSiteRoute("/100%")).toBe("/100%");
  for (const route of ["/../a", "/a/%2e%2e/b", "/./a"]) expect(normalizeSiteRoute(route), route).toBeNull();
});

it("calls JSX and TypeScript JavaScript only where they are compiled", () => {
  const javascript = "application/javascript; charset=utf-8";
  for (const file of ["/app.jsx", "/a/b.tsx", "/c.ts"]) {
    expect(siteContentType(file, { app: true }), file).toBe(javascript);
    expect(siteContentType(file, { app: false }), file).toBe("application/octet-stream");
  }
  expect(siteContentType("/types.d.ts", { app: true })).toBe("application/octet-stream");
  expect(siteContentType("/a.mjs", { app: false })).toBe(javascript);
  expect(siteContentType("/A.HTML", { app: false })).toBe("text/html; charset=utf-8");
});
