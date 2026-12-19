import { describe, expect, it } from "vitest";
import {
  buildSandboxBootstrapScript,
  classifySiteLink,
  extractInitialSitePath,
  isReservedShellHash,
  resolveSiteHistoryUrl,
  stripReservedShellHash,
  type SiteRouteContext,
} from "../src/sites/pages/sandbox-bootstrap.ts";
import {
  resolveShellTargetUrl,
  siteRouteFromLocation,
} from "../src/browser/shell-history.ts";

const baseCtx: SiteRouteContext = {
  siteBase: "/sites/org_1/db_1",
  sandboxBase: "/sandbox/tok_abc",
  shellOrigin: "https://flamingo.test",
  currentPath: "/docs/intro",
  currentSearch: "?v=1",
  currentHash: "#top",
};

describe("sandbox-bootstrap URL resolution & confinement", () => {
  it("extracts the initial site-relative path from sandboxed pathnames", () => {
    expect(extractInitialSitePath("/sandbox/tok_abc", "/sandbox/tok_abc")).toBe("/");
    expect(extractInitialSitePath("/sandbox/tok_abc/", "/sandbox/tok_abc")).toBe("/");
    expect(extractInitialSitePath("/sandbox/tok_abc/items/42", "/sandbox/tok_abc")).toBe("/items/42");
    expect(extractInitialSitePath("/items/42", "/sandbox/tok_abc")).toBe("/items/42");
  });

  it("preserves current route for empty, null, or undefined URLs", () => {
    expect(resolveSiteHistoryUrl(undefined, baseCtx)).toEqual({ path: "/docs/intro", search: "?v=1", hash: "#top" });
    expect(resolveSiteHistoryUrl(null, baseCtx)).toEqual({ path: "/docs/intro", search: "?v=1", hash: "#top" });
    expect(resolveSiteHistoryUrl("", baseCtx)).toEqual({ path: "/docs/intro", search: "?v=1", hash: "#top" });
  });

  it("resolves root-relative, relative, query-only, and hash-only URLs strictly inside the site", () => {
    expect(resolveSiteHistoryUrl("/tasks/42?tab=2#notes", baseCtx)).toEqual({
      path: "/tasks/42",
      search: "?tab=2",
      hash: "#notes",
    });
    expect(resolveSiteHistoryUrl("./guide?lang=en", baseCtx)).toEqual({
      path: "/docs/guide",
      search: "?lang=en",
      hash: "",
    });
    expect(resolveSiteHistoryUrl("../about", baseCtx)).toEqual({
      path: "/about",
      search: "",
      hash: "",
    });
    expect(resolveSiteHistoryUrl("../../../../escape", baseCtx)).toEqual({
      path: "/escape",
      search: "",
      hash: "",
    });
    expect(resolveSiteHistoryUrl("?filter=open", baseCtx)).toEqual({
      path: "/docs/intro",
      search: "?filter=open",
      hash: "",
    });
    expect(resolveSiteHistoryUrl("#section-2", baseCtx)).toEqual({
      path: "/docs/intro",
      search: "?v=1",
      hash: "#section-2",
    });
  });

  it("strips sandboxBase and siteBase from same-origin full URLs", () => {
    expect(resolveSiteHistoryUrl("https://flamingo.test/sandbox/tok_abc/items/9?a=1#h", baseCtx)).toEqual({
      path: "/items/9",
      search: "?a=1",
      hash: "#h",
    });
    expect(resolveSiteHistoryUrl("https://flamingo.test/sandbox/tok_abc", baseCtx)).toEqual({
      path: "/",
      search: "",
      hash: "",
    });
    expect(resolveSiteHistoryUrl("https://flamingo.test/sites/org_1/db_1/items/9?a=1#h", baseCtx)).toEqual({
      path: "/items/9",
      search: "?a=1",
      hash: "#h",
    });
    expect(resolveSiteHistoryUrl("https://flamingo.test/sites/org_1/db_1", baseCtx)).toEqual({
      path: "/",
      search: "",
      hash: "",
    });
    expect(resolveSiteHistoryUrl("/sandbox/tok_abc/board?view=open", baseCtx)).toEqual({
      path: "/board",
      search: "?view=open",
      hash: "",
    });
    expect(resolveSiteHistoryUrl("//flamingo.test/sites/org_1/db_1/about", baseCtx)).toEqual({
      path: "/about",
      search: "",
      hash: "",
    });
  });

  it("rejects cross-origin, protocol-relative, backslash-escape, and out-of-site same-origin URLs", () => {
    const forbidden = [
      "https://evil.example/phish",
      "http://evil.example/phish",
      "//evil.example/phish",
      "/\\evil.example/phish",
      "\\\\evil.example/phish",
      "https://flamingo.test/api/v1/secret",
      "https://flamingo.test/sites/org_1/db_2/items",
      "https://flamingo.test/sites/org_1/db_10/items",
      "https://flamingo.test/sites/org_1/db_1/../../other",
      "https://flamingo.test/sandbox/tok_other/items",
      "javascript:alert(1)",
      "data:text/html,hi",
      "mailto:user@example.com",
    ];
    for (const url of forbidden) {
      expect(resolveSiteHistoryUrl(url, baseCtx), `expected ${url} to be rejected`).toBeNull();
    }
  });

  it("strips reserved shell hashes while preserving normal page fragments", () => {
    expect(isReservedShellHash("#fl-comment=thr_1")).toBe(true);
    expect(isReservedShellHash("#FL-COMMENT=thr_1")).toBe(true);
    expect(isReservedShellHash("#fl-view=abc")).toBe(true);
    expect(isReservedShellHash("#flamingo-view=00000000-0000-0000-0000-000000000000")).toBe(true);
    expect(isReservedShellHash("#notes")).toBe(false);
    expect(stripReservedShellHash("#fl-comment=thr_1")).toBe("");
    expect(stripReservedShellHash("#fl-view=abc")).toBe("");
    expect(stripReservedShellHash("#notes")).toBe("#notes");

    expect(resolveSiteHistoryUrl("/tasks#fl-comment=thr_1", baseCtx)).toEqual({
      path: "/tasks",
      search: "",
      hash: "",
    });
    expect(resolveSiteHistoryUrl("/tasks#fl-view=123", baseCtx)).toEqual({
      path: "/tasks",
      search: "",
      hash: "",
    });
  });

  it("classifies root-relative links as same-site and external http(s) links as external", () => {
    expect(classifySiteLink("/about", baseCtx)).toEqual({
      kind: "same-site",
      target: { path: "/about", search: "", hash: "" },
    });
    expect(classifySiteLink("https://flamingo.test/sites/org_1/db_1/about?x=1", baseCtx)).toEqual({
      kind: "same-site",
      target: { path: "/about", search: "?x=1", hash: "" },
    });
    expect(classifySiteLink("https://example.com/docs", baseCtx)).toEqual({
      kind: "external",
      url: "https://example.com/docs",
    });
    expect(classifySiteLink("https://flamingo.test/databases/db_other", baseCtx)).toEqual({
      kind: "external",
      url: "https://flamingo.test/databases/db_other",
    });
    expect(classifySiteLink("mailto:hi@example.com", baseCtx)).toEqual({ kind: "ignore" });
    expect(classifySiteLink("javascript:void(0)", baseCtx)).toEqual({ kind: "ignore" });
    expect(classifySiteLink(null, baseCtx)).toEqual({ kind: "ignore" });
  });

  it("generates syntactically valid inline bootstrap JavaScript", () => {
    const html = buildSandboxBootstrapScript({
      siteBase: "/sites/org_1/db_1",
      sandboxBase: "/sandbox/tok_abc",
      pageBridge: true,
    });
    const match = /^<script>([\s\S]+)<\/script><script src="[^"]+" defer><\/script>$/.exec(html);
    expect(match).not.toBeNull();
    expect(() => new Function(match![1]!)).not.toThrow();
  });
});

