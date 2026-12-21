import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMBED_LIMITS,
  SITE_POPSTATE_MESSAGE,
  SITE_TOOL_CALL_MESSAGE,
  type EmbedTool,
  type SiteToolCallMessage,
} from "@flamingo/protocol";
import { GrantStore } from "../src/browser/embed/grant-store.ts";
import { EmbedHistory } from "../src/browser/embed/history.ts";
import { TOOL_CALL_TIMEOUT_MS, TOOL_REGISTRATION_GRACE_MS, ToolRelay } from "../src/browser/embed/tool-relay.ts";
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

describe("the grants a browser holds", () => {
  /** `localStorage`: its keys are its own properties, its methods are not. */
  class FakeStorage {
    [key: string]: unknown;
    getItem(key: string) {
      return (this[key] as string | undefined) ?? null;
    }
    setItem(key: string, value: string) {
      this[key] = value;
    }
    removeItem(key: string) {
      delete this[key];
    }
  }
  afterEach(() => vi.unstubAllGlobals());
  const later = () => Date.now() + 60_000;

  it("are kept per app and organization, until they run out or are dropped", () => {
    vi.stubGlobal("localStorage", new FakeStorage());
    new GrantStore("https://a.example").put("org_1", { grant: "g1", expiresAt: later() });
    // Another panel of the same app has it too; another app, or organization, does not.
    const panel = new GrantStore("https://a.example");
    expect(panel.get("org_1")?.grant).toBe("g1");
    expect(new GrantStore("https://b.example").get("org_1")).toBeNull();
    expect(panel.get("org_2")).toBeNull();

    panel.put("acme", { grant: "g1", expiresAt: later() });
    panel.put("org_2", { grant: "g2", expiresAt: later() });
    panel.drop("g1");
    expect([panel.get("org_1"), panel.get("acme"), panel.get("org_2")?.grant]).toEqual([null, null, "g2"]);
    panel.put("org_3", { grant: "g3", expiresAt: Date.now() - 1 });
    expect(panel.get("org_3")).toBeNull();
  });

  it("survive storage that is missing or holds something else", () => {
    vi.stubGlobal("localStorage", undefined);
    const store = new GrantStore("https://a.example");
    store.put("org_1", { grant: "g1", expiresAt: later() });
    expect(store.get("org_1")?.grant).toBe("g1");
    store.drop("g1");
    expect(store.get("org_1")).toBeNull();

    const storage = new FakeStorage();
    vi.stubGlobal("localStorage", storage);
    for (const value of ["{", "7", '{"grant":7}']) {
      storage["flamingo:embed-grant:https://a.example:org_1"] = value;
      expect(store.get("org_1")).toBeNull();
    }
  });
});
