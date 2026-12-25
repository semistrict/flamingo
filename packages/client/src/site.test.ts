import { describe, expect, it, vi } from "vitest";
import { newMessagePortRpcSession, RpcTarget, type RpcStub } from "capnweb";
import {
  FlamingoError,
  type ApiAccessRequestOptions,
  type LiveQueryServerFrame,
  type LiveQuerySubscribeFrame,
  type PresenceServerFrame,
  type SiteApiStatus,
  type RecordEnvelope,
  type SiteBridgeApi,
} from "@flamingo/protocol";
import { BridgeTransport, createSiteClient, FlamingoClient, type SiteHost } from "./index.ts";

function record(collection: string, data: Record<string, unknown>): RecordEnvelope {
  return {
    id: "rec_1",
    path: `${collection}/rec_1`,
    collection,
    version: 1,
    createdAt: "2026-12-05T00:00:00.000Z",
    updatedAt: "2026-12-05T00:00:00.000Z",
    ownerId: "usr_1",
    sessionId: null,
    createdBy: null,
    updatedBy: null,
    data,
  };
}

class FakeSiteDatabase extends RpcTarget {
  async create(collection: string, data: Record<string, unknown>) {
    return record(collection, data);
  }
}

class FakeSubscription extends RpcTarget {
  constructor(private readonly onClose: () => void) {
    super();
  }
  close() {
    this.onClose();
  }
}

class FakePresenceRoom extends RpcTarget {
  constructor(
    private readonly onUpdate: (state: Record<string, unknown>, merge: boolean) => void,
    private readonly onBroadcast: (event: string, payload?: unknown, includeSelf?: boolean) => void,
    private readonly onClose: () => void,
  ) {
    super();
  }
  updateState(state: Record<string, unknown>, merge: boolean) {
    this.onUpdate(state, merge);
  }
  broadcast(event: string, payload?: unknown, includeSelf?: boolean) {
    this.onBroadcast(event, payload, includeSelf);
  }
  close() {
    this.onClose();
  }
}

/** Stands in for the shell's SiteBridge on the other end of the MessagePort. */
class FakeShellBridge extends RpcTarget {
  uploads: Array<{ filename: string; mimeType: string; bytes: number[]; blob?: true }> = [];
  closed: string[] = [];
  cache = new Map<string, string>();
  subscribedFrames: LiveQuerySubscribeFrame[] = [];
  openedUrls: string[] = [];
  readUrls: string[] = [];
  presenceJoins: Array<{ room: string; initialState?: Record<string, unknown> }> = [];
  presenceUpdates: Array<{ room: string; state: Record<string, unknown>; merge: boolean }> = [];
  presenceBroadcasts: Array<{ room: string; event: string; payload?: unknown; includeSelf?: boolean }> = [];
  presenceClosed: string[] = [];

  info() {
    return {
      orgId: "org_1",
      siteId: "site_1",
      siteName: "Test Site",
      viewer: { uid: "usr_1", name: "Ada", principalType: "user" as const },
    };
  }

  async readFile(url: string) {
    this.readUrls.push(url);
    return new Uint8Array([1, 2, 3]);
  }

  discover = vi.fn(async (): Promise<SiteApiStatus[]> => []);
  requestAccessSpy = vi.fn(
    async (apiId: string, _options?: ApiAccessRequestOptions): Promise<SiteApiStatus> => ({
      id: apiId,
      name: apiId,
      hosts: ["api.github.com"],
      auth: "connection",
      tokens: "viewer",
      connected: true,
      connectUrl: null,
      grantState: "ready",
    }),
  );

  apis() {
    return this.discover();
  }

  requestApiAccess(apiId: string, options?: ApiAccessRequestOptions): Promise<SiteApiStatus> {
    return this.requestAccessSpy(apiId, options);
  }

  async open(url: string): Promise<void> {
    this.openedUrls.push(url);
  }

  database() {
    return new FakeSiteDatabase();
  }

