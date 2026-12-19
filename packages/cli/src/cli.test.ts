import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { findCommand, FLAMINGO_COMMANDS, isCommandPermitted, type FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { FlamingoError, resolveOrgTheme, type BatchOperation, type LogEntry, type QueryResponse, type RecordEnvelope } from "@flamingo/protocol";
import { fetchSingleRecord } from "./assets.ts";
import type { FlamingoConnection } from "./connection.ts";
import { CLI_COMMANDS, GLOBAL_OPTIONS, collectSiteFiles, pageIdForRoute, runCli } from "./index.ts";
import { OVERRIDDEN_COMMANDS, SERVER_COMMANDS } from "./commands/server-commands.ts";
import pkg from "../package.json" with { type: "json" };

let configDir: string;
beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-config-"));
});
afterEach(async () => {
  await rm(configDir, { recursive: true, force: true });
});

/** Simulate the server's `/v1/commands/:name` descriptor endpoint for a given scope set. */
function makeCommandCatalogFetch(scopes?: string[]): typeof globalThis.fetch {
  const auth = testAuth(scopes);
  return async (input, init) => {
    const url = new URL(String(input));
    const match = /^\/v1\/commands\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const cmd = findCommand(decodeURIComponent(match[1]!));
      if (!cmd) {
        return Response.json(
          new FlamingoError("NOT_FOUND", `Unknown Flamingo command '${match[1]}'.`).toEnvelope(),
          { status: 404 },
        );
      }
      const hasAuth = Boolean(new Headers(init?.headers).get("authorization"));
      return Response.json({
        name: cmd.name,
        title: cmd.title,
        description: cmd.description,
        requiredScopes: cmd.requiredScopes,
        inputSchema: cmd.input["~standard"].jsonSchema.input({ target: "draft-2020-12" }),
        ...(hasAuth ? { permitted: isCommandPermitted(auth, cmd) } : {}),
      });
    }
    return new Response("Not Found", { status: 404 });
  };
}

/** Run the CLI against the real MCP server (in memory) over `backend`, as a credential with `scopes`. */
async function flamingo(
  argv: string[],
  backend: Partial<FlamingoBackend> = {},
  scopes?: string[],
  opts?: {
    fetchCatalog?: typeof globalThis.fetch;
    signal?: AbortSignal;
    env?: Record<string, string | undefined>;
    isInteractive?: boolean;
    confirm?: (prompt: string) => Promise<boolean>;
  },
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    io: {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
      env: { FLAMINGO_CONFIG_DIR: configDir, FLAMINGO_URL: "http://127.0.0.1:8787", ...opts?.env },
      isInteractive: opts?.isInteractive,
      confirm: opts?.confirm,
    },
    transport: async () => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await createFlamingoMcpServer({ backend: stubBackend(backend), auth: testAuth(scopes) }).connect(serverSide);
      return clientSide;
    },
    fetchCatalog: opts?.fetchCatalog,
    signal: opts?.signal,
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

const emptyPage: QueryResponse = { records: [], nextCursor: null, ops: { read: 0, write: 0, delete: 0, quotaRemaining: 1 } };

