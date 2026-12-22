import { describe, expect, it } from "vitest";
import {
  boundedJson,
  EMBED_LIMITS,
  EMBED_PROTOCOL,
  parseEmbedHostMessage,
  parseEmbedInit,
  parseEmbedOrigin,
  parseEmbedTools,
  parsePromptSuggestion,
} from "./embed.ts";

const init = (over: Record<string, unknown> = {}) => ({
  protocol: EMBED_PROTOCOL,
  type: "init",
  appearance: "dark",
  tokens: { background: "#111" },
  context: { threadId: "t1", title: "Thread" },
  ...over,
});

describe("parseEmbedOrigin", () => {
  it("takes web origins and the desktop app's, exactly as browsers write them", () => {
    for (const origin of [
      "https://acme.d7.semistrict.com",
      "http://localhost:5733",
      "http://[::1]:3773",
      "http://studio.tailnet.ts.net:3773",
      "dockyard7://app",
      "dockyard7-dev://app",
    ]) {
      expect(parseEmbedOrigin(origin)).toBe(origin);
    }
  });

  it("refuses what a viewer could not decide about", () => {
    for (const origin of [
      "null", "", "file://", "https://a.example/", "https://a.example:443", "https://u@a.example", "ftp://a.example",
      "dockyard7://app/path", "dockyard7://", "other-app://app", "data:text/html,x", `https://${"a".repeat(300)}.example`, null, {},
    ]) {
      expect(parseEmbedOrigin(origin)).toBeNull();
    }
  });
});

describe("parseEmbedInit", () => {
  it("reads the app's look and context", () => {
    expect(parseEmbedInit(init())).toEqual({
      appearance: "dark",
      tokens: { background: "#111" },
      context: { threadId: "t1", title: "Thread" },
    });
  });

  it("is null for anything else", () => {
    for (const data of [null, "init", [], init({ protocol: "flamingo-embed-v2" }), init({ type: "ready" }), init({ appearance: "blue" })]) {
      expect(parseEmbedInit(data)).toBeNull();
    }
  });

  it("leaves out tokens that could leave their declaration or load something", () => {
    const tokens = {
      ok: "oklch(0.2 0 0)",
      break: "red; } body { display: none",
      load: "url(https://evil.example/x)",
      set: "image-set('x' 1x)",
      comment: "red /* x",
      escape: "\\75rl(x)",
      long: "x".repeat(EMBED_LIMITS.tokenValueChars + 1),
      number: 4,
      "bad name": "red",
      "": "red",
    };
    expect(parseEmbedInit(init({ tokens }))?.tokens).toEqual({ ok: "oklch(0.2 0 0)" });
    const many = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`t${i}`, "red"]));
    expect(Object.keys(parseEmbedInit(init({ tokens: many }))!.tokens)).toHaveLength(EMBED_LIMITS.tokens);
  });

  it("cuts long context, and does without a missing one", () => {
    const long = parseEmbedInit(init({ context: { threadId: "x".repeat(9_999), title: "y".repeat(9_999) } }))!;
    expect(long.context.threadId).toHaveLength(EMBED_LIMITS.contextIdChars);
    expect(long.context.title).toHaveLength(EMBED_LIMITS.contextTitleChars);
    expect(parseEmbedInit(init({ context: 7 }))!.context).toEqual({ threadId: "", title: "" });
  });
});