  async uploadAsset(data: Blob | Uint8Array, filename: string, mimeType: string) {
    // A page's Blob reaches the shell as a Blob, which the shell uploads part by part.
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer());
    this.uploads.push({ filename, mimeType, bytes: [...bytes], ...(data instanceof Blob ? { blob: true as const } : {}) });
    return { $asset: "ast_1" };
  }

  async subscribe(frame: LiveQuerySubscribeFrame, onFrame: (frame: LiveQueryServerFrame) => void) {
    this.subscribedFrames.push(frame);
    const callback = (onFrame as unknown as RpcStub<(frame: LiveQueryServerFrame) => void>).dup();
    queueMicrotask(() => {
      if (frame.afterSeq !== undefined) {
        void callback({ op: "subscribed", subId: frame.subId, queryHash: `col:${frame.collection}:{}` });
        void callback({ op: "synced", subId: frame.subId, seq: frame.afterSeq });
      } else {
        void callback({ op: "snapshot", subId: frame.subId, seq: 7, records: [record(frame.collection, { title: "a" })] });
      }
    });
    return new FakeSubscription(() => {
      this.closed.push(frame.subId);
      callback[Symbol.dispose]();
    });
  }

  async joinPresence(
    room: string,
    initialState: Record<string, unknown> | undefined,
    onFrame: (frame: PresenceServerFrame) => void,
  ) {
    this.presenceJoins.push({ room, initialState });
    const callback = (onFrame as unknown as RpcStub<(frame: PresenceServerFrame) => void>).dup();
    queueMicrotask(() => {
      void callback({
        op: "presence_snapshot",
        room,
        selfPeerId: "sock_self",
        peers: [
          {
            peerId: "sock_self",
            uid: "usr_1",
            name: "Ada",
            initials: "AD",
            joinedAt: 1,
            updatedAt: 1,
            state: initialState ?? {},
          },
          {
            peerId: "sock_bob",
            uid: "usr_2",
            name: "Bob",
            initials: "BO",
            joinedAt: 2,
            updatedAt: 2,
            state: { cursor: { x: 12, y: 34 } },
          },
        ],
      });
    });
    return new FakePresenceRoom(
      (state, merge) => {
        this.presenceUpdates.push({ room, state, merge });
      },
      (event, payload, includeSelf) => {
        this.presenceBroadcasts.push({ room, event, payload, includeSelf });
        void callback({
          op: "presence_event",
          room,
          peerId: "sock_bob",
          uid: "usr_2",
          name: "Bob",
          event,
          payload,
          sentAt: 99,
        });
      },
      () => {
        this.presenceClosed.push(room);
        callback[Symbol.dispose]();
      },
    );
  }

  async cacheGet(key: string): Promise<string | null> {
    return this.cache.get(key) ?? null;
  }

  async cacheSet(key: string, value: string): Promise<void> {
    this.cache.set(key, value);
  }

  async cacheDelete(key: string): Promise<void> {
    this.cache.delete(key);
  }

  async cacheClear(): Promise<void> {
    this.cache.clear();
  }
}

function connect(shell: FakeShellBridge): FlamingoClient {
  const channel = new MessageChannel();
  newMessagePortRpcSession(channel.port1, shell);
  return new FlamingoClient(new BridgeTransport(newMessagePortRpcSession<SiteBridgeApi>(channel.port2)));
}

