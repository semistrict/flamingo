import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { sha256Hex } from "@flamingo/core";
import { createFakeUploadServer } from "@flamingo/protocol/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import type {
  BatchOperation,
  LiveQueryClientFrame,
  LiveQueryServerFrame,
  QueryResponse,
  RecordEnvelope,
} from "@flamingo/protocol";
import {
  EMBEDDED_DOCS,
  EMBEDDED_SKILLS,
  pageIdForRoute,
  parseDurationMs,
  runCli,
  type RealtimeSocket,
  type WebSocketFactory,
} from "./index.ts";

let configDir: string;
let workDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-cfg-"));
  workDir = await mkdtemp(join(tmpdir(), "flamingo-work-"));
});

afterEach(async () => {
  await rm(configDir, { recursive: true, force: true });
  await rm(workDir, { recursive: true, force: true });
});

const emptyPage: QueryResponse = {
  records: [],
  nextCursor: null,
  ops: { read: 0, write: 0, delete: 0, quotaRemaining: 1 },
};

function makeRecord(path: string, data: Record<string, unknown>, version = 1): RecordEnvelope {
  const parts = path.split("/");
  const id = parts.at(-1)!;
  const collection = parts.slice(0, -1).join("/");
  return {
    id,
    path,
    collection,
    version,
    data,
    ownerId: null,
    sessionId: null,
    createdBy: null,
    updatedBy: null,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
  };
}

/** Deterministic in-memory mock WebSocket for testing `flamingo watch`. */
class FakeWebSocket implements RealtimeSocket {
  readyState = 0;
  readonly sent: LiveQueryClientFrame[] = [];
  closed = false;
  readonly listeners = new Map<string, Array<(arg: never) => void>>();