describe("flamingo CLI: server commands", () => {
  it("has a flat subcommand for every non-overridden MCP tool (with zero `manage` paths), with no option shadowing a global one", () => {
    const paths = CLI_COMMANDS.map((c) => c.path.join(" "));
    for (const cmd of CLI_COMMANDS) {
      expect(cmd.path).not.toContain("manage");
    }
    for (const { name } of FLAMINGO_COMMANDS) {
      if (OVERRIDDEN_COMMANDS.has(name)) continue;
      const serverMatches = SERVER_COMMANDS.filter((c) => c.toolName === name);
      expect(serverMatches.length, `expected CLI subcommand(s) for ${name}`).toBeGreaterThan(0);
      for (const match of serverMatches) {
        expect(paths).toContain(match.path.join(" "));
      }
    }
    expect(new Set(paths).size).toBe(paths.length);
    for (const command of CLI_COMMANDS) {
      for (const option of Object.keys(command.options ?? {})) expect(Object.keys(GLOBAL_OPTIONS)).not.toContain(option);
    }
  });

  it("surfaces theme guidance before authoring pages through CLI workflows and direct writes", async () => {
    for (const path of [[], ["init"], ["sync"], ["pages"], ["pages", "push"], ["records", "mutate"]]) {
      const help = await flamingo([...path, "--help"]);
      expect(help.stdout).toContain("org inspect theme");
      expect(help.stdout).toContain("var(--card)");
    }
  });

  it("runs a tool with options coerced from its input schema and --db as the default database", async () => {
    const recordsQuery = vi.fn<FlamingoBackend["recordsQuery"]>(async () => emptyPage);
    const res = await flamingo(
      ["records", "query", "--collection", "tasks", "--limit", "5", "--explain", "--select", '["title"]', "--db", "db_1"],
      { recordsQuery },
    );

    expect(res).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(res.stdout)).toEqual(emptyPage);
    expect(recordsQuery).toHaveBeenCalledWith(expect.anything(), {
      databaseId: "db_1",
      query: { collection: "tasks", collectionGroup: false, recursive: false, limit: 5, explain: true, select: ["title"] },
    });
  });

  it("tails a database log: recent entries oldest first, then new ones followed from lastSeq", async () => {
    const entry = (seq: number, message: string): LogEntry => ({
      seq,
      ts: `2026-12-06T00:00:0${seq}.000Z`,
      level: "warn",
      source: "request",
      message,
      code: "RULE_DENIED",
      route: null,
      actor: { id: "usr_1", type: "user", name: "Alice" },
      details: {},
    });
    const logsQuery = vi.fn<FlamingoBackend["logsQuery"]>(async () => ({
      entries: [entry(2, "second"), entry(1, "first")],
      nextBeforeSeq: null,
      lastSeq: 2,
    }));
    const logsWatch = vi.fn<FlamingoBackend["logsWatch"]>(async (_auth, input) =>
      input.afterSeq === 2
        ? { entries: [entry(3, "third")], lastSeq: 3, timedOut: false }
        : { entries: [], lastSeq: input.afterSeq ?? 3, timedOut: true },
    );
    const res = await flamingo(["logs", "-f", "--db", "db_1", "-n", "2", "--level", "warn", "--timeout", "1s"], {
      logsQuery,
      logsWatch,
    });

    expect(res.code).toBe(0);
    expect(res.stdout.split("\n")).toEqual([
      "2026-12-06T00:00:01.000Z WARN  request first [RULE_DENIED] (Alice)",
      "2026-12-06T00:00:02.000Z WARN  request second [RULE_DENIED] (Alice)",
      "2026-12-06T00:00:03.000Z WARN  request third [RULE_DENIED] (Alice)",
    ]);
    expect(logsQuery).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ databaseId: "db_1", minLevel: "warn", limit: 2 }));
    expect(logsWatch.mock.calls[0]![1]).toMatchObject({ databaseId: "db_1", minLevel: "warn", afterSeq: 2 });
    expect(logsWatch.mock.calls[1]![1]).toMatchObject({ afterSeq: 3 });

    // One-shot query mode without --follow
    const oneShot = await flamingo(["logs", "--db", "db_1", "--json"], { logsQuery });
    expect(oneShot.code).toBe(0);
    expect(JSON.parse(oneShot.stdout)).toMatchObject({ lastSeq: 2 });
  });

  it("takes the whole input as --input JSON, with bound action and options overriding its fields", async () => {
    const folderCreate = vi.fn<FlamingoBackend["folderCreate"]>(async (_auth, input) => ({
      id: "fld_9",
      orgId: "tnt_1",
      name: input.name,
      createdAt: "2026-12-05T00:00:00.000Z",
    }));
    const res = await flamingo(
      ["database", "folder-create", "--input", '{"name":"From JSON"}', "--name", "Board"],
      { folderCreate },
    );

    expect(res.code).toBe(0);
    expect(folderCreate).toHaveBeenCalledWith(expect.anything(), { name: "Board" });
  });

  it("forwards --agent and FLAMINGO_AGENT_NAME display name to the MCP transport", async () => {
    const seenAgentNames: Array<string | undefined> = [];
    const runWithAgent = async (argv: string[], envExtra: Record<string, string> = {}) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCli(argv, {
        io: {
          stdout: (m) => stdout.push(m),
          stderr: (m) => stderr.push(m),
          env: { FLAMINGO_CONFIG_DIR: configDir, FLAMINGO_URL: "http://127.0.0.1:8787", ...envExtra },
        },
        transport: async (target) => {
          seenAgentNames.push(target.agentName);
          const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
          await createFlamingoMcpServer({
            backend: stubBackend({ recordsQuery: async () => emptyPage }),
            auth: testAuth(),
          }).connect(serverSide);
          return clientSide;
        },
      });
      return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
    };

    const res1 = await runWithAgent(["records", "query", "--collection", "tasks", "--db", "db_1", "--agent", "Codex"]);
    expect(res1.code).toBe(0);
    const res2 = await runWithAgent(["records", "query", "--collection", "tasks", "--db", "db_1"], {
      FLAMINGO_AGENT_NAME: "Claude Code",
    });
    expect(res2.code).toBe(0);
    expect(seenAgentNames).toEqual(["Codex", "Claude Code"]);
  });

  it("manages connections through MCP and scopes only database actions to --db", async () => {
    const calls: unknown[] = [];
    const backend: Partial<FlamingoBackend> = {
      connectionsManage: async (_, input) => { calls.push(input); return { status: "applied" }; },
      connectionsInspect: async (_, section) => ({ section }),
      connectionsConnect: async (_, input) => ({ url: "https://example.test/v1/orgs/org/connections?connect=" + input.api }),
    };
    const scopes = ["connections:manage", "data:write"];
    const run = (...args: string[]) => flamingo(["connections", ...args, "--db", "db_1"], backend, scopes);
    expect((await run("inspect", "members")).stdout).toContain("members");
    const registration = { kind: "oauth2", preset: "google", clientId: "client", host: "calendarmcp.googleapis.com" };
    expect((await run("create", "--name", "calendar", "--registration", JSON.stringify(registration))).code).toBe(0);
    expect((await run("grant", "--name", "calendar", "--api", "agenda", "--revision", "r", "--generation", "g")).code).toBe(0);
    expect(calls).toEqual([
      { action: "create", name: "calendar", registration },
      { action: "grant", name: "calendar", databaseId: "db_1", api: "agenda", revision: "r", generation: "g" },
    ]);
    expect((await run("connect", "--api", "agenda", "--print")).stdout).toContain("connect=agenda");
    expect((await run("create", "--secret", "unsafe")).code).not.toBe(0);
  });

  it("opens a view in the default browser unless the caller requests a side-panel link", async () => {
    const openUrl = vi.fn();
    const url = "https://example.test/sites/org/db/details#flamingo-view=example";
    const backend = stubBackend({
      views: () => ({
        open: async (route, name) => ({ route, name: name!, url, expiresAt: "2026-01-01T00:05:00Z" }),
        list: async () => [],
        current: () => { throw new Error("unexpected"); },
      }),
    });
    for (const extra of [[], ["--print"]]) {
      const output: string[] = [];
      const code = await runCli(["view", "open", "--name", "Left", "--route", "/details", ...extra], {
        io: {
          openUrl, stdout: (msg) => output.push(msg), stderr: (msg) => output.push(msg),
          env: { FLAMINGO_CONFIG_DIR: configDir, FLAMINGO_DATABASE_ID: "db_1", FLAMINGO_URL: "https://example.test" },
        },
        transport: async () => {
          const [client, server] = InMemoryTransport.createLinkedPair();
          await createFlamingoMcpServer({ backend, auth: testAuth() }).connect(server);
          return client;
        },
      });
      expect(code, output.join("\n")).toBe(0);
      expect(JSON.parse(output[0]!)).toMatchObject({ name: "Left", route: "/details", url });
      expect(openUrl).toHaveBeenCalledExactlyOnceWith(url);
    }
  });

  it("binds commands and collection polls to the host thread and keeps raw thread names local", async () => {
    const targets: Array<string | undefined> = [];
    const info = { id: "ses_a", name: "Invoices", status: "active" as const, agent: "Builder", createdAt: "", updatedAt: "" };
    const backend = stubBackend({
      orgThemeGet: async () => resolveOrgTheme({
        theme: { appearance: "dark", guidelines: "Use compact typography." },
        updatedBy: null, updatedAt: "", version: 1,
      }),
      thread: () => ({
        start: async (name) => ({ ...info, name: name! }),
        status: async () => info,
        end: async () => ({ ended: true }),
      }),
      recordsWatch: async (_, { watch }) => {
        expect(watch).toMatchObject({
          collection: "tasks", where: { status: { $eq: "pending" } }, afterSeq: 7, timeoutMs: 0,
        });
        return {
          collection: watch.collection, collectionGroup: false, recursive: false,
          lastSeq: 7, snapshot: null, events: [], overflow: null, timedOut: true, reason: "timeout",
        };
      },
    });
    const run = async (args: string[], extra: Record<string, string> = {}) => {
      const out: string[] = [];
      const code = await runCli(args, {
        io: {
          stdout: (s) => out.push(s), stderr: (s) => out.push(s),
          env: {
            FLAMINGO_CONFIG_DIR: configDir,
            FLAMINGO_URL: "http://127.0.0.1:8787",
            T3CODE_THREAD_ID: "private-thread",
            FLAMINGO_DATABASE_ID: "db_1",
            ...extra,
          },
        },
        transport: async ({ thread }) => {
          targets.push(thread);
          const [client, server] = InMemoryTransport.createLinkedPair();
          await createFlamingoMcpServer({ backend, auth: testAuth() }).connect(server);
          return client;
        },
      });
      expect(code, out.join("\n")).toBe(0);
      return JSON.parse(out[0]!);
    };
    expect(await run(["session", "start", "--name", "Invoices"])).toEqual({
      ...info, pageAuthoring: {
        guide: expect.stringContaining("org inspect theme"), appearance: "dark", guidelines: "Use compact typography.",
      },
    });
    const poll = ["poll", "tasks", "--where", '{"status":{"$eq":"pending"}}', "--after-seq", "7", "--timeout-ms", "0"];
    expect(await run(poll)).toMatchObject({ lastSeq: 7 });
    await run(poll, { FLAMINGO_SESSION: "override" });
    await run(poll, { FLAMINGO_SESSION: "override", T3CODE_THREAD_ID: "other" });
    await run(poll, { T3CODE_THREAD_ID: "other" });
    expect(targets[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(targets[0]).toBe(targets[1]);
    expect(targets[2]).toBe(targets[3]);
    expect(new Set(targets).size).toBe(3);
  });

  it("validates input locally against the command's schema", async () => {
    const recordsQuery = vi.fn();
    const res = await flamingo(["records", "query", "--db", "db_1", "--limit", "500"], { recordsQuery });

    expect(res.code).toBe(1);
    expect(res.stderr).toContain("INVALID_QUERY: Invalid input for records_query");
    expect(res.stderr).toContain("collection");
    expect(recordsQuery).not.toHaveBeenCalled();
  });

  it("reports server errors with their hint", async () => {
    const res = await flamingo(["rules", "status", "--db", "db_x"], {
      rulesGet: async () => {
        throw new FlamingoError("NOT_FOUND", "No database 'db_x'.", { hint: "List databases with npx @semistrict/flamingo org inspect." });
      },
    });

    expect(res.code).toBe(1);
    expect(res.stderr).toBe("NOT_FOUND: No database 'db_x'.\nHint: List databases with npx @semistrict/flamingo org inspect.");
  });

  it("explains which scopes a command the credential cannot see needs when the server confirms permitted=false", async () => {
    const operations: BatchOperation[] = [{ op: "delete", path: "tasks/t1" }];
    const res = await flamingo(
      ["records", "mutate", "--db", "db_1", "--force", "--operations", JSON.stringify(operations)],
      {},
      ["data:read"],
      { fetchCatalog: makeCommandCatalogFetch(["data:read"]), env: { FLAMINGO_TOKEN: "tok_read" } },
    );

    expect(res.code).toBe(1);
    expect(res.stderr).toContain("FORBIDDEN_SCOPE: This credential cannot run 'records_mutate'.");
    expect(res.stderr).toContain("data:write");
  });

  it("does not emit FORBIDDEN_SCOPE without positive server evidence when descriptor inspection is unavailable", async () => {
    const operations: BatchOperation[] = [{ op: "delete", path: "tasks/t1" }];
    const res = await flamingo(["records", "mutate", "--db", "db_1", "--force", "--operations", JSON.stringify(operations)], {}, [
      "data:read",
    ]);

    expect(res.code).toBe(1);
    expect(res.stderr).toContain("NOT_FOUND:");
    expect(res.stderr).toContain("records_mutate");
    expect(res.stderr).toContain(`Flamingo CLI ${pkg.version}`);
    expect(res.stderr).toContain("npx @semistrict/flamingo@latest");
    expect(res.stderr).not.toContain("FORBIDDEN_SCOPE");
    expect(res.stderr).not.toContain("Sign in");
  });

  it("paginates listTools() via nextCursor and preserves the original ProtocolError when the tool is listed on a later page", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const listCursors: Array<string | undefined> = [];
    const code = await runCli(["records", "query", "--collection", "tasks", "--db", "db_1"], {
      io: {
        stdout: (m) => stdout.push(m),
        stderr: (m) => stderr.push(m),
        env: { FLAMINGO_CONFIG_DIR: configDir, FLAMINGO_URL: "http://127.0.0.1:8787", FLAMINGO_TOKEN: "tok_1" },
      },
      transport: async () => {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        serverSide.onmessage = (message) => {
          if (!("method" in message) || !("id" in message)) return;
          if (message.method === "initialize") {
            void serverSide.send({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "mock-paginated", version: "0.1.0" },
              },
            });
          } else if (message.method === "tools/list") {
            const cursor = (message.params as { cursor?: string } | undefined)?.cursor;
            listCursors.push(cursor);
            if (!cursor) {
              void serverSide.send({
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  tools: [{ name: "docs_get", inputSchema: { type: "object" } }],
                  nextCursor: "page-2",
                },
              });
            } else {
              void serverSide.send({
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  tools: [{ name: "records_query", inputSchema: { type: "object" } }],
                },
              });
            }
          } else if (message.method === "tools/call") {
            void serverSide.send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32602, message: "Upstream parameter mismatch" },
            });
          }
        };
        await serverSide.start();
        return clientSide;
      },
    });

    expect(code).toBe(1);
    expect(listCursors).toEqual([undefined, "page-2"]);
    expect(stderr.join("\n")).toContain("Upstream parameter mismatch");
    expect(stderr.join("\n")).not.toContain("FORBIDDEN_SCOPE");
    expect(stderr.join("\n")).not.toContain("NOT_FOUND");
  });

  it("preserves the original ProtocolError when listTools() itself fails", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(["records", "query", "--collection", "tasks", "--db", "db_1"], {
      io: {
        stdout: (m) => stdout.push(m),
        stderr: (m) => stderr.push(m),
        env: { FLAMINGO_CONFIG_DIR: configDir, FLAMINGO_URL: "http://127.0.0.1:8787", FLAMINGO_TOKEN: "tok_1" },
      },
      transport: async () => {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        serverSide.onmessage = (message) => {
          if (!("method" in message) || !("id" in message)) return;
          if (message.method === "initialize") {
            void serverSide.send({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "mock-broken-list", version: "0.1.0" },
              },
            });
          } else if (message.method === "tools/list") {
            void serverSide.send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32603, message: "Internal list error" },
            });
          } else if (message.method === "tools/call") {
            void serverSide.send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32602, message: "Original tool protocol error" },
            });
          }
        };
        await serverSide.start();
        return clientSide;
      },
    });

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("Original tool protocol error");
    expect(stderr.join("\n")).not.toContain("FORBIDDEN_SCOPE");
    expect(stderr.join("\n")).not.toContain("NOT_FOUND");
  });

  it("exits non-zero when the security audit fails", async () => {
    const res = await flamingo(["rules", "audit", "--db", "db_1"], {
      securityAudit: async () => ({
        version: "1.0.0",
        state: "fail",
        checks: [{ id: "open", title: "Open write", state: "fail" }],
      }),
    });

    expect(res.code).toBe(1);
    expect(res.stdout).toContain("Open write");
  });

  it("writes the PNG screenshot to --out and prints clean metadata JSON for pages preview", async () => {
    const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const pagesPreview = vi.fn<FlamingoBackend["pagesPreview"]>(async () => ({
      screenshotBase64: Buffer.from(pngBytes).toString("base64"),
      mimeType: "image/png",
      device: "mobile",
      width: 390,
      height: 844,
      contentHeight: 844,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      title: "Draft Card",
      colorScheme: "dark",
      console: [{ type: "log", text: "ready" }],
      pageErrors: [],
      failedRequests: [],
    }));
    const outFile = join(configDir, "preview.png");
    const res = await flamingo(["pages", "preview", "--html", "<h1>Hi</h1>", "--device", "mobile", "--out", outFile], {
      pagesPreview,
    });

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      device: "mobile",
      width: 390,
      height: 844,
      contentHeight: 844,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      title: "Draft Card",
      screenshotBytes: pngBytes.byteLength,
      savedTo: outFile,
    });
    expect(parsed).not.toHaveProperty("screenshotBase64");
    expect(new Uint8Array(await readFile(outFile))).toEqual(pngBytes);
  });
});

