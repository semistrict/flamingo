import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { CommentsManageInput, CommentsManageResult, FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { runCli } from "./cli.ts";

let configDir: string;
let workDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-comments-cfg-"));
  workDir = await mkdtemp(join(tmpdir(), "flamingo-comments-work-"));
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
    isInteractive?: boolean;
    confirm?: (prompt: string) => Promise<boolean>;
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
      env: { FLAMINGO_CONFIG_DIR: configDir, FLAMINGO_URL: "http://127.0.0.1:8787", ...opts.env },
      cwd: workDir,
      isInteractive: opts.isInteractive,
      confirm: opts.confirm,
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

function makeThread(overrides: Partial<Extract<CommentsManageResult, { action: "get" }>["thread"]> = {}) {
  return {
    id: "thr_1",
    route: "/dashboard",
    url: "https://example.test/sites/org_1/site_1/dashboard#comment=thr_1",
    status: "open" as const,
    body: "Please check this chart.",
    anchor: { type: "page" },
    author: { id: "usr_1", name: "Alice", type: "user" },
    replyCount: 0,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("flamingo comments CLI workflows", () => {
  it("lists comment threads with --status, --route, --mention, and --limit", async () => {
    const commentsManage = vi.fn<FlamingoBackend["commentsManage"]>(async (_auth, input): Promise<CommentsManageResult> => ({
      action: "list",
      siteId: input.siteId!,
      status: input.action === "list" ? (input.status ?? "open") : "open",
      route: input.action === "list" ? (input.route ?? null) : null,
      mention: input.action === "list" ? (input.mention ?? null) : null,
      total: 1,
      threads: [makeThread()],
    }));

    const res = await runTestCli(
      [
        "comments",
        "list",
        "--site",
        "site_1",
        "--status",
        "resolved",
        "--route",
        "dashboard",
        "--mention",
        "@reviewer",
        "--limit",
        "25",
      ],
      { backend: { commentsManage } },
    );

    expect(res.code, res.stderr).toBe(0);
    expect(commentsManage).toHaveBeenCalledTimes(1);
    expect(commentsManage.mock.calls[0]![1]).toEqual<CommentsManageInput>({
      siteId: "site_1",
      action: "list",
      status: "resolved",
      route: "/dashboard",
      mention: "@reviewer",
      limit: 25,
    });
    expect(JSON.parse(res.stdout)).toMatchObject({ action: "list", total: 1 });
  });

  it("lists the caller's threads on all sites with --all-sites --mine, whatever the default site", async () => {
    const commentsManage = vi.fn<FlamingoBackend["commentsManage"]>(async (): Promise<CommentsManageResult> => ({
      action: "list",
      siteId: null,
      status: "open",
      route: null,
      mention: null,
      mine: true,
      total: 1,
      threads: [makeThread({ site: { id: "site_2", name: "Roadmap" } })],
    }));
    const res = await runTestCli(["comments", "list", "--all-sites", "--mine"], {
      backend: { commentsManage },
      env: { FLAMINGO_SITE_ID: "site_1" },
    });
    expect(res.code, res.stderr).toBe(0);
    expect(commentsManage.mock.calls[0]![1]).toEqual({ action: "list", mine: true });
    expect(JSON.parse(res.stdout)).toMatchObject({ siteId: null, threads: [{ site: { name: "Roadmap" } }] });

    const both = await runTestCli(["comments", "list", "--all-sites", "--site", "site_1", "--json-errors"], { failOnConnect: true });
    expect(both.code).toBe(1);
    expect(JSON.parse(both.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });
  });

  it("rejects invalid --status and --limit locally with INVALID_QUERY", async () => {
    for (const status of ["closed", "pending", ""]) {
      const res = await runTestCli(
        ["comments", "list", "--site", "site_1", "--status", status, "--json-errors"],
        { failOnConnect: true },
      );
      expect(res.code).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stderr)).toMatchObject({
        error: {
          code: "INVALID_QUERY",
          details: { status, validStatuses: ["open", "resolved", "all"] },
        },
      });
    }

    for (const limit of ["0", "-5", "101", "12.5", "abc", "1e2", ""]) {
      const res = await runTestCli(
        ["comments", "list", "--site", "site_1", `--limit=${limit}`, "--json-errors"],
        { failOnConnect: true },
      );
      expect(res.code).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stderr)).toMatchObject({
        error: {
          code: "INVALID_QUERY",
          details: { limit, min: 1, max: 100 },
        },
      });
    }
  });

  it("gets a single comment thread", async () => {
    const commentsManage = vi.fn<FlamingoBackend["commentsManage"]>(async (_auth, input): Promise<CommentsManageResult> => ({
      action: "get",
      siteId: input.siteId!,
      thread: makeThread({ id: "thr_42" }),
    }));

    const res = await runTestCli(["comments", "get", "thr_42", "--site", "site_1"], {
      backend: { commentsManage },
    });

    expect(res.code, res.stderr).toBe(0);
    expect(commentsManage).toHaveBeenCalledWith(expect.anything(), {
      siteId: "site_1",
      action: "get",
      threadId: "thr_42",
    });
    expect(JSON.parse(res.stdout)).toMatchObject({ action: "get", thread: { id: "thr_42" } });
  });

  it("posts a new comment thread with optional --quote", async () => {
    const commentsManage = vi.fn<FlamingoBackend["commentsManage"]>(async (_auth, input): Promise<CommentsManageResult> => ({
      action: "create",
      siteId: input.siteId!,
      thread: makeThread({ id: "thr_new", route: "/pricing", body: "Typo here" }),
      url: "https://example.test/sites/org_1/site_1/pricing#comment=thr_new",
    }));

    const res = await runTestCli(
      ["comments", "post", "/pricing", "Typo here", "--quote", "Enterprize plan", "--site", "site_1"],
      { backend: { commentsManage } },
    );

    expect(res.code, res.stderr).toBe(0);
    expect(commentsManage).toHaveBeenCalledWith(expect.anything(), {
      siteId: "site_1",
      action: "create",
      route: "/pricing",
      body: "Typo here",
      quote: "Enterprize plan",
    });
    expect(JSON.parse(res.stdout)).toMatchObject({ action: "create", thread: { id: "thr_new" } });
  });

  it("replies to, resolves, and reopens a comment thread", async () => {
    const commentsManage = vi.fn<FlamingoBackend["commentsManage"]>(async (_auth, input): Promise<CommentsManageResult> => {
      if (input.action === "reply") {
        return {
          action: "reply",
          siteId: input.siteId!,
          threadId: input.threadId,
          reply: {
            id: "rep_1",
            body: input.body,
            author: { id: "usr_1", name: "Alice", type: "user" },
            reactions: {},
            createdAt: "2026-06-01T00:01:00.000Z",
            updatedAt: "2026-06-01T00:01:00.000Z",
          },
        };
      }
      if (input.action === "resolve") {
        return { action: "resolve", siteId: input.siteId!, thread: makeThread({ id: input.threadId, status: "resolved" }) };
      }
      if (input.action === "reopen") {
        return { action: "reopen", siteId: input.siteId!, thread: makeThread({ id: input.threadId, status: "open" }) };
      }
      throw new Error(`Unexpected action: ${input.action}`);
    });

    const replyRes = await runTestCli(["comments", "reply", "thr_1", "Fixed!", "--site", "site_1"], {
      backend: { commentsManage },
    });
    expect(replyRes.code, replyRes.stderr).toBe(0);
    expect(commentsManage).toHaveBeenLastCalledWith(expect.anything(), {
      siteId: "site_1",
      action: "reply",
      threadId: "thr_1",
      body: "Fixed!",
    });

    const resolveRes = await runTestCli(["comments", "resolve", "thr_1", "--site", "site_1"], {
      backend: { commentsManage },
    });
    expect(resolveRes.code, resolveRes.stderr).toBe(0);
    expect(commentsManage).toHaveBeenLastCalledWith(expect.anything(), {
      siteId: "site_1",
      action: "resolve",
      threadId: "thr_1",
    });

    const reopenRes = await runTestCli(["comments", "reopen", "thr_1", "--site", "site_1"], {
      backend: { commentsManage },
    });
    expect(reopenRes.code, reopenRes.stderr).toBe(0);
    expect(commentsManage).toHaveBeenLastCalledWith(expect.anything(), {
      siteId: "site_1",
      action: "reopen",
      threadId: "thr_1",
    });
  });

  it("supports --dry-run offline without connecting for mutating commands", async () => {
    const cases: Array<{ argv: string[]; expectedCommand: string; expectedInput: Record<string, unknown> }> = [
      {
        argv: ["comments", "post", "pricing", "Check copy", "--quote", "Free tier", "--site", "site_1", "--dry-run"],
        expectedCommand: "comments post",
        expectedInput: { siteId: "site_1", action: "create", route: "/pricing", body: "Check copy", quote: "Free tier" },
      },
      {
        argv: ["comments", "reply", "thr_1", "On it", "--site", "site_1", "--dry-run"],
        expectedCommand: "comments reply",
        expectedInput: { siteId: "site_1", action: "reply", threadId: "thr_1", body: "On it" },
      },
      {
        argv: ["comments", "resolve", "thr_1", "--dry-run"],
        expectedCommand: "comments resolve",
        expectedInput: { action: "resolve", threadId: "thr_1" },
      },
      {
        argv: ["comments", "reopen", "thr_1", "--dry-run"],
        expectedCommand: "comments reopen",
        expectedInput: { action: "reopen", threadId: "thr_1" },
      },
      {
        argv: ["comments", "delete", "thr_1", "rep_2", "--dry-run"],
        expectedCommand: "comments delete",
        expectedInput: { action: "delete", threadId: "thr_1", replyId: "rep_2" },
      },
    ];

    for (const testCase of cases) {
      const res = await runTestCli(testCase.argv, { failOnConnect: true, isInteractive: false });
      expect(res.code, res.stderr).toBe(0);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stdout)).toEqual({
        command: testCase.expectedCommand,
        toolName: "comments_manage",
        dryRun: true,
        validated: true,
        input: testCase.expectedInput,
      });
    }
  });

  it("enforces destructive confirmation for comments delete unless --force is passed", async () => {
    const commentsManage = vi.fn<FlamingoBackend["commentsManage"]>(async (_auth, input): Promise<CommentsManageResult> => ({
      action: "delete",
      siteId: input.siteId!,
      threadId: input.action === "delete" ? input.threadId : "thr_1",
      ...(input.action === "delete" && input.replyId ? { replyId: input.replyId } : {}),
      deleted: true,
    }));

    // Non-interactive without --force fails closed before connecting.
    const refused = await runTestCli(
      ["comments", "delete", "thr_1", "--site", "site_1", "--json-errors"],
      { backend: { commentsManage }, isInteractive: false },
    );
    expect(refused.code).toBe(1);
    expect(commentsManage).not.toHaveBeenCalled();
    expect(JSON.parse(refused.stderr)).toMatchObject({
      error: { code: "INVALID_QUERY", details: { command: "comments delete thr_1", destructive: true } },
    });

    // Interactive decline aborts cleanly without connecting.
    const confirmDecline = vi.fn(async () => false);
    const aborted = await runTestCli(
      ["comments", "delete", "thr_1", "rep_2", "--site", "site_1"],
      { backend: { commentsManage }, isInteractive: true, confirm: confirmDecline },
    );
    expect(aborted.code).toBe(1);
    expect(confirmDecline).toHaveBeenCalledWith("Confirm comments delete thr_1 rep_2? [y/N]");
    expect(aborted.stderr).toContain("Aborted.");
    expect(commentsManage).not.toHaveBeenCalled();

    // --force deletes a whole thread.
    const deletedThread = await runTestCli(
      ["comments", "delete", "thr_1", "--site", "site_1", "--force"],
      { backend: { commentsManage }, isInteractive: false },
    );
    expect(deletedThread.code, deletedThread.stderr).toBe(0);
    expect(commentsManage).toHaveBeenLastCalledWith(expect.anything(), {
      siteId: "site_1",
      action: "delete",
      threadId: "thr_1",
    });

    // --force deletes a single reply.
    const deletedReply = await runTestCli(
      ["comments", "delete", "thr_1", "rep_2", "--site", "site_1", "--force"],
      { backend: { commentsManage }, isInteractive: false },
    );
    expect(deletedReply.code, deletedReply.stderr).toBe(0);
    expect(commentsManage).toHaveBeenLastCalledWith(expect.anything(), {
      siteId: "site_1",
      action: "delete",
      threadId: "thr_1",
      replyId: "rep_2",
    });
  });

  it("fails comments delete when no database is selected before prompting confirmation", async () => {
    const confirm = vi.fn(async () => true);
    const res = await runTestCli(
      ["comments", "delete", "thr_1", "--json-errors"],
      { failOnConnect: true, isInteractive: true, confirm },
    );
    expect(res.code).toBe(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(res.transport).not.toHaveBeenCalled();
    expect(JSON.parse(res.stderr)).toMatchObject({
      error: { code: "INVALID_QUERY" },
    });
  });

  it("validates required and malformed positionals with INVALID_QUERY", async () => {
    const cases = [
      ["comments", "get", "--json-errors"],
      ["comments", "get", "bad/id", "--json-errors"],
      ["comments", "post", "/", "--json-errors"],
      ["comments", "post", "/", "   ", "--json-errors"],
      ["comments", "post", "/../escape", "hi", "--json-errors"],
      ["comments", "reply", "thr_1", "   ", "--json-errors"],
      ["comments", "resolve", "  ", "--json-errors"],
      ["comments", "reopen", "..", "--json-errors"],
      ["comments", "delete", "thr_1", "bad/reply", "--json-errors"],
    ];

    for (const argv of cases) {
      const res = await runTestCli(argv, { failOnConnect: true });
      expect(res.code, `expected failure for ${argv.join(" ")}`).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stderr)).toMatchObject({
        error: { code: "INVALID_QUERY" },
      });
    }
  });
});
