import { describe, expect, it, vi } from "vitest";
import { newMessagePortRpcSession, RpcTarget, type RpcStub } from "capnweb";
import {
  FlamingoError,
  type ApiAccessRequestOptions,
  type LiveQueryServerFrame,
  type LiveQuerySubscribeFrame,
  type PageApiStatus,
  type RecordEnvelope,
  type SiteBridgeApi,
} from "@flamingo/protocol";
import { BridgeTransport, createSiteClient, FlamingoClient } from "./index.ts";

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

/** Stands in for the shell's SiteBridge on the other end of the MessagePort. */
class FakeShellBridge extends RpcTarget {
  uploads: Array<{ filename: string; mimeType: string; bytes: number[]; blob?: true }> = [];
  closed: string[] = [];
  cache = new Map<string, string>();
  subscribedFrames: LiveQuerySubscribeFrame[] = [];
  openedUrls: string[] = [];

  info() {
    return {
      orgId: "org_1",
      databaseId: "db_1",
      databaseName: "Test DB",
      viewer: { uid: "usr_1", name: "Ada", principalType: "user" as const },
    };
  }

  discover = vi.fn(async (): Promise<PageApiStatus[]> => []);
  requestAccessSpy = vi.fn(
    async (apiId: string, _options?: ApiAccessRequestOptions): Promise<PageApiStatus> => ({
      id: apiId,
      name: apiId,
      hosts: ["api.github.com"],
      auth: "connection",
      tokens: "viewer",
      connected: true,
      connectUrl: null,
      grantState: "ready",
      resources: [],
    }),
  );

  apis() {
    return this.discover();
  }

  requestApiAccess(apiId: string, options?: ApiAccessRequestOptions): Promise<PageApiStatus> {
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
    const pending = Promise.withResolvers<PageApiStatus[]>();
    const apis = shell.discover.mockReturnValueOnce(pending.promise);
    await withShell(shell, async ({ db, site }) => {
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
    const pending = Promise.withResolvers<PageApiStatus[]>();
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

  it("forwards site.apis.open(name).requestAccess(...) and clears cached discovery", async () => {
    const shell = new FakeShellBridge();
    const initialList = Promise.withResolvers<PageApiStatus[]>();
    const githubStatus: PageApiStatus = {
      id: "github",
      provider: "github",
      name: "GitHub",
      hosts: ["api.github.com"],
      auth: "connection",
      tokens: "viewer",
      connected: true,
      connectUrl: null,
      grantState: "ready",
      resources: [{ kind: "repo", id: "acme/app", label: "acme/app" }],
      availableResourceTypes: ["repo"],
    };
    shell.discover.mockReturnValueOnce(initialList.promise).mockResolvedValue([githubStatus]);
    shell.requestAccessSpy.mockResolvedValue(githubStatus);

    await withShell(shell, async ({ site }) => {
      // Capability-only API: no ID-based site.apis.request shorthand.
      expect("request" in site.apis).toBe(false);

      const github = site.apis.open("github");
      // Initial prefetch is still pending when requestAccess runs.
      const res1 = await github.requestAccess({
        resource: { kind: "repo" },
        reason: "Show open pull requests for your chosen repo.",
      });
      expect(res1).toEqual(githubStatus);
      expect(shell.requestAccessSpy).toHaveBeenCalledWith("github", {
        resource: { kind: "repo" },
        reason: "Show open pull requests for your chosen repo.",
      });

      // Cached pending discovery was cleared, so list() issues a fresh bridge.apis() call.
      const freshList = await site.apis.list();
      expect(freshList).toEqual([githubStatus]);
      expect(shell.discover).toHaveBeenCalledTimes(2);

      // Multi-select resource options forward cleanly through the capability.
      const res2 = await github.requestAccess({
        resource: { kind: "repo", multiple: true },
        reason: "Monitor releases.",
      });
      expect(res2).toEqual(githubStatus);
      expect(shell.requestAccessSpy).toHaveBeenLastCalledWith("github", {
        resource: { kind: "repo", multiple: true },
        reason: "Monitor releases.",
      });

      // open(name).status() resolves the matching API entry directly.
      await expect(github.status()).resolves.toEqual(githubStatus);

      initialList.resolve([]);
    });
  });

  it("fetches fresh status in site.apis.open(name).status() and normalizes requestAccess RPC errors", async () => {
    const shell = new FakeShellBridge();
    const githubStatus: PageApiStatus = {
      id: "github",
      provider: "github",
      name: "GitHub",
      hosts: ["api.github.com"],
      auth: "connection",
      tokens: "viewer",
      connected: false,
      connectUrl: null,
      grantState: "needs_connect",
      resources: [],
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
});
