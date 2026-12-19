import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import type { InboxEvent, InboxQueryResponse, InboxWatchResponse, OrgOverview } from "@flamingo/protocol";
import { runCli } from "./cli.ts";

let configDir: string;
let workDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-inbox-cfg-"));
  workDir = await mkdtemp(join(tmpdir(), "flamingo-inbox-work-"));
});

afterEach(async () => {
  await rm(configDir, { recursive: true, force: true });
  await rm(workDir, { recursive: true, force: true });
});

async function runTestCli(
  argv: string[],
  opts: {
    backend?: Partial<FlamingoBackend>;
    scopes?: string[];
    env?: Record<string, string | undefined>;
    cwd?: string;
    failOnConnect?: boolean;
  } = {},
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const transport = vi.fn(async () => {
    if (opts.failOnConnect) {
      throw new Error("Transport should not have been called");
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createFlamingoMcpServer({
      backend: stubBackend(opts.backend ?? {}),
      auth: testAuth(opts.scopes),
    }).connect(serverSide);
    return clientSide;
  });

  const code = await runCli(argv, {
    io: {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
      env: { FLAMINGO_CONFIG_DIR: configDir, ...opts.env },
      cwd: opts.cwd ?? workDir,
    },
    transport,
  });

  return {
    code,
    stdout: stdout.join("\n"),
    stderr: stderr.join("\n"),
    transport,
  };
}

function makeEvent(overrides: Partial<InboxEvent> = {}): InboxEvent {
  return {
    seq: 42,
    id: "evt_42",
    kind: "notification",
    databaseId: "db_1",
    databaseName: "Notes",
    title: "Deploy finished",
    body: "Published 3 routes.",
    href: "/databases/db_1",
    actor: null,
    details: {},
    repeatCount: 1,
    readAt: null,
    archivedAt: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    ts: 1780272000000,
    ...overrides,
  };
}

const sampleOverview: OrgOverview = {
  orgId: "org_1",
  name: "Acme",
  plan: "pro",
  databases: [
    {
      id: "db_notes",
      orgId: "org_1",
      ownerId: null,
      name: "Notes",
      folderId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  folders: [],
  agents: [],
  oidcProviders: [],
  quota: {
    opsLimit: 100_000,
    opsUsed: 0,
    opsRemaining: 100_000,
    storageBytesUsed: 0,
    storageBytesLimit: 1_000_000_000,
    resetsAt: "2027-01-01T00:00:00.000Z",
  },
};

describe("flamingo inbox CLI workflows", () => {
  it("lists inbox events defaulting to unread and maps --filter, --kind, --limit, --before-seq, and --db", async () => {
    const inboxQuery = vi.fn<FlamingoBackend["inboxQuery"]>(async (): Promise<InboxQueryResponse> => ({
      events: [makeEvent()],
      nextBeforeSeq: 41,
      lastSeq: 42,
      unreadCount: 1,
    }));

    const defaults = await runTestCli(["inbox", "list"], { backend: { inboxQuery } });
    expect(defaults.code, defaults.stderr).toBe(0);
    expect(inboxQuery).toHaveBeenLastCalledWith(expect.anything(), { filter: "unread" });
    expect(JSON.parse(defaults.stdout)).toMatchObject({ lastSeq: 42, unreadCount: 1 });

    const filtered = await runTestCli(
      [
        "inbox",
        "list",
        "--filter",
        "archived",
        "--kind",
        "pages.publish",
        "--limit",
        "25",
        "--before-seq",
        "100",
        "--db",
        "db_1",
      ],
      { backend: { inboxQuery } },
    );
    expect(filtered.code, filtered.stderr).toBe(0);
    expect(inboxQuery).toHaveBeenLastCalledWith(expect.anything(), {
      filter: "archived",
      databaseId: "db_1",
      kind: "pages.publish",
      limit: 25,
      beforeSeq: 100,
    });
  });

  it("does not silently filter inbox commands by ambient .flamingo.json or FLAMINGO_DATABASE_ID, and resolves explicit --db names", async () => {
    await writeFile(join(workDir, ".flamingo.json"), JSON.stringify({ db: "db_from_project" }));

    const inboxQuery = vi.fn<FlamingoBackend["inboxQuery"]>(async (): Promise<InboxQueryResponse> => ({
      events: [],
      nextBeforeSeq: null,
      lastSeq: 0,
      unreadCount: 0,
    }));
    const inboxWatch = vi.fn<FlamingoBackend["inboxWatch"]>(async (): Promise<InboxWatchResponse> => ({
      events: [],
      lastSeq: 0,
      unreadCount: 0,
      timedOut: true,
    }));
    const inboxNotify = vi.fn<FlamingoBackend["inboxNotify"]>(async (_auth, input) => makeEvent({ title: input.title }));
    const orgOverview = vi.fn<FlamingoBackend["orgOverview"]>(async () => sampleOverview);

    const listAmbient = await runTestCli(["inbox", "list"], {
      backend: { inboxQuery },
      env: { FLAMINGO_DATABASE_ID: "db_from_env" },
    });
    expect(listAmbient.code, listAmbient.stderr).toBe(0);
    expect(inboxQuery).toHaveBeenLastCalledWith(expect.anything(), { filter: "unread" });

    const watchAmbient = await runTestCli(["inbox", "watch"], {
      backend: { inboxWatch },
      env: { FLAMINGO_DATABASE_ID: "db_from_env" },
    });
    expect(watchAmbient.code, watchAmbient.stderr).toBe(0);
    expect(inboxWatch).toHaveBeenLastCalledWith(expect.anything(), {});

    const notifyAmbient = await runTestCli(["inbox", "notify", "Org alert"], {
      backend: { inboxNotify },
      env: { FLAMINGO_DATABASE_ID: "db_from_env" },
    });
    expect(notifyAmbient.code, notifyAmbient.stderr).toBe(0);
    expect(inboxNotify).toHaveBeenLastCalledWith(expect.anything(), { title: "Org alert" });

    const listNamed = await runTestCli(["inbox", "list", "--db", "Notes"], {
      backend: { inboxQuery, orgOverview },
    });
    expect(listNamed.code, listNamed.stderr).toBe(0);
    expect(orgOverview).toHaveBeenCalledTimes(1);
    expect(inboxQuery).toHaveBeenLastCalledWith(expect.anything(), {
      filter: "unread",
      databaseId: "db_notes",
    });
  });

  it("keeps the generated inbox_read server command discoverable via schema and inbox read", async () => {
    const schemaRes = await runTestCli(["schema", "inbox_read"], { failOnConnect: true });
    expect(schemaRes.code, schemaRes.stderr).toBe(0);
    expect(schemaRes.transport).not.toHaveBeenCalled();
    expect(JSON.parse(schemaRes.stdout)).toMatchObject({
      command: "inbox read",
      kind: "server",
      mcpTool: "inbox_read",
      requiredScopes: ["org:read"],
    });

    const inboxQuery = vi.fn<FlamingoBackend["inboxQuery"]>(async (): Promise<InboxQueryResponse> => ({
      events: [makeEvent()],
      nextBeforeSeq: null,
      lastSeq: 42,
      unreadCount: 1,
    }));
    const readRes = await runTestCli(["inbox", "read", "--filter", "all", "--limit", "5"], {
      backend: { inboxQuery },
    });
    expect(readRes.code, readRes.stderr).toBe(0);
    expect(inboxQuery).toHaveBeenLastCalledWith(expect.anything(), { filter: "all", limit: 5 });
  });

  it("marks a single event or all unread events as read (including --db and --kind scoping)", async () => {
    const inboxMarkRead = vi.fn<FlamingoBackend["inboxMarkRead"]>(async () => ({ updated: 1, unreadCount: 0 }));
    const orgOverview = vi.fn<FlamingoBackend["orgOverview"]>(async () => sampleOverview);

    const single = await runTestCli(["inbox", "mark-read", "evt_42"], { backend: { inboxMarkRead } });
    expect(single.code, single.stderr).toBe(0);
    expect(inboxMarkRead).toHaveBeenLastCalledWith(expect.anything(), { eventId: "evt_42" });
    expect(JSON.parse(single.stdout)).toEqual({ updated: 1, unreadCount: 0 });

    const all = await runTestCli(["inbox", "mark-read", "--all"], { backend: { inboxMarkRead } });
    expect(all.code, all.stderr).toBe(0);
    expect(inboxMarkRead).toHaveBeenLastCalledWith(expect.anything(), { all: true });

    const scopedByDbAndKind = await runTestCli(
      ["inbox", "mark-read", "--all", "--db", "Notes", "--kind", "comment.mention,comment.reply,comment.mention"],
      { backend: { inboxMarkRead, orgOverview } },
    );
    expect(scopedByDbAndKind.code, scopedByDbAndKind.stderr).toBe(0);
    expect(orgOverview).toHaveBeenCalledTimes(1);
    expect(inboxMarkRead).toHaveBeenLastCalledWith(expect.anything(), {
      all: true,
      databaseId: "db_notes",
      kinds: ["comment.mention", "comment.reply"],
    });

    // Ambient .flamingo.json / FLAMINGO_DATABASE_ID must NOT silently scope mark-read --all
    await writeFile(join(workDir, ".flamingo.json"), JSON.stringify({ db: "db_from_project" }));
    const ambientAll = await runTestCli(["inbox", "mark-read", "--all"], {
      backend: { inboxMarkRead },
      env: { FLAMINGO_DATABASE_ID: "db_from_env" },
    });
    expect(ambientAll.code, ambientAll.stderr).toBe(0);
    expect(inboxMarkRead).toHaveBeenLastCalledWith(expect.anything(), { all: true });
  });

  it("archives a single event or all read events (including --db and --kind scoping)", async () => {
    const inboxArchive = vi.fn<FlamingoBackend["inboxArchive"]>(async () => ({ updated: 2, unreadCount: 0 }));
    const orgOverview = vi.fn<FlamingoBackend["orgOverview"]>(async () => sampleOverview);

    const single = await runTestCli(["inbox", "archive", "evt_42"], { backend: { inboxArchive } });
    expect(single.code, single.stderr).toBe(0);
    expect(inboxArchive).toHaveBeenLastCalledWith(expect.anything(), { eventId: "evt_42" });
    expect(JSON.parse(single.stdout)).toEqual({ updated: 2, unreadCount: 0 });

    const allRead = await runTestCli(["inbox", "archive", "--read"], { backend: { inboxArchive } });
    expect(allRead.code, allRead.stderr).toBe(0);
    expect(inboxArchive).toHaveBeenLastCalledWith(expect.anything(), { allRead: true });

    const scopedByDbAndKind = await runTestCli(
      ["inbox", "archive", "--read", "--db", "Notes", "--kind", "pages.publish"],
      { backend: { inboxArchive, orgOverview } },
    );
    expect(scopedByDbAndKind.code, scopedByDbAndKind.stderr).toBe(0);
    expect(orgOverview).toHaveBeenCalledTimes(1);
    expect(inboxArchive).toHaveBeenLastCalledWith(expect.anything(), {
      allRead: true,
      databaseId: "db_notes",
      kinds: ["pages.publish"],
    });

    // Ambient .flamingo.json / FLAMINGO_DATABASE_ID must NOT silently scope archive --read
    await writeFile(join(workDir, ".flamingo.json"), JSON.stringify({ db: "db_from_project" }));
    const ambientRead = await runTestCli(["inbox", "archive", "--read"], {
      backend: { inboxArchive },
      env: { FLAMINGO_DATABASE_ID: "db_from_env" },
    });
    expect(ambientRead.code, ambientRead.stderr).toBe(0);
    expect(inboxArchive).toHaveBeenLastCalledWith(expect.anything(), { allRead: true });
  });

  it("posts notifications with optional --body, --href, --to, --dedupe-key, and --db", async () => {
    const inboxNotify = vi.fn<FlamingoBackend["inboxNotify"]>(async (_auth, input) =>
      makeEvent({
        title: input.title,
        body: input.body ?? null,
        href: input.href ?? null,
        databaseId: input.databaseId ?? null,
      }),
    );

    const res = await runTestCli(
      [
        "inbox",
        "notify",
        "Review ready",
        "--body",
        "PR #42 needs approval",
        "--href",
        "/databases/db_1",
        "--to",
        "usr_2",
        "--dedupe-key",
        "pr-42",
        "--db",
        "db_1",
      ],
      { backend: { inboxNotify } },
    );

    expect(res.code, res.stderr).toBe(0);
    expect(inboxNotify).toHaveBeenCalledWith(expect.anything(), {
      title: "Review ready",
      body: "PR #42 needs approval",
      href: "/databases/db_1",
      recipientUserId: "usr_2",
      dedupeKey: "pr-42",
      databaseId: "db_1",
    });
    expect(JSON.parse(res.stdout)).toMatchObject({ title: "Review ready", databaseId: "db_1" });
  });

  it("watches for new inbox events with --after-seq, --unread, --timeout, --max-events, and --db", async () => {
    const inboxWatch = vi.fn<FlamingoBackend["inboxWatch"]>(async (): Promise<InboxWatchResponse> => ({
      events: [makeEvent({ seq: 43, id: "evt_43" })],
      lastSeq: 43,
      unreadCount: 1,
      timedOut: false,
    }));

    const res = await runTestCli(
      ["inbox", "watch", "--after-seq", "42", "--unread", "--timeout", "15000", "--max-events", "10", "--db", "db_1"],
      { backend: { inboxWatch } },
    );

    expect(res.code, res.stderr).toBe(0);
    expect(inboxWatch).toHaveBeenCalledWith(expect.anything(), {
      afterSeq: 42,
      unreadOnly: true,
      timeoutMs: 15000,
      maxEvents: 10,
      databaseId: "db_1",
    });
    expect(JSON.parse(res.stdout)).toMatchObject({ lastSeq: 43, timedOut: false });
  });

  it("supports --dry-run offline without connecting for mark-read, archive, and notify", async () => {
    const cases: Array<{ argv: string[]; expectedCommand: string; expectedInput: Record<string, unknown> }> = [
      {
        argv: ["inbox", "mark-read", "evt_42", "--dry-run"],
        expectedCommand: "inbox mark-read",
        expectedInput: { action: "mark_read", eventId: "evt_42" },
      },
      {
        argv: ["inbox", "mark-read", "--all", "--dry-run"],
        expectedCommand: "inbox mark-read",
        expectedInput: { action: "mark_read", all: true },
      },
      {
        argv: [
          "inbox",
          "mark-read",
          "--all",
          "--db",
          "Notes",
          "--kind",
          "comment.mention,comment.reply",
          "--dry-run",
        ],
        expectedCommand: "inbox mark-read",
        expectedInput: {
          action: "mark_read",
          all: true,
          databaseId: "Notes",
          kinds: ["comment.mention", "comment.reply"],
        },
      },
      {
        argv: ["inbox", "archive", "evt_42", "--dry-run"],
        expectedCommand: "inbox archive",
        expectedInput: { action: "archive", eventId: "evt_42" },
      },
      {
        argv: ["inbox", "archive", "--read", "--dry-run"],
        expectedCommand: "inbox archive",
        expectedInput: { action: "archive", allRead: true },
      },
      {
        argv: ["inbox", "archive", "--read", "--db", "Notes", "--kind", "pages.publish", "--dry-run"],
        expectedCommand: "inbox archive",
        expectedInput: {
          action: "archive",
          allRead: true,
          databaseId: "Notes",
          kinds: ["pages.publish"],
        },
      },
      {
        argv: [
          "inbox",
          "notify",
          "Build green",
          "--body",
          "All checks passed",
          "--href",
          "/inbox",
          "--to",
          "usr_2",
          "--dedupe-key",
          "build-1",
          "--db",
          "Notes",
          "--dry-run",
        ],
        expectedCommand: "inbox notify",
        expectedInput: {
          action: "notify",
          title: "Build green",
          body: "All checks passed",
          databaseId: "Notes",
          href: "/inbox",
          recipientUserId: "usr_2",
          dedupeKey: "build-1",
        },
      },
    ];

    for (const testCase of cases) {
      const res = await runTestCli(testCase.argv, { failOnConnect: true });
      expect(res.code, `${testCase.argv.join(" ")}: ${res.stderr}`).toBe(0);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stdout)).toEqual({
        command: testCase.expectedCommand,
        toolName: "inbox_manage",
        dryRun: true,
        validated: true,
        input: testCase.expectedInput,
      });
    }
  });

  it("enforces mutual exclusion, rejects bulk-only --db/--kind on single event mutations, and validates options with INVALID_QUERY", async () => {
    const cases: string[][] = [
      // Mutual exclusion / missing selector
      ["inbox", "mark-read", "--json-errors"],
      ["inbox", "mark-read", "evt_42", "--all", "--json-errors"],
      ["inbox", "mark-read", "   ", "--json-errors"],
      ["inbox", "archive", "--json-errors"],
      ["inbox", "archive", "evt_42", "--read", "--json-errors"],
      ["inbox", "archive", "   ", "--json-errors"],
      // Bulk-only flags rejected on single-event mutations & invalid bulk flag values
      ["inbox", "mark-read", "evt_42", "--db", "db_1", "--json-errors"],
      ["inbox", "mark-read", "evt_42", "--kind", "notification", "--json-errors"],
      ["inbox", "mark-read", "--all", "--db", "   ", "--json-errors"],
      ["inbox", "mark-read", "--all", "--kind", "unknown.kind", "--json-errors"],
      ["inbox", "mark-read", "--all", "--kind", "comment.mention,", "--json-errors"],
      ["inbox", "archive", "evt_42", "--db", "db_1", "--json-errors"],
      ["inbox", "archive", "evt_42", "--kind", "notification", "--json-errors"],
      ["inbox", "archive", "--read", "--db", "   ", "--json-errors"],
      ["inbox", "archive", "--read", "--kind", "unknown.kind", "--json-errors"],
      ["inbox", "archive", "--read", "--kind", " ", "--json-errors"],
      // list option validation
      ["inbox", "list", "--filter", "pending", "--json-errors"],
      ["inbox", "list", "--kind", "unknown.kind", "--json-errors"],
      ["inbox", "list", "--limit", "0", "--json-errors"],
      ["inbox", "list", "--limit", "101", "--json-errors"],
      ["inbox", "list", "--limit", "1e2", "--json-errors"],
      ["inbox", "list", "--before-seq", "0", "--json-errors"],
      ["inbox", "list", "--before-seq", "-3", "--json-errors"],
      ["inbox", "list", "--db", "   ", "--json-errors"],
      // notify option validation
      ["inbox", "notify", "   ", "--json-errors"],
      ["inbox", "notify", "x".repeat(161), "--json-errors"],
      ["inbox", "notify", "Hi", "--body", "   ", "--json-errors"],
      ["inbox", "notify", "Hi", "--href", "https://evil.example/x", "--json-errors"],
      ["inbox", "notify", "Hi", "--href", "//evil.example/x", "--json-errors"],
      ["inbox", "notify", "Hi", "--href", "javascript:alert(1)", "--json-errors"],
      ["inbox", "notify", "Hi", "--to", "   ", "--json-errors"],
      ["inbox", "notify", "Hi", "--dedupe-key", "   ", "--json-errors"],
      ["inbox", "notify", "Hi", "--dedupe-key", "k".repeat(121), "--json-errors"],
      ["inbox", "notify", "Hi", "--db", "   ", "--json-errors"],
      // watch option validation
      ["inbox", "watch", "--after-seq", "-1", "--json-errors"],
      ["inbox", "watch", "--after-seq", "abc", "--json-errors"],
      ["inbox", "watch", "--timeout", "-10", "--json-errors"],
      ["inbox", "watch", "--timeout", "30001", "--json-errors"],
      ["inbox", "watch", "--timeout", "1000.5", "--json-errors"],
      ["inbox", "watch", "--max-events", "0", "--json-errors"],
      ["inbox", "watch", "--max-events", "101", "--json-errors"],
      ["inbox", "watch", "--max-events", "1.5", "--json-errors"],
      ["inbox", "watch", "--db", "   ", "--json-errors"],
    ];

    for (const argv of cases) {
      const res = await runTestCli(argv, { failOnConnect: true });
      expect(res.code, `expected failure for ${argv.join(" ")}`).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stderr), argv.join(" ")).toMatchObject({
        error: { code: "INVALID_QUERY" },
      });
    }
  });
});