  send(data: string): void {
    this.sent.push(JSON.parse(data) as LiveQueryClientFrame);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  addEventListener(type: string, listener: (arg: never) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emitOpen(): void {
    this.readyState = 1;
    for (const fn of this.listeners.get("open") ?? []) fn(undefined as never);
  }

  emitFrame(frame: LiveQueryServerFrame): void {
    for (const fn of this.listeners.get("message") ?? []) fn({ data: JSON.stringify(frame) } as never);
  }

  emitError(message: string): void {
    for (const fn of this.listeners.get("error") ?? []) fn({ message } as never);
  }
}

async function flamingo(
  argv: string[],
  opts: {
    backend?: Partial<FlamingoBackend>;
    scopes?: string[];
    env?: Record<string, string | undefined>;
    cwd?: string;
    webSocketFactory?: WebSocketFactory;
    fetch?: typeof globalThis.fetch;
    signal?: AbortSignal;
  } = {},
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const rawChunks: Uint8Array[] = [];
  const code = await runCli(argv, {
    io: {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
      stdoutBytes: (b) => rawChunks.push(b),
      env: { FLAMINGO_CONFIG_DIR: configDir, ...opts.env },
      cwd: opts.cwd ?? workDir,
    },
    transport: async () => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await createFlamingoMcpServer({
        backend: stubBackend(opts.backend ?? {}),
        auth: testAuth(opts.scopes),
      }).connect(serverSide);
      return clientSide;
    },
    webSocketFactory: opts.webSocketFactory,
    fetch: opts.fetch,
    signal: opts.signal,
  });
  return {
    code,
    stdout: stdout.join("\n"),
    stderr: stderr.join("\n"),
    rawBytes: Buffer.concat(rawChunks),
  };
}

/* ----------------------------- Embedded Docs & Skills (Offline) ----------------------------- */

describe("flamingo CLI: offline embedded docs & skills", () => {
  it("lists, reads, searches, and dumps all embedded docs offline without sign-in", async () => {
    // Run with default httpTransport (no mock transport, no login) — must succeed 100% offline!
    const runOffline = async (argv: string[]) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCli(argv, {
        io: { stdout: (m) => stdout.push(m), stderr: (m) => stderr.push(m), env: { FLAMINGO_CONFIG_DIR: configDir }, cwd: workDir },
      });
      return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
    };

    const index = await runOffline(["docs"]);
    expect(index.code).toBe(0);
    expect(index.stdout).toContain("hosted-sites");
    expect(index.stdout).toContain("page-apis");
    expect(index.stdout).toContain("cli");
    expect(index.stdout).toContain(`${EMBEDDED_DOCS.length} guides`);

    const byPositional = await runOffline(["docs", "hosted-sites"]);
    expect(byPositional.code).toBe(0);
    expect(byPositional.stdout).toContain("createSiteClient");
    expect(byPositional.stdout).toContain("/npm/");

    const byJsonFlag = await runOffline(["docs", "page-apis", "--json"]);
    expect(byJsonFlag.code).toBe(0);
    const parsedDoc = JSON.parse(byJsonFlag.stdout) as { slug: string; markdown: string };
    expect(parsedDoc.slug).toBe("page-apis");
    expect(parsedDoc.markdown).toContain("site.fetch");

    const search = await runOffline(["docs", "search", "subscribeTree", "--json"]);
    expect(search.code).toBe(0);
    const hits = JSON.parse(search.stdout) as { hits: Array<{ slug: string; snippet: string }> };
    expect(hits.hits.some((h) => h.slug === "realtime")).toBe(true);

    const all = await runOffline(["docs", "--all"]);
    expect(all.code).toBe(0);
    for (const doc of EMBEDDED_DOCS) {
      expect(all.stdout).toContain(`<!-- flamingo-doc: ${doc.slug} -->`);
    }

    const missing = await runOffline(["docs", "does-not-exist"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("NOT_FOUND");
  });

  it("prints, lists, and writes embedded agent skills offline", async () => {
    const list = await flamingo(["skill", "--list"]);
    expect(list.code).toBe(0);
    for (const skill of EMBEDDED_SKILLS) expect(list.stdout).toContain(skill.name);

    const main = await flamingo(["skill"]);
    expect(main.code).toBe(0);
    expect(main.stdout).toContain("name: flamingo");
    expect(main.stdout).toContain("npx @semistrict/flamingo watch");
    expect(main.stdout).toContain("npx @semistrict/flamingo pages push");

    const outPath = join(workDir, "skills", "SKILL.md");
    const written = await flamingo(["skill", "agent-board", "--write", outPath]);
    expect(written.code).toBe(0);
    expect(written.stderr).toContain("Wrote skill 'agent-board'");
    const content = await readFile(outPath, "utf8");
    expect(content).toContain("name: flamingo-board");
    expect(content).toContain("ifVersion");
  });
});

/* ----------------------------- Local Project Config, use & status ----------------------------- */

describe("flamingo CLI: config, use & status", () => {
  it("saves defaults via `use`, walks up for `.flamingo.json`, and respects flag > env > project > user precedence", async () => {
    const setUser = await flamingo(["use", "--server", "https://user.example.com", "--db", "db_user", "--org", "org_user"]);
    expect(setUser.code).toBe(0);

    const nested = join(workDir, "apps", "web");
    await mkdir(nested, { recursive: true });
    const setProj = await flamingo(["use", "--local", "--db", "db_proj"], { cwd: workDir });
    expect(setProj.code).toBe(0);

    // From nested directory: db comes from project `.flamingo.json`, server & org from user config.
    const status = await flamingo(["status", "--offline"], { cwd: nested });
    expect(status.code).toBe(0);
    const info = JSON.parse(status.stdout) as {
      server: { value: string; source: string };
      db: { value: string; source: string };
      org: { value: string; source: string };
    };
    expect(info.server).toEqual({ value: "https://user.example.com", source: "user" });
    expect(info.db).toEqual({ value: "db_proj", source: "project" });
    expect(info.org).toEqual({ value: "org_user", source: "user" });

    // Env overrides project config; flag overrides env.
    const envStatus = await flamingo(["status", "--offline", "--db", "db_flag"], {
      cwd: nested,
      env: { FLAMINGO_URL: "https://env.example.com", FLAMINGO_DATABASE_ID: "db_env" },
    });
    const envInfo = JSON.parse(envStatus.stdout) as typeof info;
    expect(envInfo.server).toEqual({ value: "https://env.example.com", source: "env" });
    expect(envInfo.db).toEqual({ value: "db_flag", source: "flag" });
  });
});

/* ----------------------------- Realtime Watch & Long-Polling ----------------------------- */

describe("flamingo CLI: watch (LiveQuery & long-polling)", () => {
  it("parses human durations cleanly", () => {
    expect(parseDurationMs("500ms")).toBe(500);
    expect(parseDurationMs("10s")).toBe(10_000);
    expect(parseDurationMs("1.5m")).toBe(90_000);
    expect(parseDurationMs("15")).toBe(15_000);
    expect(() => parseDurationMs("0s")).toThrow();
    expect(() => parseDurationMs("nope")).toThrow();
  });

  it.each([0, -1, 1.5, 1001])("rejects --limit=%s before connecting", async (limit) => {
    const res = await flamingo(
      ["watch", "tasks", `--limit=${limit}`, "--db", "db_1", "--org", "org_1", "--token", "tok_1"],
      { webSocketFactory: () => { throw new Error("unexpected connection"); } },
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("INVALID_QUERY");
  });

  it("long-polls with --once: returns immediately when initial snapshot has data", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let socket!: FakeWebSocket;

    const webSocketFactory: WebSocketFactory = (url, headers) => {
      capturedUrl = url;
      capturedHeaders = headers;
      socket = new FakeWebSocket();
      queueMicrotask(() => {
        socket.emitOpen();
        const sub = socket.sent[0]!;
        if (sub.op !== "subscribe") throw new Error("expected subscribe");
        socket.emitFrame({ op: "subscribed", subId: sub.subId, queryHash: "qh_1" });
        socket.emitFrame({
          op: "snapshot",
          subId: sub.subId,
          seq: 12,
          records: [makeRecord("tasks/t_1", { title: "Existing", state: "open" })],
        });
      });
      return socket;
    };

    const res = await flamingo(
      ["watch", "tasks", "--limit", "1000", "--where", '{"state":{"$eq":"open"}}', "--once", "--collect", "--db", "db_1", "--token", "tok_1", "--session", "ses_9"],
      {
        backend: {
          orgOverview: async () =>
            ({ orgId: "org_42", databases: [] }) as unknown as Awaited<ReturnType<FlamingoBackend["orgOverview"]>>,
        },
        webSocketFactory,
      },
    );

    expect(res.code).toBe(0);
    expect(socket.sent[0]).toMatchObject({ op: "subscribe", limit: 1000 });
    expect(capturedUrl).toBe("ws://127.0.0.1:8787/v1/orgs/org_42/dbs/db_1/realtime");
    expect(capturedHeaders).toEqual({ Authorization: "Bearer tok_1", "X-Flamingo-Session": "ses_9" });
    const out = JSON.parse(res.stdout) as {
      reason: string;
      timedOut: boolean;
      lastSeq: number;
      snapshot: { seq: number; records: RecordEnvelope[] };
    };
    expect(out.reason).toBe("once_snapshot");
    expect(out.timedOut).toBe(false);
    expect(out.lastSeq).toBe(12);
    expect(out.snapshot.records).toHaveLength(1);
    expect(socket.sent.at(-1)?.op).toBe("unsubscribe");
  });

  it("long-polls with --recursive, empty snapshot, then returns on first matching live event", async () => {
    let socket!: FakeWebSocket;

    const webSocketFactory: WebSocketFactory = () => {
      socket = new FakeWebSocket();
      queueMicrotask(() => {
        socket.emitOpen();
        const sub = socket.sent[0]!;
        if (sub.op !== "subscribe") throw new Error("expected subscribe");
        expect(sub.recursive).toBe(true);
        expect(sub.collection).toBe("channels/dev");
        socket.emitFrame({ op: "snapshot", subId: sub.subId, seq: 20, records: [] });
        setTimeout(() => {
          // Non-matching transition (delete) is filtered out by --events create,enter
          socket.emitFrame({
            op: "event",
            subId: sub.subId,
            seq: 21,
            event: "delete",
            record: makeRecord("channels/dev/threads/t_old", {}),
          });
          // Matching transition triggers --once!
          socket.emitFrame({
            op: "event",
            subId: sub.subId,
            seq: 22,
            event: "create",
            record: makeRecord("channels/dev/threads/t_new/replies/r_1", { body: "Hello" }),
          });
        }, 10);
      });
      return socket;
    };

    const res = await flamingo(
      [
        "watch",
        "channels/dev",
        "-r",
        "--events",
        "create,enter",
        "--once",
        "--timeout",
        "2s",
        "--collect",
        "--db",
        "db_1",
        "--org",
        "org_1",
        "--token",
        "tok_1",
      ],
      { webSocketFactory },
    );

    expect(res.code).toBe(0);
    const out = JSON.parse(res.stdout) as {
      reason: string;
      recursive: boolean;
      lastSeq: number;
      events: Array<{ event: string; record: RecordEnvelope }>;
    };
    expect(out.reason).toBe("once_event");
    expect(out.recursive).toBe(true);
    expect(out.lastSeq).toBe(22);
    expect(out.events).toHaveLength(1);
    expect(out.events[0]!.record.path).toBe("channels/dev/threads/t_new/replies/r_1");
  });

  it("supports bounded --timeout, --after-seq resume, and NDJSON streaming", async () => {
    const webSocketFactory: WebSocketFactory = () => {
      const socket = new FakeWebSocket();
      queueMicrotask(() => {
        socket.emitOpen();
        const sub = socket.sent[0]!;
        if (sub.op !== "subscribe") throw new Error("expected subscribe");
        expect(sub.afterSeq).toBe(42);
        expect(sub.includeInitial).toBe(false);
        expect(sub.collectionGroup).toBe(true);
        socket.emitFrame({ op: "subscribed", subId: sub.subId, queryHash: "qh_2" });
      });
      return socket;
    };

    const res = await flamingo(
      [
        "watch",
        "threads",
        "--collection-group",
        "--after-seq",
        "42",
        "--timeout",
        "30ms",
        "--db",
        "db_1",
        "--org",
        "org_1",
        "--token",
        "tok_1",
      ],
      { webSocketFactory },
    );

    expect(res.code).toBe(0);
    const frame = JSON.parse(res.stdout) as { op: string; lastSeq: number; matchedEvents: number };
    expect(frame).toMatchObject({ op: "timeout", lastSeq: 42, matchedEvents: 0 });
  });

  it("reports RULE_DENIED from the server and exits 1", async () => {
    const webSocketFactory: WebSocketFactory = () => {
      const socket = new FakeWebSocket();
      queueMicrotask(() => {
        socket.emitOpen();
        const sub = socket.sent[0]!;
        if (sub.op !== "subscribe") throw new Error("expected subscribe");
        socket.emitFrame({
          op: "error",
          subId: sub.subId,
          code: "RULE_DENIED",
          message: "Missing filter on ownerId.",
          hint: "Add --where '{\"ownerId\":{\"$eq\":\"usr_1\"}}'.",
        });
      });
      return socket;
    };

    const res = await flamingo(
      ["watch", "private", "--db", "db_1", "--org", "org_1", "--token", "tok_1"],
      { webSocketFactory },
    );

    expect(res.code).toBe(1);
    expect(res.stderr).toContain("RULE_DENIED: Missing filter on ownerId.");
    expect(res.stderr).toContain("Hint: Add --where");
  });
});

/* ----------------------------- Pages: diff push, pull, list ----------------------------- */

describe("flamingo CLI: pages diff push, pull, and list", () => {
  it("skips unchanged files on push, supports --hide-chrome and --dry-run, and pulls inline + asset pages", async () => {
    const siteDir = join(workDir, "site");
    await mkdir(join(siteDir, "img"), { recursive: true });
    const html = "<h1>Hello</h1>";
    const pngBytes = new Uint8Array([137, 80, 78, 71]);
    await writeFile(join(siteDir, "index.html"), html);
    await writeFile(join(siteDir, "img", "logo.png"), pngBytes);

    const indexId = await pageIdForRoute("/index.html");
    const logoId = await pageIdForRoute("/img/logo.png");
    const pngSha = await sha256Hex(pngBytes);

    const existingRecords: RecordEnvelope[] = [
      makeRecord(`flamingo:pages/${indexId}`, {
        route: "/index.html",
        contentType: "text/html; charset=utf-8",
        cacheControl: "private, no-store",
        spaFallback: true,
        hideChrome: true,
        body: html,
      }),
      makeRecord(`flamingo:pages/${logoId}`, {
        route: "/img/logo.png",
        contentType: "image/png",
        cacheControl: "private, no-store",
        asset: { $asset: "ast_logo", sha256: pngSha, sizeBytes: 4, url: "https://r2.example.test/logo.png" },
      }),
    ];

    const assetsUpload = vi.fn();
    const recordsMutate = vi.fn();

    // Everything matches remote -> 0 uploads, 2 unchanged!
    const noopPush = await flamingo(
      ["pages", "push", siteDir, "--spa", "--hide-chrome", "--db", "db_1", "--org", "org_1"],
      {
        backend: {
          recordsQuery: async () => ({ ...emptyPage, records: existingRecords }),
          assetsUpload,
          recordsMutate,
        },
      },
    );
    expect(noopPush.code).toBe(0);
    expect(JSON.parse(noopPush.stdout)).toEqual({
      uploaded: 0,
      unchanged: 2,
      pruned: 0,
      routes: [],
      siteUrl: "http://127.0.0.1:8787/sites/org_1/db_1/",
    });
    expect(assetsUpload).not.toHaveBeenCalled();
    expect(recordsMutate).not.toHaveBeenCalled();

    // `pages list` summarizes both pages.
    const listed = await flamingo(["pages", "list", "--db", "db_1", "--org", "org_1"], {
      backend: { recordsQuery: async () => ({ ...emptyPage, records: existingRecords }) },
    });
    expect(listed.code).toBe(0);
    const listOut = JSON.parse(listed.stdout) as { siteUrl: string; pages: Array<{ route: string; storage: string; hideChrome: boolean }> };
    expect(listOut.siteUrl).toBe("http://127.0.0.1:8787/sites/org_1/db_1/");
    expect(listOut.pages.map((p) => [p.route, p.storage, p.hideChrome])).toEqual([
      ["/img/logo.png", "asset", false],
      ["/index.html", "inline", true],
    ]);

    // `pages pull` downloads inline HTML + binary asset into a fresh local directory.
    const pullDir = join(workDir, "pulled");
    const pulled = await flamingo(["pages", "pull", pullDir, "--db", "db_1"], {
      backend: { recordsQuery: async () => ({ ...emptyPage, records: existingRecords }) },
      fetch: async () => new Response(pngBytes, { status: 200 }),
    });
    expect(pulled.code).toBe(0);
    expect(JSON.parse(pulled.stdout)).toEqual({ pulled: 2, removed: 0, files: ["img/logo.png", "index.html"] });
    expect(await readFile(join(pullDir, "index.html"), "utf8")).toBe(html);
    expect(new Uint8Array(await readFile(join(pullDir, "img", "logo.png")))).toEqual(pngBytes);
  });

  it("round-trips a root '/' page without creating a duplicate '/index.html' record", async () => {
    const pullDir = join(workDir, "root-roundtrip");
    const rootRecord = makeRecord("flamingo:pages/home", {
      route: "/",
      contentType: "text/html; charset=utf-8",
      cacheControl: "private, no-store",
      body: "<h1>Original Root</h1>",
    });

    const pulled = await flamingo(["pages", "pull", pullDir, "--db", "db_1"], {
      backend: { recordsQuery: async () => ({ ...emptyPage, records: [rootRecord] }) },
    });
    expect(pulled.code).toBe(0);
    expect(JSON.parse(pulled.stdout)).toEqual({ pulled: 1, removed: 0, files: ["index.html"] });
    expect(await readFile(join(pullDir, "index.html"), "utf8")).toBe("<h1>Original Root</h1>");

    // Re-pushing unchanged recognizes the existing '/' record and skips uploading.
    const noopMutate = vi.fn();
    const unchanged = await flamingo(["pages", "push", pullDir, "--db", "db_1", "--org", "org_1"], {
      backend: {
        recordsQuery: async () => ({ ...emptyPage, records: [rootRecord] }),
        recordsMutate: noopMutate,
      },
    });
    expect(unchanged.code).toBe(0);
    expect(JSON.parse(unchanged.stdout)).toMatchObject({ uploaded: 0, unchanged: 1, pruned: 0, routes: [] });
    expect(noopMutate).not.toHaveBeenCalled();

    // Editing index.html and pushing updates `flamingo:pages/home` in place with `route: "/"`.
    await writeFile(join(pullDir, "index.html"), "<h1>Updated Root</h1>");
    const mutations: BatchOperation[][] = [];
    const pushed = await flamingo(["pages", "push", pullDir, "--spa", "--prune", "--force", "--db", "db_1", "--org", "org_1"], {
      backend: {
        recordsQuery: async () => ({ ...emptyPage, records: [rootRecord] }),
        recordsMutate: async (_auth, { operations }) => {
          mutations.push(operations);
          return { results: [] };
        },
      },
    });
    expect(pushed.code).toBe(0);
    expect(JSON.parse(pushed.stdout)).toMatchObject({ uploaded: 1, pruned: 0, routes: ["/"] });
    expect(mutations).toEqual([
      [
        {
          op: "update",
          path: "flamingo:pages/home",
          data: {
            route: "/",
            contentType: "text/html; charset=utf-8",
            cacheControl: "private, no-store",
            spaFallback: true,
            body: "<h1>Updated Root</h1>",
            asset: { $unset: true },
          },
        },
      ],
    ]);
  });

  it("round-trips custom-ID pages and directory routes by updating existing records in place", async () => {
    const pullDir = join(workDir, "custom-id-roundtrip");
    const existingRecords: RecordEnvelope[] = [
      makeRecord("flamingo:pages/custom_script", {
        route: "/app.js",
        contentType: "application/javascript; charset=utf-8",
        cacheControl: "private, no-store",
        body: "console.log('v1');",
      }),
      makeRecord("flamingo:pages/docs_landing", {
        route: "/docs/",
        contentType: "text/html; charset=utf-8",
        cacheControl: "private, no-store",
        body: "<h1>Docs v1</h1>",
      }),
    ];

    const pulled = await flamingo(["pages", "pull", pullDir, "--db", "db_1"], {
      backend: { recordsQuery: async () => ({ ...emptyPage, records: existingRecords }) },
    });
    expect(pulled.code).toBe(0);
    expect(JSON.parse(pulled.stdout)).toEqual({ pulled: 2, removed: 0, files: ["app.js", "docs/index.html"] });

    await writeFile(join(pullDir, "app.js"), "console.log('v2');");
    await writeFile(join(pullDir, "docs", "index.html"), "<h1>Docs v2</h1>");

    const mutations: BatchOperation[][] = [];
    const pushed = await flamingo(["pages", "push", pullDir, "--prune", "--force", "--db", "db_1", "--org", "org_1"], {
      backend: {
        recordsQuery: async () => ({ ...emptyPage, records: existingRecords }),
        recordsMutate: async (_auth, { operations }) => {
          mutations.push(operations);
          return { results: [] };
        },
      },
    });
    expect(pushed.code).toBe(0);
    expect(JSON.parse(pushed.stdout)).toMatchObject({ uploaded: 2, pruned: 0, routes: ["/app.js", "/docs/index.html"] });
    expect(mutations).toEqual([
      [
        {
          op: "update",
          path: "flamingo:pages/custom_script",
          data: {
            route: "/app.js",
            contentType: "application/javascript; charset=utf-8",
            cacheControl: "private, no-store",
            body: "console.log('v2');",
            asset: { $unset: true },
            spaFallback: { $unset: true },
          },
        },
        {
          op: "update",
          path: "flamingo:pages/docs_landing",
          data: {
            route: "/docs/index.html",
            contentType: "text/html; charset=utf-8",
            cacheControl: "private, no-store",
            body: "<h1>Docs v2</h1>",
            asset: { $unset: true },
            spaFallback: { $unset: true },
          },
        },
      ],
    ]);
  });

  it("prunes the unserved slash alias and updates the nested index", async () => {
    await mkdir(join(workDir, "docs"));
    await writeFile(join(workDir, "docs", "index.html"), "<h1>Updated</h1>");
    const records = [
      makeRecord("flamingo:pages/slash", { route: "/docs/" }),
      makeRecord("flamingo:pages/index", { route: "/docs/index.html" }),
    ];
    const mutations: BatchOperation[] = [];
    const result = await flamingo(["pages", "push", workDir, "--prune", "--force", "--db", "db_1", "--org", "org_1"], {
      backend: {
        recordsQuery: async () => ({ ...emptyPage, records }),
        recordsMutate: async (_auth, { operations }) => {
          mutations.push(...operations);
          return { results: [] };
        },
      },
    });
    expect(result.code).toBe(0);
    expect(mutations).toMatchObject([
      { op: "update", path: "flamingo:pages/index", data: { route: "/docs/index.html", body: "<h1>Updated</h1>" } },
      { op: "delete", path: "flamingo:pages/slash" },
    ]);
  });

  it.each([false, true])("refuses a renamed page's ID before uploading (both files: %s)", async (both) => {
    await writeFile(join(workDir, "a.js"), "a");
    if (both) await writeFile(join(workDir, "b.js"), "b");
    const id = await pageIdForRoute("/a.js");
    const records = [makeRecord(`flamingo:pages/${id}`, { route: "/b.js" })];
    const recordsMutate = vi.fn<FlamingoBackend["recordsMutate"]>();
    const assetsUpload = vi.fn<FlamingoBackend["assetsUpload"]>();
    const result = await flamingo(["pages", "push", workDir, "--prune", "--force", "--always-asset", "--db", "db_1", "--org", "org_1"], {
      backend: { recordsQuery: async () => ({ ...emptyPage, records }), recordsMutate, assetsUpload },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("INVALID_QUERY");
    expect(result.stderr).toContain(id);
    expect(result.stderr).toContain("/b.js");
    expect(recordsMutate).not.toHaveBeenCalled();
    expect(assetsUpload).not.toHaveBeenCalled();
  });

  it.each(["/logo.svg", "/logo.svg/icon.svg"])("rejects a case-insensitive pull collision with %s before writing", async (route) => {
    const records = [
      makeRecord("flamingo:pages/first", { route: "/Logo.svg", body: "first" }),
      makeRecord("flamingo:pages/second", { route, body: "second" }),
    ];
    const result = await flamingo(["pages", "pull", workDir, "--db", "db_1"], {
      backend: { recordsQuery: async () => ({ ...emptyPage, records }) },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("INVALID_QUERY");
    expect(result.stderr).toContain("/Logo.svg");
    expect(result.stderr).toContain(route);
    await expect(readFile(join(workDir, "Logo.svg"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("detects simultaneous '/' and '/index.html' collisions before writing during pull and reconciles safely on push", async () => {
    const collidingRecords: RecordEnvelope[] = [
      makeRecord("flamingo:pages/root_home", {
        route: "/",
        contentType: "text/html; charset=utf-8",
        cacheControl: "private, no-store",
        body: "<h1>Root</h1>",
      }),
      makeRecord("flamingo:pages/pg_index_dup", {
        route: "/index.html",
        contentType: "text/html; charset=utf-8",
        cacheControl: "private, no-store",
        body: "<h1>Index Duplicate</h1>",
      }),
    ];

    // `pages pull` fails BEFORE writing any files and names both colliding routes and IDs.
    const pullDir = join(workDir, "colliding-pull");
    const pulled = await flamingo(["pages", "pull", pullDir, "--db", "db_1"], {
      backend: { recordsQuery: async () => ({ ...emptyPage, records: collidingRecords }) },
    });
    expect(pulled.code).toBe(1);
    expect(pulled.stderr).toContain("INVALID_QUERY");
    expect(pulled.stderr).toContain("index.html");
    expect(pulled.stderr).toContain("'/' (root_home)");
    expect(pulled.stderr).toContain("'/index.html' (pg_index_dup)");
    await expect(readFile(join(pullDir, "index.html"), "utf8")).rejects.toThrow();

    // `pages push` without --prune refuses to silently leave '/' shadowing '/index.html'.
    const pushDir = join(workDir, "colliding-push");
    await mkdir(pushDir, { recursive: true });
    await writeFile(join(pushDir, "index.html"), "<h1>Reconciled</h1>");

    const blockedPush = await flamingo(["pages", "push", pushDir, "--db", "db_1", "--org", "org_1"], {
      backend: { recordsQuery: async () => ({ ...emptyPage, records: collidingRecords }) },
    });
    expect(blockedPush.code).toBe(1);
    expect(blockedPush.stderr).toContain("INVALID_QUERY");
    expect(blockedPush.stderr).toContain("'/' (root_home)");
    expect(blockedPush.stderr).toContain("'/index.html' (pg_index_dup)");
    expect(blockedPush.stderr).toContain("--prune");

    // `pages push --prune` updates the active '/' record and prunes the shadowed '/index.html' duplicate.
    const mutations: BatchOperation[][] = [];
    const reconciled = await flamingo(["pages", "push", pushDir, "--prune", "--force", "--db", "db_1", "--org", "org_1"], {
      backend: {
        recordsQuery: async () => ({ ...emptyPage, records: collidingRecords }),
        recordsMutate: async (_auth, { operations }) => {
          mutations.push(operations);
          return { results: [] };
        },
      },
    });
    expect(reconciled.code).toBe(0);
    expect(JSON.parse(reconciled.stdout)).toMatchObject({
      uploaded: 1,
      pruned: 1,
      routes: ["/"],
      prunedRoutes: ["/index.html"],
    });
    expect(mutations).toEqual([
      [
        {
          op: "update",
          path: "flamingo:pages/root_home",
          data: {
            route: "/",
            contentType: "text/html; charset=utf-8",
            cacheControl: "private, no-store",
            body: "<h1>Reconciled</h1>",
            asset: { $unset: true },
            spaFallback: { $unset: true },
          },
        },
        { op: "delete", path: "flamingo:pages/pg_index_dup" },
      ],
    ]);
  });
});

/* ----------------------------- Local Assets Put & Download ----------------------------- */

describe("flamingo CLI: assets put & download", () => {
  it("uploads a local file and attaches it to a record, then downloads it back", async () => {
    const filePath = join(workDir, "hello.txt");
    await writeFile(filePath, "hello flamingo");

    const mutations: BatchOperation[][] = [];
    const put = await flamingo(
      ["assets", "put", filePath, "--attach", "notes/n_1", "--field", "attachment", "--if-version", "2", "--db", "db_1"],
      {
        backend: {
          assetsUpload: async (_auth, input) => {
            expect(input.filename).toBe("hello.txt");
            expect(input.mimeType).toBe("text/plain; charset=utf-8");
            return { assetId: "ast_txt", status: "staged_verified", sizeBytes: 14, sha256: "abc" };
          },
          recordsMutate: async (_auth, { operations }) => {
            mutations.push(operations);
            return { results: [] };
          },
        },
      },
    );

    expect(put.code).toBe(0);
    expect(JSON.parse(put.stdout)).toMatchObject({
      assetId: "ast_txt",
      filename: "hello.txt",
      sizeBytes: 14,
      attachedTo: { path: "notes/n_1", field: "attachment" },
    });
    expect(mutations).toEqual([
      [{ op: "update", path: "notes/n_1", ifVersion: 2, data: { attachment: { $asset: "ast_txt" } } }],
    ]);

    const outPath = join(workDir, "downloaded.txt");
    const dl = await flamingo(
      ["assets", "download", "notes/n_1", outPath, "--field", "attachment", "--db", "db_1"],
      {
        backend: {
          recordsQuery: async () => ({
            ...emptyPage,
            records: [
              makeRecord("notes/n_1", {
                attachment: {
                  $asset: "ast_txt",
                  url: "https://r2.example.test/hello.txt",
                  mimeType: "text/plain; charset=utf-8",
                },
              }),
            ],
          }),
        },
        fetch: async () => new Response("hello flamingo", { status: 200 }),
      },
    );
    expect(dl.code).toBe(0);
    expect(await readFile(outPath, "utf8")).toBe("hello flamingo");
  });
});

describe("flamingo CLI: assets put of a large file in parts", () => {
  const PART = 512 * 1024;
  const bigFile = async () => {
    const bytes = new Uint8Array(3 * PART + 77);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 11) % 249;
    const filePath = join(workDir, "big.bin");
    await writeFile(filePath, bytes);
    return { bytes, filePath };
  };

  it("uploads the parts of a multipart intent, retrying one that failed, and returns the asset", async () => {
    const { bytes, filePath } = await bigFile();
    const uploads = createFakeUploadServer({ partBytes: PART });
    uploads.failNext((r) => r.url.endsWith("/1") && r.url.startsWith("/part/"), () => new TypeError("connection reset"));
    const put = await flamingo(["assets", "put", filePath, "--db", "db_1"], {
      backend: {
        assetsUpload: async (_auth, input) => {
          // No declared hash: nothing on the server would check it.
          expect(input).toEqual({ databaseId: "db_1", filename: "big.bin", mimeType: "application/octet-stream", sizeBytes: bytes.byteLength });
          return uploads.multipartIntent(input.sizeBytes!, "ast_big");
        },
      },
      fetch: uploads.fetch,
    });
    expect(put.code).toBe(0);
    expect(JSON.parse(put.stdout)).toMatchObject({ assetId: "ast_big", sizeBytes: bytes.byteLength, sha256: await sha256Hex(bytes) });
    expect(uploads.files.get("ast_big")).toEqual(bytes);
    expect(uploads.requests.filter((r) => r === "PUT /part/ast_big/1")).toHaveLength(2);
  });

  it("aborts the upload when a part is refused, and fails with the server's error", async () => {
    const { filePath } = await bigFile();
    const uploads = createFakeUploadServer({ partBytes: PART });
    uploads.failNext(
      (r) => r.url.endsWith("/2") && r.url.startsWith("/part/"),
      () => Response.json({ error: { code: "RULE_DENIED", message: "denied", details: {}, hint: "check rules" } }, { status: 403 }),
    );
    const put = await flamingo(["assets", "put", filePath, "--db", "db_1"], {
      backend: { assetsUpload: async (_auth, input) => uploads.multipartIntent(input.sizeBytes!, "ast_big") },
      fetch: uploads.fetch,
    });
    expect(put.code).not.toBe(0);
    expect(put.stderr).toContain("RULE_DENIED");
    expect(uploads.aborted).toEqual(new Set(["ast_big"]));
    expect(uploads.files.size).toBe(0);
  });
});

/* ----------------------------- Records CRUD, Export & Import ----------------------------- */

describe("flamingo CLI: records CRUD, export & import", () => {
  it("supports ergonomic get, create, update, delete, export (NDJSON) and import (upsert + checkpoint)", async () => {
    const taskRec = makeRecord("tasks/t_1", { title: "Ship CLI", state: "open" }, 3);

    const got = await flamingo(["records", "get", "tasks/t_1", "--db", "db_1"], {
      backend: { recordsQuery: async () => ({ ...emptyPage, records: [taskRec] }) },
    });
    expect(got.code).toBe(0);
    expect(JSON.parse(got.stdout)).toEqual(taskRec);

    const mutations: BatchOperation[][] = [];
    const upd = await flamingo(
      ["records", "update", "tasks/t_1", '{"state":"done"}', "--if-version", "3", "--db", "db_1"],
      {
        backend: {
          recordsMutate: async (_auth, { operations }) => {
            mutations.push(operations);
            return { results: [{ ...taskRec, version: 4, data: { ...taskRec.data, state: "done" } }] };
          },
        },
      },
    );
    expect(upd.code).toBe(0);
    expect(mutations).toEqual([[{ op: "update", path: "tasks/t_1", ifVersion: 3, data: { state: "done" } }]]);

    // Export skips flamingo:pages by default and writes NDJSON
    const exportPath = join(workDir, "backup.ndjson");
    const pageRec = makeRecord("flamingo:pages/pg_1", { route: "/index.html", body: "<h1>Hi</h1>" });
    const exp = await flamingo(["records", "export", exportPath, "--db", "db_1"], {
      backend: { recordsQuery: async () => ({ ...emptyPage, records: [taskRec, pageRec] }) },
    });
    expect(exp.code).toBe(0);
    expect(JSON.parse(exp.stdout)).toEqual({ exported: 1, outFile: exportPath, format: "ndjson" });

    // Import that NDJSON back with --mode upsert --checkpoint
    const importMutations: BatchOperation[][] = [];
    const checkpoint = vi.fn<FlamingoBackend["databaseCheckpoint"]>(async () => ({
      checkpointId: "chk_1",
      bookmark: "bm_1",
      label: "pre-records-import",
      createdAt: "2026-12-06T00:00:00.000Z",
    }));
    // Append a brand new record to the NDJSON file to test mixed update + create
    const ndjson = `${await readFile(exportPath, "utf8")}${JSON.stringify({ collection: "tasks", id: "t_2", data: { title: "New" } })}\n`;
    await writeFile(exportPath, ndjson);

    const imp = await flamingo(
      ["records", "import", exportPath, "--mode", "upsert", "--checkpoint", "--db", "db_1"],
      {
        backend: {
          recordsQuery: async () => ({ ...emptyPage, records: [taskRec] }),
          databaseCheckpoint: checkpoint,
          recordsMutate: async (_auth, { operations }) => {
            importMutations.push(operations);
            return { results: [] };
          },
        },
      },
    );
    expect(imp.code).toBe(0);
    expect(JSON.parse(imp.stdout)).toEqual({
      total: 2,
      created: 1,
      updated: 1,
      batches: 1,
      checkpointId: "chk_1",
    });
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(importMutations).toEqual([
      [
        { op: "update", path: "tasks/t_1", data: { title: "Ship CLI", state: "open" } },
        { op: "create", collection: "tasks", id: "t_2", data: { title: "New" } },
      ],
    ]);
  });

  it("previews CSV locally and imports the same typed rows through records_mutate", async () => {
    const file = join(workDir, "sales.csv");
    await writeFile(file, 'key,name,total\n001,"A, B",25.40\n002,C,8\n');
    const args = ["records", "import", file, "--collection", "sales", "--id-column", "key"];
    const recordsMutate = vi.fn<FlamingoBackend["recordsMutate"]>(async () => ({ results: [] }));
    const backend = { recordsMutate };
    const dry = await flamingo([...args, "--dry-run"], { backend });
    expect(dry.code, dry.stderr).toBe(0);
    const rows = [
      { collection: "sales", id: "001", data: { key: "001", name: "A, B", total: 25.4 } },
      { collection: "sales", id: "002", data: { key: "002", name: "C", total: 8 } },
    ];
    expect(JSON.parse(dry.stdout)).toMatchObject({ total: 2, preview: rows });
    expect(recordsMutate).not.toHaveBeenCalled();
    const imported = await flamingo([...args, "--db", "db_1"], { backend });
    expect(imported.code, imported.stderr).toBe(0);
    expect(recordsMutate.mock.calls[0]![1].operations).toEqual(rows.map((row) => ({ op: "create", ...row })));
  });

  it("scaffolds and packs a standalone site extension via extensions init and extensions pack", async () => {
    const extDir = join(workDir, "my-notes-ext");
    const initRes = await flamingo(["extensions", "init", extDir, "--id", "notes", "--name", "Quick Notes"]);
    expect(initRes.code).toBe(0);
    const initOut = JSON.parse(initRes.stdout) as { id: string; name: string; files: string[] };
    expect(initOut.id).toBe("notes");
    expect(initOut.name).toBe("Quick Notes");
    expect(initOut.files).toContain("manifest.json");
    expect(initOut.files).toContain("rules.flg");
    expect(initOut.files).toContain("dist/sidebar.html");

    const outTar = join(workDir, "notes.tar.gz");
    const packRes = await flamingo(["extensions", "pack", extDir, "--out", outTar]);
    expect(packRes.code).toBe(0);
    const packOut = JSON.parse(packRes.stdout) as { id: string; version: string; bytes: number; sha256: string };
    expect(packOut.id).toBe("notes");
    expect(packOut.version).toBe("0.1.0");
    expect(packOut.bytes).toBeGreaterThan(200);
    expect(packOut.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