describe("parseEmbedHostMessage", () => {
  it("reads calls, copies and themes", () => {
    expect(parseEmbedHostMessage({ type: "call", id: "1", name: "add", arguments: { a: 1 }, extra: true })).toEqual({
      ok: true,
      message: { type: "call", id: "1", name: "add", arguments: { a: 1 } },
    });
    expect(parseEmbedHostMessage({ type: "clone", id: "2", name: " Fork ", key: "k" })).toEqual({
      ok: true,
      message: { type: "clone", id: "2", name: "Fork", key: "k" },
    });
    expect(parseEmbedHostMessage({ type: "theme", appearance: "light" })).toEqual({
      ok: true,
      message: { type: "theme", appearance: "light", tokens: {} },
    });
  });

  it("reads who is looking, and takes any answer it can't make out for not being able to say", () => {
    const read = (answer: Record<string, unknown>) => parseEmbedHostMessage({ type: "identity", id: "1", ...answer });
    const says = (answer: Record<string, unknown>) => ({ ok: true, message: { type: "identity", id: "1", ...answer } });
    expect(read({ ok: true, assertion: "a.b.c", extra: 1 })).toEqual(says({ ok: true, assertion: "a.b.c" }));
    for (const reason of ["signed-out", "not-member", "unavailable"]) {
      expect(read({ ok: false, reason })).toEqual(says({ ok: false, reason }));
    }
    for (const answer of [
      {},
      { ok: true },
      { ok: true, assertion: "" },
      { ok: true, assertion: { jwt: "a.b.c" } },
      { ok: true, assertion: "x".repeat(EMBED_LIMITS.assertionChars + 1) },
      { ok: "true", assertion: "a.b.c" },
      { ok: false, reason: "tired" },
      { reason: "signed-out" },
    ]) {
      expect(read(answer)).toEqual(says({ ok: false, reason: "unavailable" }));
    }
    expect(parseEmbedHostMessage({ type: "identity", ok: true, assertion: "a.b.c" })).toBeNull();
  });

  it("answers malformed requests that say who is waiting, and ignores the rest", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const bad of [
      { type: "call", id: "1" },
      { type: "call", id: "1", name: "x".repeat(EMBED_LIMITS.toolNameChars + 1) },
      { type: "call", id: "1", name: "add", arguments: [1] },
      { type: "call", id: "1", name: "add", arguments: cyclic },
      { type: "call", id: "1", name: "add", arguments: { text: "x".repeat(EMBED_LIMITS.callJsonChars) } },
    ]) {
      expect(parseEmbedHostMessage(bad)).toMatchObject({ ok: false, reply: { type: "call-result", id: "1", ok: false } });
    }
    for (const bad of [{ name: 4, key: "k" }, { name: "Fork" }, { name: "Fork", key: "x".repeat(EMBED_LIMITS.keyChars + 1) }]) {
      expect(parseEmbedHostMessage({ type: "clone", id: "2", ...bad })).toMatchObject({
        ok: false,
        reply: { type: "clone-result", id: "2", ok: false },
      });
    }
    for (const bad of [
      null, 4, "call", [], {}, { type: "query", id: "1" }, { type: "call", name: "add" }, { type: "theme", appearance: 1 },
      { type: "call", id: "x".repeat(EMBED_LIMITS.idChars + 1), name: "add" }, { type: "clone", id: 7, name: "x", key: "k" },
    ]) {
      expect(parseEmbedHostMessage(bad)).toBeNull();
    }
  });
});

describe("parseEmbedTools", () => {
  it("keeps what a tool is, and nothing else", () => {
    expect(
      parseEmbedTools([
        { name: "add", description: "Adds", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, evil: 1 }, execute: 1 },
      ]),
    ).toEqual([{ name: "add", description: "Adds", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }]);
  });

  it("leaves out malformed, oversized, duplicate and surplus tools", () => {
    expect(
      parseEmbedTools([
        null,
        { name: "" },
        { name: " padded " },
        { name: "x".repeat(EMBED_LIMITS.toolNameChars + 1) },
        { name: "big", inputSchema: { x: "x".repeat(EMBED_LIMITS.toolSchemaChars) } },
        { name: "one", description: "x".repeat(9_999) },
        { name: "one", description: "again" },
      ]),
    ).toEqual([{ name: "one", description: "x".repeat(EMBED_LIMITS.toolDescriptionChars) }]);
    expect(parseEmbedTools(Array.from({ length: 200 }, (_, i) => ({ name: `t${i}` })))).toHaveLength(EMBED_LIMITS.tools);
    expect(parseEmbedTools({ length: 3 })).toEqual([]);
  });
});

describe("parsePromptSuggestion", () => {
  it("trims, and refuses empty or oversized text rather than cutting it", () => {
    expect(parsePromptSuggestion("  Fix it  ", "  Fix  ")).toEqual({ text: "Fix it", label: "Fix" });
    expect(parsePromptSuggestion("Fix it", 7)).toEqual({ text: "Fix it" });
    expect(parsePromptSuggestion("x", "y".repeat(500))!.label).toHaveLength(EMBED_LIMITS.promptLabelChars);
    for (const text of ["", "   ", "x".repeat(EMBED_LIMITS.promptChars + 1), 7, null]) {
      expect(parsePromptSuggestion(text, "label")).toBeNull();
    }
  });
});

describe("boundedJson", () => {
  it("copies plain data within its limit", () => {
    expect(boundedJson({ a: [1, undefined], f: () => 1 }, 100)).toEqual({ value: { a: [1, null] } });
    expect(boundedJson(undefined, 100)).toEqual({ value: null });
    expect(boundedJson("x".repeat(100), 100)).toBeUndefined();
    expect(boundedJson(10n, 100)).toBeUndefined();
  });
});