describe("shell-history resolveShellTargetUrl & siteRouteFromLocation", () => {
  const siteBase = "/sites/org_1/db_1";
  const origin = "https://flamingo.test";

  it("resolves valid site-relative paths, queries, and hashes under siteBase", () => {
    const target = resolveShellTargetUrl(siteBase, origin, "/items/42", "?tab=details", "#notes");
    expect(target).not.toBeNull();
    expect(target!.url.href).toBe("https://flamingo.test/sites/org_1/db_1/items/42?tab=details#notes");
    expect(target!.path).toBe("/items/42");
    expect(target!.search).toBe("?tab=details");
    expect(target!.hash).toBe("#notes");
  });

  it("strips reserved shell fragments from page-originated hashes", () => {
    const a = resolveShellTargetUrl(siteBase, origin, "/items", "?a=1", "#fl-comment=thr_1");
    expect(a?.hash).toBe("");
    expect(a?.url.hash).toBe("");

    const b = resolveShellTargetUrl(siteBase, origin, "/items", "", "#fl-view=xyz");
    expect(b?.hash).toBe("");
    expect(b?.url.hash).toBe("");
  });

  it("rejects paths that attempt to escape siteBase or origin", () => {
    expect(resolveShellTargetUrl(siteBase, origin, "/../../other", "", "")).toBeNull();
    expect(resolveShellTargetUrl(siteBase, origin, "/..", "", "")).toBeNull();
    expect(resolveShellTargetUrl(siteBase, origin, "//evil.example/phish", "", "")).toBeNull();
    expect(resolveShellTargetUrl(siteBase, origin, "https://evil.example/phish", "", "")).toBeNull();
    expect(resolveShellTargetUrl(siteBase, origin, "/foo\\bar", "", "")).toBeNull();
    expect(resolveShellTargetUrl(siteBase, origin, "/foo?bar=1", "", "")).toBeNull();
    expect(resolveShellTargetUrl(siteBase, origin, "/foo#bar", "", "")).toBeNull();
  });

  it("derives clean routes from Shell location while stripping reserved fragments", () => {
    expect(
      siteRouteFromLocation(siteBase, {
        pathname: "/sites/org_1/db_1/items/42",
        search: "?tab=2",
        hash: "#notes",
      }),
    ).toEqual({ path: "/items/42", search: "?tab=2", hash: "#notes" });

    expect(
      siteRouteFromLocation(siteBase, {
        pathname: "/sites/org_1/db_1",
        search: "",
        hash: "#fl-comment=thr_1",
      }),
    ).toEqual({ path: "/", search: "", hash: "" });
  });
});
