import { describe, expect, it } from "vitest";
import { newMessagePortRpcSession, RpcTarget, type RpcStub } from "capnweb";
import type { LiveQueryServerFrame, LiveQuerySubscribeFrame, RecordEnvelope, SiteBridgeApi } from "@flamingo/protocol";
import { BridgeTransport, FlamingoClient } from "./index.ts";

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

  apis() {
    return [];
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

  it("routes site.open(url) over the MessagePort to the shell bridge (#16588)", async () => {
    const { createSiteClient } = await import("./site.ts");
    const shell = new FakeShellBridge();
    const g = globalThis as Record<string, unknown>;
    const origParent = g.parent;
    const origLocation = g.location;
    g.location = { href: "https://flamingo.test/sandbox/tok/index.html", pathname: "/sandbox/tok/index.html" };
    g.parent = {
      postMessage(_data: unknown, _origin: string, transfer?: Transferable[]) {
        const port = transfer?.[0] as MessagePort;
        newMessagePortRpcSession(port, shell);
      },
    };
    try {
      const { site } = await createSiteClient({ timeoutMs: 2000 });
      await site.open("https://example.com/docs");
      await site.open(new URL("https://example.com/guide?ref=1"));
      expect(shell.openedUrls).toEqual([
        "https://example.com/docs",
        "https://example.com/guide?ref=1",
      ]);
    } finally {
      g.parent = origParent;
      g.location = origLocation;
    }
  });
});
