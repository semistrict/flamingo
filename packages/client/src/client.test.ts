import { afterEach, describe, expect, it, vi } from "vitest";
import { newHttpBatchRpcResponse, RpcTarget } from "capnweb";
import type { AssetIntentRequest, BatchOperation } from "@flamingo/protocol";
import { createFakeUploadServer } from "@flamingo/protocol/testing";
import { Asset, createClient, op, ref } from "./index.ts";

class FakeDbTarget extends RpcTarget {
  constructor(
    private readonly uploads?: ReturnType<typeof createFakeUploadServer>,
    private readonly onBatch?: (ops: BatchOperation[]) => void,
  ) {
    super();
  }

  async createAssetIntent(req: AssetIntentRequest) {
    if (!this.uploads) throw new Error("no upload server");
    return this.uploads.multipartIntent(req.sizeBytes);
  }

  async create(collection: string, data: Record<string, unknown>) {
    return {
      id: "rec_1",
      path: `${collection}/rec_1`,
      collection,
      version: 1,
      createdAt: "2026-12-04T20:00:00.000Z",
      updatedAt: "2026-12-04T20:00:00.000Z",
      ownerId: "agt_1",
      sessionId: null,
      createdBy: null,
      updatedBy: null,
      data,
    };
  }

  async batch(operations: BatchOperation[]) {
    this.onBatch?.(operations);
    return { results: operations.map((item, i) => ({ index: i, op: item.op })), commitSeq: 7 };
  }
}

class FakeOrgTarget extends RpcTarget {
  constructor(
    private readonly uploads?: ReturnType<typeof createFakeUploadServer>,
    private readonly onBatch?: (ops: BatchOperation[]) => void,
  ) {
    super();
  }

  async database() {
    return new FakeDbTarget(this.uploads, this.onBatch);
  }
}

class FakeRootTarget extends RpcTarget {
  constructor(
    private readonly uploads?: ReturnType<typeof createFakeUploadServer>,
    private readonly onBatch?: (ops: BatchOperation[]) => void,
  ) {
    super();
  }

  async authenticate() {
    return new FakeOrgTarget(this.uploads, this.onBatch);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * A client whose RPC reaches the fake targets and whose uploads reach `uploads` (Cap'n Web's HTTP
 * batches use the global `fetch`, so it is stubbed until the test ends).
 */
function clientWithUploads(uploads: ReturnType<typeof createFakeUploadServer>) {
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    if (req.url.endsWith("/rpc")) return newHttpBatchRpcResponse(req, new FakeRootTarget(uploads));
    return uploads.fetch(input, init);
  }) as typeof globalThis.fetch;
  vi.stubGlobal("fetch", fetch);
  return createClient({ url: "https://api.flamingo.dev", orgId: "org_1", databaseId: "db_1", getToken: () => "t", fetch, cache: false });
}

const PART = 512 * 1024;

function largeFile(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(3 * PART + 999);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7) % 253;
  return bytes;
}

