import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMBED_LIMITS,
  FlamingoError,
  SITE_POPSTATE_MESSAGE,
  SITE_TOOL_CALL_MESSAGE,
  type EmbedTool,
  type SiteApiStatus,
  type SiteToolCallMessage,
} from "@flamingo/protocol";
import { EmbedHistory } from "../src/browser/embed/history.ts";
import { TOOL_CALL_TIMEOUT_MS, TOOL_REGISTRATION_GRACE_MS, ToolRelay } from "../src/browser/embed/tool-relay.ts";
import { EmbedViewer, type EmbedIdentityAnswer } from "../src/browser/embed/viewer.ts";
import { ApiConnections } from "../src/browser/shell/api-connections.ts";
import { PageTools, type PageToolDefinition } from "../src/browser/page-tools.ts";

const call = (name: string, input: Record<string, unknown> = {}, id = 1): SiteToolCallMessage => ({
  type: SITE_TOOL_CALL_MESSAGE,
  id,
  name,
  arguments: input,
});

describe("a page's WebMCP tools", () => {
  const add: PageToolDefinition = {
    name: "add",
    description: "Adds two numbers",
    execute: ({ a, b }) => (a as number) + (b as number),
  };

  it("run, and say what went wrong when they can't", async () => {
    const tools = new PageTools(() => {});
    tools.modelContext.registerTool(add);
    tools.modelContext.registerTool({ ...add, name: "throws", execute: () => Promise.reject(new Error("No such card")) });
    tools.modelContext.registerTool({ ...add, name: "throws-nothing", execute: () => Promise.reject(undefined) });
    tools.modelContext.registerTool({ ...add, name: "big", execute: () => "x".repeat(EMBED_LIMITS.callJsonChars) });
    tools.modelContext.registerTool({ ...add, name: "silent", execute: () => {} });
    expect(await tools.run(call("add", { a: 1, b: 2 }))).toMatchObject({ id: 1, ok: true, result: 3 });
    expect(await tools.run(call("throws"))).toMatchObject({ ok: false, error: "No such card" });
    expect(await tools.run(call("throws-nothing"))).toMatchObject({ ok: false, error: "undefined" });
    expect(await tools.run(call("big"))).toMatchObject({ ok: false, error: expect.stringContaining("too large") });
    expect(await tools.run(call("silent"))).toMatchObject({ ok: true, result: null });
    expect(await tools.run(call("nope"))).toMatchObject({ ok: false, error: "The page has no tool 'nope'." });
  });

  it("are refused when malformed, a duplicate or one too many", () => {
    const { modelContext } = new PageTools(() => {});
    for (const bad of [
      { ...add, name: "" },
      { ...add, name: "x".repeat(EMBED_LIMITS.toolNameChars + 1) },
      { ...add, description: "" },
      { ...add, execute: undefined },
      { ...add, inputSchema: { x: "x".repeat(EMBED_LIMITS.toolSchemaChars) } },
      undefined,
    ]) {
      expect(() => modelContext.registerTool(bad as PageToolDefinition)).toThrow(TypeError);
    }
    modelContext.registerTool(add);
    expect(() => modelContext.registerTool(add)).toThrow("already has a tool 'add'");
    for (let i = 1; i < EMBED_LIMITS.tools; i++) modelContext.registerTool({ ...add, name: `add${i}` });
    expect(() => modelContext.registerTool({ ...add, name: "surplus" })).toThrow("at most 64 tools");
  });

  it("go with unregister() or their signal, but never take a later tool of that name along", async () => {
    let changes = 0;
    const tools = new PageTools(() => changes++);
    const { modelContext } = tools;
    const first = modelContext.registerTool(add);
    const controller = new AbortController();
    modelContext.registerTool({ ...add, name: "signalled" }, { signal: controller.signal });
    await Promise.resolve();
    expect(changes).toBe(1);

    controller.abort();
    expect(tools.list().map((tool) => tool.name)).toEqual(["add"]);
    first.unregister();
    modelContext.registerTool(add);
    first.unregister();
    expect(tools.list().map((tool) => tool.name)).toEqual(["add"]);
    modelContext.unregisterTool("add");
    modelContext.registerTool(add, { signal: AbortSignal.abort() });
    expect(tools.list()).toEqual([]);
  });
});