describe("flamingo CLI: help and sign-in", () => {
  it("lists every command, a group's commands, and a command's options", async () => {
    const overview = await flamingo(["--help"]);
    expect(overview.code).toBe(0);
    expect(overview.stdout).toContain("Usage: npx @semistrict/flamingo <command>");
    expect(overview.stdout).toContain("pages push <dir>");
    expect(overview.stdout).toContain("records query");
    expect(overview.stdout).toContain("database folder-create");
    expect(overview.stdout).not.toContain("database manage");

    const group = await flamingo(["rules"]);
    expect(group.stdout).toContain("rules push <rules>");
    expect(group.stdout).toContain("rules plan");
    expect(group.stdout).toContain("rules apply");
    expect(group.stdout).not.toContain("rules inspect");
    expect(group.stdout).not.toContain("rules manage");

    const command = await flamingo(["records", "query", "--help"]);
    expect(command.stdout).toContain("--collection <string>");
    expect(command.stdout).toContain("--where <json>");
    expect(command.stdout).toContain("MCP tool: records_query");

    expect((await flamingo(["records", "frobnicate"])).code).toBe(1);
  });

  it("requires a configured server URL instead of defaulting to localhost", async () => {
    const stderr: string[] = [];
    const code = await runCli(["org", "inspect"], {
      io: { stdout: () => {}, stderr: (m) => stderr.push(m), env: { FLAMINGO_CONFIG_DIR: configDir } },
    });

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("INVALID_QUERY: Missing server URL");
    expect(stderr.join("\n")).toContain("npx @semistrict/flamingo login --server");
  });

  it("asks to sign in when there is no credential", async () => {
    const stderr: string[] = [];
    const code = await runCli(["org", "inspect", "--server", "http://127.0.0.1:8787"], {
      io: { stdout: () => {}, stderr: (m) => stderr.push(m), env: { FLAMINGO_CONFIG_DIR: configDir } },
    });

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("UNAUTHENTICATED: Not signed in to http://127.0.0.1:8787/mcp.");
    expect(stderr.join("\n")).toContain("npx @semistrict/flamingo login --server http://127.0.0.1:8787");
  });

  it("explains a credential the server rejects", async () => {
    const stderr: string[] = [];
    const code = await runCli(["org", "inspect", "--server", "http://127.0.0.1:8787", "--token", "expired"], {
      io: { stdout: () => {}, stderr: (m) => stderr.push(m), env: { FLAMINGO_CONFIG_DIR: configDir } },
      transport: async () => {
        const [clientSide] = InMemoryTransport.createLinkedPair();
        clientSide.start = () => Promise.reject(new UnauthorizedError());
        return clientSide;
      },
    });

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("UNAUTHENTICATED: The server rejected this credential.");
    expect(stderr.join("\n")).toContain("npx @semistrict/flamingo login --server http://127.0.0.1:8787");
  });
});

