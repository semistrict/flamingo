import { describe, expect, it, vi } from "vitest";
import {
  buildSandboxBootstrapScript,
  classifySiteLink,
  decodeInitFrameName,
  encodeInitFrameName,
  extractInitialSitePath,
  isReservedShellHash,
  MAX_HISTORY_STATE_BYTES,
  resolveSiteHistoryUrl,
  sanitizePageState,
  stripReservedShellHash,
  type SiteRouteContext,
} from "../src/sites/pages/sandbox-bootstrap.ts";
import {
  createShellHistory,
  resolveShellTargetUrl,
  siteRouteFromLocation,
  type ShellHistoryState,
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

  it("strips reserved shell fragments from page-originated hashes, including tab/newline obfuscations (M1)", () => {
    const reservedCases = [
      "#fl-comment=thr_1",
      "#fl-view=xyz",
      "#flamingo-view=abc",
      "#\tflamingo-view=abc",
      "#fl-\ncomment=x",
      "#\r\nFL-COMMENT=1",
    ];
    for (const hash of reservedCases) {
      const target = resolveShellTargetUrl(siteBase, origin, "/items", "?a=1", hash);
      expect(target, `expected ${JSON.stringify(hash)} to resolve with stripped hash`).not.toBeNull();
      expect(target!.hash, `hash should be stripped for ${JSON.stringify(hash)}`).toBe("");
      expect(target!.url.hash, `url.hash should be stripped for ${JSON.stringify(hash)}`).toBe("");
    }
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

describe("sanitizePageState & init frame name encoding (M2 & M5)", () => {
  it("clones valid JSON-safe state and rejects non-JSON / cyclic / BigInt / binary / oversized payloads", () => {
    expect(sanitizePageState(undefined)).toBeNull();
    expect(sanitizePageState(null)).toBeNull();
    expect(sanitizePageState({ ok: true, list: [1, "two", null] })).toEqual({ ok: true, list: [1, "two", null] });

    // Binary and collection DoS payloads are rejected cleanly without throwing.
    expect(sanitizePageState(new ArrayBuffer(32))).toBeNull();
    expect(sanitizePageState(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(sanitizePageState(new Map([["a", 1]]))).toBeNull();
    expect(sanitizePageState(new Set([1, 2]))).toBeNull();
    expect(sanitizePageState(new Blob(["hello"]))).toBeNull();
    expect(sanitizePageState({ keep: 1, drop: new ArrayBuffer(16), dropMap: new Map() })).toEqual({ keep: 1 });

    // BigInt, cyclic objects, throwing getters, functions, and symbols degrade to null without throwing.
    expect(sanitizePageState(42n)).toBeNull();
    expect(sanitizePageState({ n: 42n })).toBeNull();
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(sanitizePageState(cyclic)).toBeNull();
    expect(
      sanitizePageState({
        get boom() {
          throw new Error("getter exploded");
        },
      }),
    ).toBeNull();
    expect(sanitizePageState(() => "fn")).toBeNull();
    expect(sanitizePageState(Symbol("s"))).toBeNull();

    // Exact UTF-8 byte cap (> 128 KiB rejected, both ASCII and multi-byte).
    expect(sanitizePageState("a".repeat(MAX_HISTORY_STATE_BYTES + 1))).toBeNull();
    expect(sanitizePageState("é".repeat(Math.floor(MAX_HISTORY_STATE_BYTES / 2) + 1))).toBeNull();
    expect(sanitizePageState("a".repeat(1024))).toBe("a".repeat(1024));

    // Strips `__proto__` keys during JSON parse.
    const protoPayload = JSON.parse('{"safe":1,"__proto__":{"polluted":true}}');
    const cleaned = sanitizePageState(protoPayload) as Record<string, unknown>;
    expect(cleaned).toEqual({ safe: 1 });
    expect(Object.prototype.hasOwnProperty.call(cleaned, "__proto__")).toBe(false);
  });

  it("round-trips initial state through iframe.name encoding and ignores unrelated names", () => {
    const encoded = encodeInitFrameName({ via: "site", count: 3 });
    expect(encoded).toContain("__flInitState");
    expect(decodeInitFrameName(encoded)).toEqual({ found: true, state: { via: "site", count: 3 } });

    expect(encodeInitFrameName(null)).toBe("");
    expect(encodeInitFrameName(undefined)).toBe("");
    expect(encodeInitFrameName("x".repeat(MAX_HISTORY_STATE_BYTES))).toBe("");
    expect(decodeInitFrameName("")).toEqual({ found: false });
    expect(decodeInitFrameName("user-custom-frame-name")).toEqual({ found: false });
    expect(decodeInitFrameName('{"other":1}')).toEqual({ found: false });
  });
});

describe("createShellHistory state machine (M3, M5, L1, L2)", () => {
  function setupShellHistoryHarness(initialUrl = "https://flamingo.test/sites/org_1/db_1/") {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const stack: Array<{ url: URL; state: unknown }> = [{ url: new URL(initialUrl), state: null }];
    let cursor = 0;
    const goCalls: number[] = [];
    const posted: unknown[] = [];
    const order: string[] = [];
    const replacedFrames: Array<{ url: string; state: unknown }> = [];
    let throwOnWrite = false;

    const locationMock = {
      get href() {
        return stack[cursor]!.url.href;
      },
      get origin() {
        return stack[cursor]!.url.origin;
      },
      get pathname() {
        return stack[cursor]!.url.pathname;
      },
      get search() {
        return stack[cursor]!.url.search;
      },
      get hash() {
        return stack[cursor]!.url.hash;
      },
    };

    const historyMock = {
      get state() {
        return stack[cursor]!.state;
      },
      pushState(state: unknown, _unused: string, url?: string | URL | null) {
        if (throwOnWrite) throw new Error("pushState blocked");
        const nextUrl = url ? new URL(String(url), stack[cursor]!.url) : new URL(stack[cursor]!.url.href);
        stack.splice(cursor + 1);
        stack.push({ url: nextUrl, state });
        cursor = stack.length - 1;
      },
      replaceState(state: unknown, _unused: string, url?: string | URL | null) {
        if (throwOnWrite) throw new Error("replaceState blocked");
        const nextUrl = url ? new URL(String(url), stack[cursor]!.url) : new URL(stack[cursor]!.url.href);
        stack[cursor] = { url: nextUrl, state };
      },
      go(delta: number) {
        goCalls.push(delta);
        const target = cursor + delta;
        if (target < 0 || target >= stack.length) return;
        cursor = target;
        dispatch("popstate", { state: stack[cursor]!.state });
      },
    };

    const dispatch = (type: string, event: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(event);
    };

    const windowMock = {
      addEventListener(type: string, fn: (event: unknown) => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
    };

    const documentMock = { title: "" };

    vi.stubGlobal("window", windowMock);
    vi.stubGlobal("location", locationMock);
    vi.stubGlobal("history", historyMock);
    vi.stubGlobal("document", documentMock);

    const handle = createShellHistory({
      siteBase: "/sites/org_1/db_1",
      sandboxBase: "/sandbox/tok_abc",
      databaseName: "Test DB",
      getFrame: () =>
        ({
          contentWindow: {
            postMessage: (msg: unknown) => posted.push(msg),
          },
        }) as unknown as HTMLIFrameElement,
      replaceFrame: (url, state) => {
        order.push(`replaceFrame:${url}`);
        replacedFrames.push({ url, state });
      },
      onRouteChanged: (path) => {
        order.push(`onRouteChanged:${path}`);
      },
    });

    return {
      handle,
      stack,
      goCalls,
      posted,
      order,
      replacedFrames,
      dispatch,
      getCursor: () => cursor,
      setThrowOnWrite: (v: boolean) => {
        throwOnWrite = v;
      },
      simulateHashOnlyPopstate: (hash: string) => {
        const nextUrl = new URL(stack[cursor]!.url.href);
        nextUrl.hash = hash;
        stack.splice(cursor + 1);
        stack.push({ url: nextUrl, state: null });
        cursor = stack.length - 1;
        dispatch("popstate", { state: null });
      },
      cleanup: () => vi.unstubAllGlobals(),
    };
  }

  it("preserves docId across cross-doc Back/Forward, handles hash-only null-state in-page, clamps history.go, and orders replaceFrame before onRouteChanged", () => {
    const h = setupShellHistoryHarness();
    try {
      // L1: At initial entry (index 0), history.back()/forward() are clamped to no-op.
      h.handle.handleHistoryGoMessage(-1);
      h.handle.handleHistoryGoMessage(1);
      expect(h.goCalls).toEqual([]);

      // Doc 1: push SPA entry (index 1)
      h.handle.handleLocationMessage({ mode: "push", path: "/", search: "?filter=open", hash: "", state: { s: 1 }, title: "Home" });
      const doc1Id = (h.stack[0]!.state as ShellHistoryState).docId;
      expect((h.stack[1]!.state as ShellHistoryState).docId).toBe(doc1Id);

      // Navigate to Doc 2 (index 2) — L2: replaceFrame runs BEFORE onRouteChanged!
      h.order.length = 0;
      h.handle.handleNavigateMessage({ path: "/about", search: "", hash: "", replace: false, state: { page: "about" } });
      expect(h.order).toEqual(["replaceFrame:/sandbox/tok_abc/about", "onRouteChanged:/about"]);
      const doc2Id = (h.stack[2]!.state as ShellHistoryState).docId;
      expect(doc2Id).not.toBe(doc1Id);

      // Doc 2: push SPA entry (index 3)
      h.handle.handleLocationMessage({ mode: "push", path: "/about", search: "?tab=team", hash: "", state: { tab: "team" } });
      expect((h.stack[3]!.state as ShellHistoryState).docId).toBe(doc2Id);

      // L1: history.go(-99) is clamped to -3 (cannot escape before index 0); history.go(+5) at maxIndex is ignored.
      h.handle.handleHistoryGoMessage(5);
      expect(h.goCalls).toEqual([]);

      // Traverse Back 3 steps: only crossing doc 2 -> doc 1 triggers replaceFrame!
      h.replacedFrames.length = 0;
      h.order.length = 0;
      h.handle.handleHistoryGoMessage(-1); // [3] -> [2] (same doc 2)
      expect(h.replacedFrames).toHaveLength(0);
      h.handle.handleHistoryGoMessage(-1); // [2] -> [1] (cross doc 2 -> doc 1)
      expect(h.replacedFrames).toHaveLength(1);
      expect(h.replacedFrames[0]).toEqual({ url: "/sandbox/tok_abc/?filter=open", state: { s: 1 } });
      expect(h.order.slice(-2)).toEqual(["replaceFrame:/sandbox/tok_abc/?filter=open", "onRouteChanged:/"]);
      // Adopted doc1Id rather than minting a fresh docId!
      expect((h.stack[1]!.state as ShellHistoryState).docId).toBe(doc1Id);
      h.handle.handleHistoryGoMessage(-1); // [1] -> [0] (same doc 1!)
      expect(h.replacedFrames).toHaveLength(1);

      // L1: Trying to go back past index 0 is clamped to no-op.
      const prevGoCount = h.goCalls.length;
      h.handle.handleHistoryGoMessage(-10);
      expect(h.goCalls.length).toBe(prevGoCount);

      // Traverse Forward 3 steps: only crossing doc 1 -> doc 2 triggers replaceFrame!
      h.handle.handleHistoryGoMessage(1); // [0] -> [1] (same doc 1)
      expect(h.replacedFrames).toHaveLength(1);
      h.handle.handleHistoryGoMessage(1); // [1] -> [2] (cross doc 1 -> doc 2)
      expect(h.replacedFrames).toHaveLength(2);
      h.handle.handleHistoryGoMessage(1); // [2] -> [3] (same doc 2!)
      expect(h.replacedFrames).toHaveLength(2);

      // M3: Hash-only popstate with state == null stays same-document (no reload!)
      const postedBeforeHash = h.posted.length;
      h.simulateHashOnlyPopstate("#team-bio");
      expect(h.replacedFrames).toHaveLength(2);
      expect(h.posted.length).toBe(postedBeforeHash + 1);
      expect(h.posted.at(-1)).toMatchObject({ path: "/about", search: "?tab=team", hash: "#team-bio", state: null });

      // M5: If history.pushState throws, Shell does not throw or corrupt state.
      h.setThrowOnWrite(true);
      expect(() =>
        h.handle.handleLocationMessage({ mode: "push", path: "/broken", search: "", hash: "", state: { bad: true } }),
      ).not.toThrow();
      expect(() => h.handle.handleNavigateMessage({ path: "/broken2", search: "", hash: "" })).not.toThrow();
      expect(h.replacedFrames).toHaveLength(2);
    } finally {
      h.cleanup();
    }
  });
});