describe("BridgeTransport (hosted pages over a MessagePort)", () => {
  it("runs database calls, uploads assets on write, and streams live queries through the shell", async () => {
    const shell = new FakeShellBridge();
    const db = connect(shell);

    const { Asset } = await import("./index.ts");
    const created = await db.collection("notes").create({
      text: "hi",
      file: Asset.fromBytes(new Uint8Array([1, 2, 3]), "a.bin"),
    });
    expect(created.data).toEqual({ text: "hi", file: { $asset: "ast_1" } });
    expect(shell.uploads).toEqual([{ filename: "a.bin", mimeType: "application/octet-stream", bytes: [1, 2, 3] }]);
    await db.collection("notes").create({ file: Asset.fromBlob(new Blob([new Uint8Array([4, 5])]), "b.bin") });
    expect(shell.uploads[1]).toEqual({ filename: "b.bin", mimeType: "application/octet-stream", bytes: [4, 5], blob: true });
    await db.collection("notes").create({ file: Asset.fromFile(new File([new Uint8Array([6])], "chosen.png", { type: "image/png" })) });
    expect(shell.uploads[2]).toEqual({ filename: "chosen.png", mimeType: "image/png", bytes: [6], blob: true });

    const snapshots: Array<{ titles: unknown[]; seq: number }> = [];
    const unsubscribe = await new Promise<() => void>((resolve) => {
      const stop = db.collection("notes").subscribe(
        {},
        {
          onSnapshot: (records, seq) => {
            snapshots.push({ titles: records.map((r) => r.data.title), seq });
            resolve(stop);
          },
        },
      );
    });
    expect(snapshots).toEqual([{ titles: ["a"], seq: 7 }]);
    unsubscribe();
    await expect.poll(() => shell.closed.length).toBe(1);
  });

  it("joins presence rooms over the shell bridge capability and forwards updates, broadcasts, and close", async () => {
    const shell = new FakeShellBridge();
    const db = connect(shell);

    const room = db.presence<{ cursor: { x: number; y: number } | null }>("board:1", {
      initialState: { cursor: null },
      throttleMs: 0,
    });

    await expect.poll(() => room.getSnapshot().status).toBe("connected");
    expect(room.getSnapshot().others).toHaveLength(1);
    expect(room.getSnapshot().others[0]?.name).toBe("Bob");

    const received: Array<{ event: string; payload: unknown }> = [];
    room.onEvent("reaction", (msg) => received.push({ event: msg.event, payload: msg.payload }));

    room.update({ cursor: { x: 50, y: 80 } });
    room.broadcast("reaction", { emoji: "🎉" });

    await expect.poll(() => shell.presenceUpdates.length).toBe(1);
    expect(shell.presenceUpdates).toEqual([{ room: "board:1", state: { cursor: { x: 50, y: 80 } }, merge: true }]);
    await expect.poll(() => received.length).toBe(1);
    expect(received).toEqual([{ event: "reaction", payload: { emoji: "🎉" } }]);

    room.close();
    await expect.poll(() => shell.presenceClosed).toEqual(["board:1"]);
  });

  it("refuses organization operations: pages only reach their own database", async () => {
    const db = connect(new FakeShellBridge());
    await expect(db.org.overview()).rejects.toThrow(
      "Hosted pages can only use their own database; organization operations are not available.",
    );
  });

  it("persists live query snapshots through the shell cache over MessagePort and resumes with afterSeq on reload", async () => {
    const shell = new FakeShellBridge();

    // First page load: gets snapshot seq 7 and caches it via SiteBridge.cacheSet
    const db1 = connect(shell);
    const q1 = db1.collection("notes").live();
    await expect.poll(() => q1.getSnapshot().status).toBe("live");
    expect(q1.getSnapshot().records.map((r) => r.data.title)).toEqual(["a"]);
    await expect.poll(() => shell.cache.size).toBe(1);
    q1.close();

    // Second page load (fresh client, same shell cache): hydrates from MessagePort cache and resumes with afterSeq: 7
    const db2 = connect(shell);
    const q2 = db2.collection("notes").live();
    await expect.poll(() => q2.getSnapshot().status).toBe("live");
    expect(q2.getSnapshot().records.map((r) => r.data.title)).toEqual(["a"]);
    expect(shell.subscribedFrames[1]).toMatchObject({
      collection: "notes",
      afterSeq: 7,
      includeInitial: false,
    });
    q2.close();
  });

  async function withShell(shell: FakeShellBridge, run: (client: Awaited<ReturnType<typeof createSiteClient>>) => Promise<void>) {
    vi.stubGlobal("location", new URL("https://flamingo.test/sandbox/tok/index.html"));
    vi.stubGlobal("parent", {
      postMessage(_data: unknown, _origin: string, transfer: Transferable[]) {
        newMessagePortRpcSession(transfer[0] as MessagePort, shell);
      },
    });
    try {
      await run(await createSiteClient({ timeoutMs: 2000 }));
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it("starts live queries while API discovery is pending and shares the pending list", async () => {
    const shell = new FakeShellBridge();
    const pending = Promise.withResolvers<SiteApiStatus[]>();
    const apis = shell.discover.mockReturnValueOnce(pending.promise);
    await withShell(shell, async ({ db, site }) => {
      expect(site.db).toBe(db);
      const list = site.apis.list();
      const notes = db.collection("notes").live();
      try {
        await expect.poll(() => notes.getSnapshot().status).toBe("live");
        expect(apis).toHaveBeenCalledTimes(1);
        expect(typeof site.apis.open("example").fetch).toBe("function");
      } finally {
        notes.close();
        pending.resolve([]);
      }
      await expect(list).resolves.toEqual([]);
      await site.apis.list();
      expect(apis).toHaveBeenCalledTimes(2);
    });
  });

  it("keeps the database usable and allows a retry after discovery fails", async () => {
    const shell = new FakeShellBridge();
    const pending = Promise.withResolvers<SiteApiStatus[]>();
    shell.discover.mockReturnValueOnce(pending.promise);
    await withShell(shell, async ({ site, db }) => {
      const list = site.apis.list();
      await expect.poll(() => shell.discover.mock.calls.length).toBe(1);
      pending.reject(new Error("Discovery unavailable"));
      await expect(list).rejects.toThrow("Discovery unavailable");
      await expect(site.apis.list()).resolves.toEqual([]);
      const created = await db.collection("notes").create({ text: "online" });
      expect(created.data).toEqual({ text: "online" });
    });
  });

  it("routes site.open(url) over the MessagePort to the shell bridge (#16588)", async () => {
    const shell = new FakeShellBridge();
    await withShell(shell, async ({ site }) => {
      await site.open("https://example.com/docs");
      await site.open(new URL("https://example.com/guide?ref=1"));
      expect(shell.openedUrls).toEqual([
        "https://example.com/docs",
        "https://example.com/guide?ref=1",
      ]);
    });
  });

  it("reads a file by way of the shell, which gets its whole URL", async () => {
    const shell = new FakeShellBridge();
    vi.stubGlobal("document", { baseURI: "https://flamingo.example/sandbox/token/tasks/" });
    try {
      await withShell(shell, async ({ site }) => {
        expect(await site.readFile("../chair.glb")).toEqual(new Uint8Array([1, 2, 3]));
        await site.readFile(new URL("https://flamingo.example/v1/assets/get/one"));
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(shell.readUrls).toEqual(["https://flamingo.example/sandbox/token/chair.glb", "https://flamingo.example/v1/assets/get/one"]);
  });

  it("forwards site.apis.open(name).requestAccess(...) and clears cached discovery", async () => {
    const shell = new FakeShellBridge();
    const initialList = Promise.withResolvers<SiteApiStatus[]>();
    const githubStatus: SiteApiStatus = {
      id: "github",
      provider: "github",
      name: "GitHub",
      hosts: ["api.github.com"],
      auth: "connection",
      tokens: "viewer",
      connected: true,
      connectUrl: null,
      grantState: "ready",
    };
    shell.discover.mockReturnValueOnce(initialList.promise).mockResolvedValue([githubStatus]);
    shell.requestAccessSpy.mockResolvedValue(githubStatus);

    await withShell(shell, async ({ site }) => {
      // Capability-only API: no ID-based site.apis.request shorthand.
      expect("request" in site.apis).toBe(false);

      const github = site.apis.open("github");
      // Initial prefetch is still pending when requestAccess runs.
      const res1 = await github.requestAccess({
        reason: "Show open pull requests for your repos.",
      });
      expect(res1).toEqual(githubStatus);
      expect(shell.requestAccessSpy).toHaveBeenCalledWith("github", {
        reason: "Show open pull requests for your repos.",
      });

      // Cached pending discovery was cleared, so list() issues a fresh bridge.apis() call.
      const freshList = await site.apis.list();
      expect(freshList).toEqual([githubStatus]);
      expect(shell.discover).toHaveBeenCalledTimes(2);

      // Optional reason forwards cleanly through the capability.
      const res2 = await github.requestAccess({
        reason: "Monitor releases.",
      });
      expect(res2).toEqual(githubStatus);
      expect(shell.requestAccessSpy).toHaveBeenLastCalledWith("github", {
        reason: "Monitor releases.",
      });

      // open(name).status() resolves the matching API entry directly.
      await expect(github.status()).resolves.toEqual(githubStatus);

      initialList.resolve([]);
    });
  });

  it("fetches fresh status in site.apis.open(name).status() and normalizes requestAccess RPC errors", async () => {
    const shell = new FakeShellBridge();
    const githubStatus: SiteApiStatus = {
      id: "github",
      provider: "github",
      name: "GitHub",
      hosts: ["api.github.com"],
      auth: "connection",
      tokens: "viewer",
      connected: false,
      connectUrl: null,
      grantState: "needs_connect",
    };
    shell.discover.mockResolvedValueOnce([]).mockResolvedValueOnce([githubStatus]).mockResolvedValueOnce([githubStatus]);
    shell.requestAccessSpy.mockRejectedValueOnce(
      new Error(JSON.stringify(new FlamingoError("FORBIDDEN_SCOPE", "Stop sharing this tab first.").toEnvelope())),
    );

    await withShell(shell, async ({ site }) => {
      await expect(site.apis.open("github").status()).resolves.toEqual(githubStatus);
      await expect(site.apis.open("missing").status()).resolves.toBeNull();
      expect(shell.discover).toHaveBeenCalledTimes(3);

      await expect(site.apis.open("github").requestAccess()).rejects.toMatchObject({
        name: "FlamingoError",
        code: "FORBIDDEN_SCOPE",
        message: "Stop sharing this tab first.",
      });
    });
  });

  it("exposes site.location, navigate, back/forward/go, and onNavigate via the sandbox history bridge", async () => {
    const shell = new FakeShellBridge();
    const listeners = new Set<(loc: import("./site.ts").SiteLocation) => void>();
    let current = {
      path: "/tasks",
      search: "?filter=open",
      hash: "#top",
      state: { step: 1 } as unknown,
    };
    const makeLoc = (): import("./site.ts").SiteLocation => ({
      ...current,
      params: new URLSearchParams(current.search),
      href: `${current.path}${current.search}${current.hash}`,
    });
    const navCalls: Array<{ to: string; options?: import("./site.ts").SiteNavigateOptions }> = [];
    const goCalls: number[] = [];

    const bridgeKey = Symbol.for("flamingo.siteHistory");
    (globalThis as Record<symbol, unknown>)[bridgeKey] = {
      getLocation: () => makeLoc(),
      navigate: (to: string, options?: import("./site.ts").SiteNavigateOptions) => {
        navCalls.push({ to, options });
        const u = new URL(to, `https://flamingo.invalid${current.path}${current.search}${current.hash}`);
        current = { path: u.pathname, search: u.search, hash: u.hash, state: options?.state ?? null };
        const loc = makeLoc();
        for (const fn of listeners) fn(loc);
      },
      back: () => goCalls.push(-1),
      forward: () => goCalls.push(1),
      go: (delta: number) => goCalls.push(delta),
      subscribe: (fn: (loc: import("./site.ts").SiteLocation) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };

    try {
      await withShell(shell, async ({ site }) => {
        expect(site.location.path).toBe("/tasks");
        expect(site.location.search).toBe("?filter=open");
        expect(site.location.hash).toBe("#top");
        expect(site.location.params.get("filter")).toBe("open");
        expect(site.location.href).toBe("/tasks?filter=open#top");
        expect(site.location.state).toEqual({ step: 1 });

        const seen: string[] = [];
        const unsubscribe = site.onNavigate((loc) => seen.push(`${loc.href}:${JSON.stringify(loc.state)}`));

        site.navigate("/items/42?tab=details#notes", { state: { from: "list" } });
        expect(site.location.path).toBe("/items/42");
        expect(site.location.params.get("tab")).toBe("details");
        expect(site.location.hash).toBe("#notes");
        expect(site.location.state).toEqual({ from: "list" });
        expect(seen).toEqual(['/items/42?tab=details#notes:{"from":"list"}']);

        site.navigate("?tab=comments", { replace: true, state: { replaced: true } });
        expect(navCalls[1]).toEqual({ to: "?tab=comments", options: { replace: true, state: { replaced: true } } });
        expect(seen).toHaveLength(2);

        unsubscribe();
        site.navigate("/after-unsub");
        expect(seen).toHaveLength(2);

        site.back();
        site.forward();
        site.go(-3);
        expect(goCalls).toEqual([-1, 1, -3]);
      });
    } finally {
      delete (globalThis as Record<symbol, unknown>)[bridgeKey];
    }
  });

  it("falls back cleanly to location/history when running outside a sandbox iframe and notifies onNavigate", async () => {
    const shell = new FakeShellBridge();
    let currentUrl = new URL("https://flamingo.test/sandbox/tok/index.html");
    const locMock = {
      get pathname() {
        return currentUrl.pathname;
      },
      get search() {
        return currentUrl.search;
      },
      get hash() {
        return currentUrl.hash;
      },
      get href() {
        return currentUrl.href;
      },
      assign: vi.fn(),
      replace: vi.fn(),
    };
    const historyMock = {
      state: { init: true } as unknown,
      pushState: vi.fn((state: unknown, _unused: string, url?: string | URL | null) => {
        historyMock.state = state;
        if (url) currentUrl = new URL(String(url), currentUrl);
      }),
      replaceState: vi.fn((state: unknown, _unused: string, url?: string | URL | null) => {
        historyMock.state = state;
        if (url) currentUrl = new URL(String(url), currentUrl);
      }),
      back: vi.fn(),
      forward: vi.fn(),
      go: vi.fn(),
    };
    vi.stubGlobal("history", historyMock);
    await withShell(shell, async ({ site }) => {
      // Override location with mutable fallback location mock so pushState/replaceState updates reflect in site.location.
      vi.stubGlobal("location", locMock);
      expect(site.location.path).toBe("/index.html");
      expect(site.location.href).toBe("/index.html");
      expect(site.location.state).toEqual({ init: true });

      const seen: Array<{ href: string; state: unknown }> = [];
      const unsubscribe = site.onNavigate((loc) => seen.push({ href: loc.href, state: loc.state }));

      site.navigate("/next?a=1", { state: { s: 2 } });
      expect(historyMock.pushState).toHaveBeenCalledWith({ s: 2 }, "", "/next?a=1");
      expect(seen).toEqual([{ href: "/next?a=1", state: { s: 2 } }]);

      site.navigate("/replaced", { replace: true, state: { s: 3 } });
      expect(historyMock.replaceState).toHaveBeenCalledWith({ s: 3 }, "", "/replaced");
      expect(seen).toEqual([
        { href: "/next?a=1", state: { s: 2 } },
        { href: "/replaced", state: { s: 3 } },
      ]);

      // Reload navigations delegate to location.assign/replace and do not fire in-page onNavigate.
      site.navigate("/full-reload", { reload: true });
      expect(locMock.assign).toHaveBeenCalledWith("/full-reload");
      expect(seen).toHaveLength(2);

      unsubscribe();
      site.navigate("/after-unsub", { state: { s: 4 } });
      expect(seen).toHaveLength(2);

      site.back();
      site.forward();
      site.go(-2);
      expect(historyMock.back).toHaveBeenCalledTimes(1);
      expect(historyMock.forward).toHaveBeenCalledTimes(1);
      expect(historyMock.go).toHaveBeenCalledWith(-2);
    });
  });

  it("offers site.host everywhere: the app around the page, or nobody", async () => {
    await withShell(new FakeShellBridge(), async ({ site }) => {
      expect(site.host).toMatchObject({ embedded: false, context: null, appearance: null });
      expect(site.host.suggestPrompt("Hello", { label: "Say hello" })).toBe(false);
      expect(site.host.onChange(() => {})).toBeTypeOf("function");

      const host: SiteHost = {
        embedded: true,
        context: { threadId: "t1", title: "Thread" },
        appearance: "dark",
        suggestPrompt: () => true,
        onChange: () => () => {},
      };
      vi.stubGlobal(Symbol.for("flamingo.siteHost") as unknown as string, host);
      expect(site.host).toBe(host);
    });
  });
});