describe("calls from the app to the page's tools", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function setup() {
    const sent: SiteToolCallMessage[] = [];
    const listed: EmbedTool[][] = [];
    const relay = new ToolRelay({ postToPage: (message) => sent.push(message), onTools: (tools) => listed.push(tools) });
    relay.pageShown();
    const ask = (id: string, name = "add") => relay.call({ type: "call", id, name, arguments: {} });
    return { sent, listed, relay, ask };
  }
  const tools = [{ name: "add", description: "Adds" }];

  it("reach the page once, and are answered once", async () => {
    const { sent, relay, ask } = setup();
    relay.setTools(tools);
    const answer = ask("a");
    expect(sent).toHaveLength(1);
    relay.setResult({ id: 999, ok: true, result: "someone else's" });
    relay.setResult({ id: sent[0]!.id, ok: true, result: 3 });
    relay.setResult({ id: sent[0]!.id, ok: true, result: 4 });
    expect(await answer).toEqual({ type: "call-result", id: "a", ok: true, result: 3 });
  });

  it("are answered when the tool never does, when its page goes, and when its answer is no good", async () => {
    const { sent, relay, ask } = setup();
    relay.setTools(tools);
    const never = ask("never");
    vi.advanceTimersByTime(TOOL_CALL_TIMEOUT_MS);
    expect(await never).toMatchObject({ id: "never", ok: false, error: expect.stringContaining("within a minute") });

    const big = ask("big");
    relay.setResult({ id: sent.at(-1)!.id, ok: true, result: "x".repeat(EMBED_LIMITS.callJsonChars) });
    expect(await big).toMatchObject({ ok: false, error: expect.stringContaining("too large") });

    const failed = ask("failed");
    relay.setResult({ id: sent.at(-1)!.id, ok: false, error: { not: "text" } });
    expect(await failed).toMatchObject({ ok: false, error: "The tool failed." });

    const reloaded = ask("reloaded");
    relay.pageGone();
    expect(await reloaded).toMatchObject({ ok: false, error: expect.stringContaining("reloaded") });

    const closed = ask("closed");
    relay.close();
    expect(await closed).toMatchObject({ ok: false, error: "The page is no longer open." });
  });

  it("wait a moment for a page that just loaded to register the tool", async () => {
    const { sent, relay, ask } = setup();
    const early = ask("early");
    const missing = ask("missing", "nope");
    expect(sent).toEqual([]);
    relay.setTools(tools);
    expect(sent.map((message) => message.name)).toEqual(["add"]);
    relay.setResult({ id: sent[0]!.id, ok: true });
    expect(await early).toMatchObject({ ok: true });
    vi.advanceTimersByTime(TOOL_REGISTRATION_GRACE_MS);
    expect(await missing).toMatchObject({ ok: false, error: "The page has no tool 'nope'." });
    expect(await ask("later", "nope")).toMatchObject({ ok: false });
  });

  it("are refused past what a page may have running", async () => {
    const { relay, ask } = setup();
    relay.setTools(tools);
    const running = Array.from({ length: EMBED_LIMITS.pendingCalls }, (_, i) => ask(`r${i}`));
    expect(await ask("surplus")).toMatchObject({ id: "surplus", ok: false, error: expect.stringContaining("Too many") });
    relay.close();
    expect(await Promise.all(running)).toHaveLength(EMBED_LIMITS.pendingCalls);
  });

  it("never list what a page made up", () => {
    const { listed, relay } = setup();
    relay.setTools([{ name: "add", description: "Adds", secret: 1 }, { name: 7 }, "x"]);
    relay.setTools("nothing");
    expect(listed).toEqual([tools, []]);
  });
});