describe("@flamingo/client (Cap'n Web RPC + Assets)", () => {
  it("pipelines authenticate -> database -> create over Cap'n Web HTTP batch and uploads <1MB Asset", async () => {
    const origFetch = globalThis.fetch;
    let rpcCalls = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.url.includes("/assets/upload")) {
        return new Response(JSON.stringify({ assetId: "ast_99" }), { status: 201 });
      }
      if (req.url.endsWith("/rpc")) {
        rpcCalls++;
        return newHttpBatchRpcResponse(req, new FakeRootTarget());
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof globalThis.fetch;

    globalThis.fetch = mockFetch;
    try {
      const db = createClient({
        url: "https://api.flamingo.dev",
        orgId: "tnt_1",
        databaseId: "db_1",
        getToken: () => "token_abc",
        fetch: mockFetch,
      });

      const rec = await db.collection("posts").create({
        title: "Hello Cap'n Web",
        file: Asset.fromBytes(new TextEncoder().encode("tiny"), "note.txt", "text/plain"),
        parent: ref("boards/b1", { onDelete: "cascade" }),
        views: op.inc(1),
      });

      expect(rec.id).toBe("rec_1");
      expect(rec.data.file).toEqual({ $asset: "ast_99" });
      // authenticate + database + create executed in ONE single HTTP round-trip!
      expect(rpcCalls).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("resolves AssetUpload wrappers inside batch() create and update operations before RPC", async () => {
    const uploadedFiles: string[] = [];
    const receivedBatches: BatchOperation[][] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.url.includes("/assets/upload")) {
        const filename = new URL(req.url).searchParams.get("filename") ?? "unknown";
        uploadedFiles.push(filename);
        return new Response(JSON.stringify({ assetId: `ast_${filename.replace(/[^a-z0-9]/gi, "_")}` }), {
          status: 201,
        });
      }
      if (req.url.endsWith("/rpc")) {
        return newHttpBatchRpcResponse(req, new FakeRootTarget(undefined, (ops) => receivedBatches.push(ops)));
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof globalThis.fetch;

    vi.stubGlobal("fetch", mockFetch);
    const db = createClient({
      url: "https://api.flamingo.dev",
      orgId: "tnt_1",
      databaseId: "db_1",
      getToken: () => "token_abc",
      fetch: mockFetch,
      cache: false,
    });

    const posts = db.collection("posts");
    const res = await db.batch([
      posts.opCreate(
        {
          title: "With asset",
          cover: Asset.fromBytes(new TextEncoder().encode("cover"), "cover.png", "image/png"),
        },
        { id: "p_1" },
      ),
      posts.opUpdate("p_2", {
        attachments: [
          { file: Asset.fromBytes(new TextEncoder().encode("doc"), "doc.txt", "text/plain") },
        ],
      }),
      posts.opDelete("p_3"),
    ]);

    expect(res.commitSeq).toBe(7);
    expect(uploadedFiles.sort()).toEqual(["cover.png", "doc.txt"]);
    expect(receivedBatches).toHaveLength(1);
    expect(receivedBatches[0]).toMatchObject([
      {
        op: "create",
        collection: "posts",
        id: "p_1",
        data: { title: "With asset", cover: { $asset: "ast_cover_png" } },
      },
      {
        op: "update",
        path: "posts/p_2",
        data: { attachments: [{ file: { $asset: "ast_doc_txt" } }] },
      },
      {
        op: "delete",
        path: "posts/p_3",
      },
    ]);
  });

  it("uploads a large file in parts from a Blob, retrying a part that failed in a way that may pass", async () => {
    const uploads = createFakeUploadServer({ partBytes: PART });
    uploads.failNext((r) => r.url.endsWith("/2"), () => new Response("busy", { status: 503 }));
    const db = clientWithUploads(uploads);
    const bytes = largeFile();
    const rec = await db.collection("files").create({ file: Asset.fromBlob(new Blob([bytes]), "big.bin") });
    const assetId = (rec.data.file as { $asset: string }).$asset;
    expect(uploads.files.get(assetId)).toEqual(bytes);
    expect(uploads.requests.filter((r) => r.startsWith("PUT /part/")).length).toBe(5);
    expect(uploads.aborted.size).toBe(0);
  });

  it("aborts a multipart upload whose part is refused, and fails the write", async () => {
    const uploads = createFakeUploadServer({ partBytes: PART });
    uploads.failNext(
      (r) => r.url.endsWith("/3"),
      () => Response.json({ error: { code: "VERSION_CONFLICT", message: "moved", details: { reason: "upload_target_moved" }, hint: "again" } }, { status: 409 }),
    );
    const db = clientWithUploads(uploads);
    await expect(db.collection("files").create({ file: Asset.fromBytes(largeFile(), "big.bin") })).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      details: { reason: "upload_target_moved" },
    });
    expect(uploads.aborted.size).toBe(1);
    expect(uploads.files.size).toBe(0);
  });

  it("wires subscribeTree with recursive/maxEventsPerSecond/afterSeq and surfaces SUBSCRIPTION_OVERFLOW to onOverflow or onError", async () => {
    class MockWebSocket {
      static instances: MockWebSocket[] = [];
      readonly OPEN = 1;
      readyState = 1;
      sent: string[] = [];
      closed = false;
      private listeners = new Map<string, Array<(evt: { data?: string }) => void>>();

      constructor(public readonly url: string) {
        MockWebSocket.instances.push(this);
      }

      addEventListener(type: string, fn: (evt: { data?: string }) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }

      send(data: string) {
        this.sent.push(data);
      }

      close() {
        this.closed = true;
      }

      emit(type: string, evt: { data?: string } = {}) {
        for (const fn of this.listeners.get(type) ?? []) {
          fn(evt);
        }
      }
    }

    const db = createClient({
      url: "https://api.flamingo.dev",
      orgId: "org_1",
      databaseId: "db_1",
      getToken: () => "tok_123",
      WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
    });

    // 1. With onOverflow callback provided
    const overflows: Array<{ skipped: number; reason: string; seq: number }> = [];
    const unsub1 = db.subscribeTree(
      "boards/brd_1",
      { includeInitial: true, afterSeq: 4, maxEventsPerSecond: 10 },
      {
        onOverflow: (info) => overflows.push(info),
      },
    );

    const ws1 = MockWebSocket.instances[0]!;
    ws1.emit("open");
    await Promise.resolve();
    await Promise.resolve();

    const subFrame = JSON.parse(ws1.sent[1]!) as Record<string, unknown>;
    expect(subFrame.op).toBe("subscribe");
    expect(subFrame.collection).toBe("boards/brd_1");
    expect(subFrame.recursive).toBe(true);
    expect(subFrame.collectionGroup).toBe(false);
    expect(subFrame.afterSeq).toBe(4);
    expect(subFrame.maxEventsPerSecond).toBe(10);

    ws1.emit("message", {
      data: JSON.stringify({
        op: "overflow",
        subId: subFrame.subId,
        seq: 55,
        skipped: 42,
        reason: "rate_limit",
        code: "SUBSCRIPTION_OVERFLOW",
        message: "Skipped 42 update(s).",
        resyncRequired: true,
      }),
    });
    expect(overflows).toEqual([
      expect.objectContaining({ skipped: 42, reason: "rate_limit", seq: 55, resyncRequired: true }),
    ]);
    unsub1();
    expect(ws1.closed).toBe(true);

    // 2. Without onOverflow -> escalates FlamingoError("SUBSCRIPTION_OVERFLOW") to onError
    const errors: Array<{ code: string; details: Record<string, unknown> }> = [];
    const unsub2 = db.subscribeTree(
      "boards/brd_1",
      { includeInitial: false },
      {
        onError: (err) => errors.push({ code: err.code, details: err.details }),
      },
    );
    const ws2 = MockWebSocket.instances[1]!;
    ws2.emit("open");
    await Promise.resolve();
    await Promise.resolve();
    const sub2Frame = JSON.parse(ws2.sent[1]!) as { subId: string };
    ws2.emit("message", {
      data: JSON.stringify({
        op: "overflow",
        subId: sub2Frame.subId,
        seq: 120,
        skipped: 99,
        reason: "backlog_expired",
        code: "SUBSCRIPTION_OVERFLOW",
        message: "Change log compacted.",
        resyncRequired: true,
      }),
    });
    expect(errors.length).toBe(1);
    expect(errors[0]!.code).toBe("SUBSCRIPTION_OVERFLOW");
    expect(errors[0]!.details.skipped).toBe(99);
    expect(errors[0]!.details.reason).toBe("backlog_expired");
    unsub2();
  });
});