describe("flamingo CLI: pages push", () => {
  it("upserts every file in atomic batches, stores binaries as assets, and prunes stale pages", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flamingo-pages-"));
    try {
      await writeFile(join(dir, "index.html"), "<h1>Home</h1>");
      await mkdir(join(dir, "assets"));
      await writeFile(join(dir, "assets", "logo.png"), new Uint8Array([137, 80, 78, 71]));
      await writeFile(join(dir, ".hidden"), "skip-me");

      const files = await collectSiteFiles(dir);
      expect(files.map((f) => [f.route, f.isText])).toEqual([
        ["/assets/logo.png", false],
        ["/index.html", true],
      ]);

      const indexId = await pageIdForRoute("/index.html");
      const logoId = await pageIdForRoute("/assets/logo.png");
      const mutations: BatchOperation[][] = [];
      const assetsUpload = vi.fn<FlamingoBackend["assetsUpload"]>(async () => ({
        assetId: "ast_1",
        status: "staged_verified",
        sizeBytes: 4,
        sha256: "x",
      }));
      const res = await flamingo(["pages", "push", dir, "--spa", "--prune", "--force", "--db", "db_1"], {
        recordsQuery: async () => ({
          ...emptyPage,
          records: [indexId, "pg_stale"].map((id) => ({
            id, path: `flamingo:pages/${id}`, collection: "flamingo:pages", version: 1,
            ownerId: null, sessionId: null, createdBy: null, updatedBy: null,
            createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
            data: { route: id === indexId ? "/index.html" : "/pg_stale" },
          })),
        }),
        assetsUpload,
        recordsMutate: async (_auth, { operations }) => {
          mutations.push(operations);
          return { results: [] };
        },
        orgOverview: async () => ({ orgId: "org_1" }) as Awaited<ReturnType<FlamingoBackend["orgOverview"]>>,
      });

      expect(res.stderr).toBe("");
      expect(JSON.parse(res.stdout)).toEqual({
        uploaded: 2,
        pruned: 1,
        routes: ["/assets/logo.png", "/index.html"],
        prunedRoutes: ["/pg_stale"],
        siteUrl: "http://127.0.0.1:8787/sites/org_1/db_1/",
        next: "Open http://127.0.0.1:8787/sites/org_1/db_1/ in a real signed-in browser, exercise the workflow, and check console/network for errors. Also run 'npx @semistrict/flamingo pages preview --route / --out preview.png' (and '--device mobile') for desktop/mobile visual checks.",
      });
      expect(assetsUpload).toHaveBeenCalledWith(expect.anything(), {
        databaseId: "db_1",
        filename: "assets/logo.png",
        mimeType: "image/png",
        contentBase64: Buffer.from([137, 80, 78, 71]).toString("base64"),
      });
      expect(mutations).toEqual([
        [
          {
            op: "create",
            collection: "flamingo:pages",
            id: logoId,
            data: {
              route: "/assets/logo.png",
              contentType: "image/png",
              cacheControl: "private, no-store",
              asset: { $asset: "ast_1" },
            },
          },
          {
            op: "update",
            path: `flamingo:pages/${indexId}`,
            data: {
              route: "/index.html",
              contentType: "text/html; charset=utf-8",
              cacheControl: "private, no-store",
              spaFallback: true,
              body: "<h1>Home</h1>",
              asset: { $unset: true },
            },
          },
          { op: "delete", path: "flamingo:pages/pg_stale" },
        ],
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("emits real-browser guidance on prune-only and --watch publishes, omits it on --dry-run and unchanged, and explains org resolution when siteUrl is unavailable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flamingo-pages-guidance-"));
    try {
      const html = "<h1>Live</h1>";
      await writeFile(join(dir, "index.html"), html);
      const indexId = await pageIdForRoute("/index.html");
      const matchingIndex = {
        id: indexId,
        data: {
          route: "/index.html",
          contentType: "text/html; charset=utf-8",
          cacheControl: "private, no-store",
          body: html,
        },
      } as unknown as QueryResponse["records"][number];
      const staleRecord = {
        id: "pg_old",
        data: { route: "/old.html", contentType: "text/html; charset=utf-8", body: "<p>Old</p>" },
      } as unknown as QueryResponse["records"][number];

      // 1. Prune-only push (0 uploaded, 1 pruned) -> emits next guidance with siteUrl
      const pruneOnly = await flamingo(
        ["pages", "push", dir, "--prune", "--db", "db_1", "--org", "org_1"],
        {
          recordsQuery: async () => ({ ...emptyPage, records: [matchingIndex, staleRecord] }),
          recordsMutate: async () => ({ results: [] }),
        },
        undefined,
        { isInteractive: true, confirm: async () => true },
      );
      expect(pruneOnly.code).toBe(0);
      const pruneOut = JSON.parse(pruneOnly.stdout) as { uploaded: number; pruned: number; siteUrl?: string; next?: string };
      expect(pruneOut.uploaded).toBe(0);
      expect(pruneOut.pruned).toBe(1);
      expect(pruneOut.siteUrl).toBe("http://127.0.0.1:8787/sites/org_1/db_1/");
      expect(pruneOut.next).toContain("http://127.0.0.1:8787/sites/org_1/db_1/");
      expect(pruneOut.next).toContain("real signed-in browser");
      expect(pruneOut.next).toContain("pages preview --route / --out preview.png");

      // 2. Unchanged / no-op push -> no `next`
      const unchanged = await flamingo(["pages", "push", dir, "--db", "db_1", "--org", "org_1"], {
        recordsQuery: async () => ({ ...emptyPage, records: [matchingIndex] }),
      });
      expect(unchanged.code).toBe(0);
      expect(JSON.parse(unchanged.stdout)).not.toHaveProperty("next");

      // 3. Dry-run push -> no `next`
      const dryRun = await flamingo(["pages", "push", dir, "--dry-run", "--db", "db_1", "--org", "org_1"], {
        recordsQuery: async () => emptyPage,
      });
      expect(dryRun.code).toBe(0);
      expect(JSON.parse(dryRun.stdout)).toMatchObject({ uploaded: 1, dryRun: true });
      expect(JSON.parse(dryRun.stdout)).not.toHaveProperty("next");

      // 4. --watch iteration -> uses the same formatter and emits `next` when publishing
      const ac = new AbortController();
      const watchRes = await flamingo(
        ["pages", "push", dir, "--watch", "--db", "db_1", "--org", "org_1"],
        {
          recordsQuery: async () => emptyPage,
          recordsMutate: async () => {
            queueMicrotask(() => ac.abort());
            return { results: [] };
          },
        },
        undefined,
        { signal: ac.signal },
      );
      expect(watchRes.code).toBe(0);
      const watchOut = JSON.parse(watchRes.stdout) as { uploaded: number; siteUrl?: string; next?: string };
      expect(watchOut.uploaded).toBe(1);
      expect(watchOut.siteUrl).toBe("http://127.0.0.1:8787/sites/org_1/db_1/");
      expect(watchOut.next).toContain("http://127.0.0.1:8787/sites/org_1/db_1/");
      expect(watchOut.next).toContain("real signed-in browser");

      // 5. Unavailable siteUrl (credential lacks org:read and no --org) -> no fabricated siteUrl, explains org resolution
      const noOrgScopes = ["data:read", "data:write", "assets:write"];
      const noUrl = await flamingo(
        ["pages", "push", dir, "--db", "db_1"],
        {
          recordsQuery: async () => emptyPage,
          recordsMutate: async () => ({ results: [] }),
        },
        noOrgScopes,
        { fetchCatalog: makeCommandCatalogFetch(noOrgScopes), env: { FLAMINGO_TOKEN: "tok_data" } },
      );
      expect(noUrl.code).toBe(0);
      const noUrlOut = JSON.parse(noUrl.stdout) as { uploaded: number; siteUrl?: string; next?: string };
      expect(noUrlOut.uploaded).toBe(1);
      expect(noUrlOut.siteUrl).toBeUndefined();
      expect(noUrlOut.next).toBeDefined();
      expect(noUrlOut.next).not.toContain("/sites/");
      expect(noUrlOut.next).toContain("--org");
      expect(noUrlOut.next).toContain("org:read");
      expect(noUrlOut.next).toContain("real signed-in browser");
      expect(noUrlOut.next).toContain("pages preview --route / --out preview.png");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("flamingo CLI: rules files", () => {
  it("converts rules between source text and JSON AST offline, and pushes either form", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flamingo-rules-"));
    try {
      const source = `// comments are preserved in the AST
match /tasks/{taskId} { allow read: if request.auth != null; }`;
      await writeFile(join(dir, "flamingo.rules"), source);

      const ast = await flamingo(["rules", "fmt", join(dir, "flamingo.rules"), "--ast"]);
      expect(ast.code).toBe(0);
      const parsed = JSON.parse(ast.stdout) as { matches: Array<{ allows: unknown[] }> };
      expect(parsed.matches[0]!.allows).toHaveLength(1);

      await writeFile(join(dir, "rules.json"), ast.stdout);
      const fmt = await flamingo(["rules", "fmt", join(dir, "rules.json")]);
      expect(fmt.stdout).toBe(`// comments are preserved in the AST
match /tasks/{taskId} {
  allow read: if request.auth != null;
}`);

      const current = {
        version: 3,
        rules: "",
        ast: { functions: [], matches: [] },
        indexes: [],
        indexedFields: [{ match: "tasks/{taskId}", fields: ["status"] }],
        fullTextFields: [],
        vectorFields: [],
      } as Awaited<ReturnType<FlamingoBackend["rulesGet"]>>;
      const applied: unknown[] = [];
      const backend: Partial<FlamingoBackend> = {
        rulesGet: async () => current,
        rulesPlan: async () => ({ valid: true, diagnostics: [], indexCount: 0, indexedFieldCount: 1 }),
        rulesApply: async (_auth, { bundle }) => {
          applied.push(bundle);
          return { version: 4 };
        },
      };

      const dryRun = await flamingo(["rules", "push", join(dir, "flamingo.rules"), "--dry-run", "--db", "db_1"], backend);
      expect(JSON.parse(dryRun.stdout)).toMatchObject({ applied: false, plan: { valid: true } });
      expect(applied).toEqual([]);

      for (const file of ["rules.json", "flamingo.rules"]) {
        const res = await flamingo(["rules", "push", join(dir, file), "--db", "db_1"], backend);
        expect(JSON.parse(res.stdout)).toMatchObject({ applied: true, version: 4 });
      }
      const indexes = { indexes: [], indexedFields: current.indexedFields, fullTextFields: [], vectorFields: [] };
      expect(applied).toEqual([
        { rules: parsed, ...indexes },
        { rules: source, ...indexes },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not auto-inject --db into browser navigate when given explicit /sites/ url, while preserving --db for --html draft previews", async () => {
    const seen: unknown[] = [];
    const backend: Partial<FlamingoBackend> = {
      browserNavigate: async (_auth, input) => {
        seen.push(input);
        return {
          sessionId: "ses_1",
          url: "https://flamingo.test/sites/org_1/db_other/",
          title: "Other",
          mode: "saved",
          role: { simulated: false, uid: "u1", displayName: null, principalType: "user", roles: [], isOwner: true },
          snapshot: "- document: (empty)",
          consoleSummary: { total: 0, errors: 0, warnings: 0 },
        };
      },
    };

    const resUrl = await flamingo(
      ["browser", "navigate", "--db", "db_default", "--url", "/sites/org_1/db_other/settings"],
      backend,
    );
    expect(resUrl.code).toBe(0);

    const resHtml = await flamingo(
      ["browser", "navigate", "--db", "db_default", "--html", "<h1>Draft</h1>"],
      backend,
    );
    expect(resHtml.code).toBe(0);

    expect(seen).toEqual([
      { url: "/sites/org_1/db_other/settings" },
      { databaseId: "db_default", html: "<h1>Draft</h1>" },
    ]);
  });

  it("supports FLAMINGO_JSON_ERRORS=1 for canonical JSON stderr envelopes and allows --no-json-errors override", async () => {
    const failingBackend: Partial<FlamingoBackend> = {
      recordsGet: async () => {
        throw new FlamingoError("RULE_DENIED", "Security Rules denied get on 'tasks/t_1'.", {
          details: { path: "tasks/t_1", method: "get" },
          hint: "Grant allow get on /tasks/{taskId}.",
        });
      },
    };

    const envJson = await flamingo(["records", "get", "tasks/t_1", "--db", "db_1"], failingBackend, undefined, {
      env: { FLAMINGO_JSON_ERRORS: "1" },
    });
    expect(envJson.code).toBe(1);
    expect(envJson.stdout).toBe("");
    expect(JSON.parse(envJson.stderr)).toEqual({
      error: {
        code: "RULE_DENIED",
        message: "Security Rules denied get on 'tasks/t_1'.",
        retryable: false,
        details: { path: "tasks/t_1", method: "get" },
        hint: "Grant allow get on /tasks/{taskId}.",
      },
    });

    // Also applies to unknown commands before full option parsing
    const unknownEnvJson = await flamingo(["not-a-real-cmd"], {}, undefined, {
      env: { FLAMINGO_JSON_ERRORS: "1" },
    });
    expect(unknownEnvJson.code).toBe(1);
    expect(JSON.parse(unknownEnvJson.stderr)).toMatchObject({
      error: { code: "NOT_FOUND", retryable: false },
    });

    // Explicit --no-json-errors overrides FLAMINGO_JSON_ERRORS=1 back to human-friendly output
    const overridden = await flamingo(
      ["records", "get", "tasks/t_1", "--db", "db_1", "--no-json-errors"],
      failingBackend,
      undefined,
      { env: { FLAMINGO_JSON_ERRORS: "1" } },
    );
    expect(overridden.code).toBe(1);
    expect(overridden.stderr).toContain("RULE_DENIED: Security Rules denied get on 'tasks/t_1'.");
    expect(() => JSON.parse(overridden.stderr)).toThrow();
  });

  it("routes `records get` through genuine `records_get`, propagates rule/not-found errors, and falls back only on older servers missing the tool", async () => {
    const rec: RecordEnvelope = {
      id: "t_1",
      collection: "tasks",
      path: "tasks/t_1",
      version: 5,
      ownerId: null,
      sessionId: null,
      createdBy: null,
      updatedBy: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      data: { title: "Allow get only" },
    };
    const recordsGet = vi.fn<FlamingoBackend["recordsGet"]>(async () => rec);
    const recordsQuery = vi.fn<FlamingoBackend["recordsQuery"]>(async () => emptyPage);

    const res = await flamingo(["records", "get", "tasks/t_1", "--db", "db_1"], { recordsGet, recordsQuery });
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(rec);
    expect(recordsGet).toHaveBeenCalledWith(expect.anything(), { databaseId: "db_1", path: "tasks/t_1" });
    expect(recordsQuery).not.toHaveBeenCalled();

    // Document NOT_FOUND and RULE_DENIED from records_get must NOT fall back to records_query
    for (const err of [
      new FlamingoError("NOT_FOUND", "Record 'tasks/missing' not found."),
      new FlamingoError("RULE_DENIED", "Denied get."),
    ]) {
      const qSpy = vi.fn<FlamingoBackend["recordsQuery"]>(async () => ({ ...emptyPage, records: [rec] }));
      const failRes = await flamingo(["records", "get", "tasks/missing", "--db", "db_1", "--json-errors"], {
        recordsGet: async () => {
          throw err;
        },
        recordsQuery: qSpy,
      });
      expect(failRes.code).toBe(1);
      expect(JSON.parse(failRes.stderr)).toMatchObject({ error: { code: err.code } });
      expect(qSpy).not.toHaveBeenCalled();
    }

    // Older server returning UNKNOWN_TOOL, METHOD_NOT_FOUND, or unavailable command error falls back to records_query
    for (const missingErr of [
      Object.assign(new Error("Unknown tool"), { code: "UNKNOWN_TOOL" }),
      Object.assign(new Error("Method not found"), { code: "METHOD_NOT_FOUND" }),
      new FlamingoError("NOT_FOUND", "Command 'records_get' is not available.", {
        details: { command: "records_get", reason: "not_found" },
      }),
    ]) {
      const call = vi.fn(async (name: string) => {
        if (name === "records_get") throw missingErr;
        if (name === "records_query") return { ...emptyPage, records: [rec] };
        throw new Error(`unexpected ${name}`);
      });
      const fakeConn = { call, callDiscovered: vi.fn(), close: vi.fn() } as unknown as FlamingoConnection;
      const got = await fetchSingleRecord(fakeConn, "db_1", "tasks/t_1");
      expect(got).toEqual(rec);
      expect(call).toHaveBeenCalledWith("records_get", { databaseId: "db_1", path: "tasks/t_1" });
      expect(call).toHaveBeenCalledWith("records_query", {
        databaseId: "db_1",
        collection: "tasks",
        where: { id: { $eq: "t_1" } },
        limit: 1,
      });
    }
  });

  it("exits cleanly without uncaught EPIPE when piped to a consumer that closes stdout early", async () => {
    const binPath = join(dirname(fileURLToPath(import.meta.url)), "bin.ts");
    const child = spawn(process.execPath, ["--experimental-strip-types", binPath, "schema", "--list"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, FLAMINGO_DISCOVERY: "0", FLAMINGO_CONFIG_DIR: configDir },
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    // Close the read end immediately so the child's stdout write hits a real EPIPE.
    child.stdout.destroy();
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    expect(exitCode).toBe(0);
    expect(stderr).not.toContain("EPIPE");
  });
});