describe("an embedded page's history", () => {
  function setup() {
    vi.stubGlobal("location", { origin: "https://flamingo.test" });
    const posted: Record<string, unknown>[] = [];
    const loaded: string[] = [];
    const routes: string[] = [];
    const history = new EmbedHistory({
      siteBase: "/sites/org_1/db_1",
      initial: { path: "/", search: "", hash: "" },
      postToPage: (message) => posted.push(message as Record<string, unknown>),
      load: (route) => loaded.push(route.path + route.search),
      onRouteChanged: (route) => routes.push(route.path + route.search),
    });
    return { history, posted, loaded, routes };
  }
  afterEach(() => vi.unstubAllGlobals());

  it("moves within a document without loading it, and between documents by loading", () => {
    const { history, posted, loaded, routes } = setup();
    history.handleLocationMessage({ mode: "push", path: "/", search: "?tab=2", state: { tab: 2 } });
    history.handleHistoryGoMessage(-1);
    expect(posted.at(-1)).toMatchObject({ type: SITE_POPSTATE_MESSAGE, search: "" });
    history.handleHistoryGoMessage(1);
    expect(posted.at(-1)).toMatchObject({ search: "?tab=2", state: { tab: 2 } });
    expect(loaded).toEqual([]);

    history.handleNavigateMessage({ path: "/about" });
    history.handleHistoryGoMessage(-1);
    expect(loaded).toEqual(["/about", "/?tab=2"]);
    history.handleHistoryGoMessage(-99);
    expect(history.route).toMatchObject({ path: "/", search: "" });
    expect(routes.at(-1)).toBe("/");
  });

  it("ignores addresses outside the site and steps that are not", () => {
    const { history, loaded, routes } = setup();
    history.handleNavigateMessage({ path: "//evil.example/" });
    history.handleHistoryGoMessage("back");
    history.handleHistoryGoMessage(NaN);
    history.handleHistoryGoMessage(5);
    expect(loaded.filter((path) => path.includes("evil"))).toEqual([]);
    expect(routes.filter((path) => path.includes("evil"))).toEqual([]);
  });

  it("stays bounded", () => {
    const { history } = setup();
    for (let i = 0; i < 1_000; i++) history.handleLocationMessage({ mode: "push", path: "/", search: `?i=${i}` });
    history.handleHistoryGoMessage(-10_000);
    expect(history.route.search).toBe("?i=800");
  });
});

describe("who is looking at an embedded page", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const MINUTE = 60_000;

  function setup() {
    const seen: string[] = [];
    const app = {
      answer: { ok: true, assertion: "Ada" } as EmbedIdentityAnswer | "silent",
      asked: 0,
      exchange: async (assertion: string) => ({ grant: `${assertion}-${app.asked}`, expiresIn: 900, uid: assertion }),
    };
    const viewer = new EmbedViewer({
      origin: "https://app.example",
      ask: () => {
        app.asked++;
        const { answer } = app;
        if (answer !== "silent") return Promise.resolve(answer);
        return new Promise((resolve) => setTimeout(() => resolve({ ok: false, reason: "unavailable" }), 10_000));
      },
      exchange: (assertion) => app.exchange(assertion),
      onChange: () => seen.push(viewer.status),
    });
    return { app, viewer, seen };
  }

  it("is asked again before access ends, and everything goes on with the new one", async () => {
    const { app, viewer, seen } = setup();
    expect([viewer.status, viewer.current()]).toEqual(["asking", null]);
    const waiting = viewer.ask();
    // Whoever needs it meanwhile gets it once it is there.
    const first = await viewer.credential();
    await waiting;
    expect(first).toContain("Ada-1");
    expect([viewer.status, viewer.uid, viewer.current()]).toEqual(["granted", "Ada", first]);

    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1_000);
    expect(app.asked).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(app.asked).toBe(2);
    expect(viewer.current()).toContain("Ada-2");
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(app.asked).toBeGreaterThan(140);
    expect(app.asked).toBeLessThan(150);
    expect(new Set(seen)).toEqual(new Set(["granted"]));
  });

  it("stays as it was while the app can't say, until access has ended, and is asked for all along", async () => {
    const { app, viewer, seen } = setup();
    await viewer.ask();
    app.answer = "silent";
    await vi.advanceTimersByTimeAsync(15 * MINUTE - 1_000);
    expect(viewer.current()).toContain("Ada-1");
    expect(seen).toEqual(["granted"]);
    await vi.advanceTimersByTimeAsync(31_000);
    expect([viewer.status, viewer.current(), viewer.uid]).toEqual(["unavailable", null, null]);
    const asked = app.asked;
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    // Every half a minute, besides the ten seconds each takes.
    expect(app.asked - asked).toBeGreaterThan(12);
    expect(app.asked - asked).toBeLessThan(18);
    app.answer = { ok: true, assertion: "Ada" };
    await vi.advanceTimersByTimeAsync(41_000);
    expect(viewer.status).toBe("granted");
  });

  it("is an error for whoever needs access when there is none, said as it is", async () => {
    const { app, viewer } = setup();
    for (const [reason, status, code] of [
      ["unavailable", "unavailable", "UPSTREAM_UNAVAILABLE"],
      ["signed-out", "signed-out", "UNAUTHENTICATED"],
      ["not-member", "no-access", "FORBIDDEN_SCOPE"],
    ] as const) {
      app.answer = { ok: false, reason };
      await viewer.ask();
      expect(viewer.status).toBe(status);
      await expect(viewer.credential()).rejects.toMatchObject({ code });
    }
    // Neither is worth asking about again: the app says when somebody signed in, by reloading the frame.
    const { asked } = app;
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(app.asked).toBe(asked);
  });

  it("may turn out to be nobody, or somebody else, the next time", async () => {
    const { app, viewer, seen } = setup();
    await viewer.ask();
    app.answer = { ok: true, assertion: "Bob" };
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(viewer.uid).toBe("Bob");
    app.answer = { ok: false, reason: "signed-out" };
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect([viewer.uid, viewer.current()]).toEqual([null, null]);
    expect(seen).toEqual(["granted", "granted", "signed-out"]);
  });

  it("has no access when Flamingo finds the app speaks of another organization, and may when it can't tell", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app, viewer } = setup();
    const { exchange } = app;
    app.exchange = () => Promise.reject(new FlamingoError("ORG_MISMATCH", "Another one"));
    await viewer.ask();
    expect(viewer.status).toBe("no-access");
    for (const code of ["UNAUTHENTICATED", "RATE_LIMITED", "UPSTREAM_UNAVAILABLE", "INTERNAL_ERROR"] as const) {
      app.exchange = () => Promise.reject(new FlamingoError(code, "Not now"));
      await viewer.ask();
      expect(viewer.status).toBe("unavailable");
    }
    app.exchange = exchange;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(viewer.status).toBe("granted");
    warn.mockRestore();
  });

  it("is asked at once when Flamingo refuses access that worked, but not over and over", async () => {
    const { app, viewer, seen } = setup();
    await viewer.ask();
    const first = viewer.current()!;
    await vi.advanceTimersByTimeAsync(MINUTE);
    viewer.refused(first);
    expect([viewer.status, viewer.current()]).toEqual(["asking", null]);
    const second = await viewer.credential();
    expect(second).toContain("Ada-2");
    // Late news about the one before.
    viewer.refused(first);
    expect(viewer.current()).toBe(second);

    viewer.refused(second);
    expect(viewer.status).toBe("unavailable");
    await expect(viewer.credential()).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(app.asked).toBe(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(app.asked).toBe(3);
    expect(seen).toEqual(["granted", "asking", "granted", "unavailable", "granted"]);
  });

  it("is asked for on waking up from a sleep that outlasted access", async () => {
    const { app, viewer, seen } = setup();
    await viewer.ask();
    vi.setSystemTime(Date.now() + 8 * 60 * MINUTE);
    expect(viewer.current()).toBeNull();
    expect(await viewer.credential()).toContain("Ada-2");
    vi.setSystemTime(Date.now() + 8 * 60 * MINUTE);
    // Nobody needs it, and it is noticed all the same.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(viewer.current()).toContain("Ada-3");
    expect(app.asked).toBe(3);
    expect(seen).toEqual(["granted", "asking", "granted", "asking", "granted"]);
  });
});

describe("outside APIs in an embedded page", () => {
  it("work with the organization's credentials, and never ask the viewer for an account", async () => {
    const api = (id: string, more: Partial<SiteApiStatus>) => ({ id, name: null, hosts: [], auth: "headers", tokens: null, connected: null, connectUrl: null, ...more });
    const apis = new ApiConnections({
      config: { apiBase: "/v1/orgs/org_1/sites/db_1", databaseId: "db_1" },
      access: {
        canConnectAccounts: false,
        fetch: async () => Response.json({ apis: [api("shared", {}), api("mine", { auth: "oauth2", connected: false }), api("pending", { needsGrant: true })] }),
        site: () => Promise.reject(new Error("unused")),
        siteOnce: () => { throw new Error("unused"); },
      },
      isSharedViewActive: () => false,
    });
    expect(await apis.requireReady("shared")).toMatchObject({ id: "shared" });
    for (const attempt of [
      () => apis.requireReady("mine"),
      () => apis.requireReady("pending"),
      () => apis.connect("mine"),
      () => apis.disconnect("mine"),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE", message: expect.stringContaining("inside another app") });
    }
    await expect(apis.requireReady("nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
