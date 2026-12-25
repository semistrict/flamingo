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
import { CLI_COMMANDS, GLOBAL_OPTIONS, collectSiteFiles, runCli } from "./index.ts";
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

  it("surfaces theme guidance before authoring pages through CLI workflows", async () => {
    for (const path of [[], ["init"], ["deploy"]]) {
      const help = await flamingo([...path, "--help"]);
      expect(help.stdout).toContain("org inspect theme");
      expect(help.stdout).toContain("var(--card)");
    }
  });

  it("runs a tool with options coerced from its input schema and --site as the default database", async () => {
    const recordsQuery = vi.fn<FlamingoBackend["recordsQuery"]>(async () => emptyPage);
    const res = await flamingo(
      ["records", "query", "--collection", "tasks", "--limit", "5", "--explain", "--select", '["title"]', "--site", "site_1"],
      { recordsQuery },
    );

    expect(res).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(res.stdout)).toEqual(emptyPage);
    expect(recordsQuery).toHaveBeenCalledWith(expect.anything(), {
      siteId: "site_1",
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
    const res = await flamingo(["logs", "-f", "--site", "site_1", "-n", "2", "--level", "warn", "--timeout", "1s"], {
      logsQuery,
      logsWatch,
    });

    expect(res.code).toBe(0);
    expect(res.stdout.split("\n")).toEqual([
      "2026-12-06T00:00:01.000Z WARN  request first [RULE_DENIED] (Alice)",
      "2026-12-06T00:00:02.000Z WARN  request second [RULE_DENIED] (Alice)",
      "2026-12-06T00:00:03.000Z WARN  request third [RULE_DENIED] (Alice)",
    ]);
    expect(logsQuery).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ siteId: "site_1", minLevel: "warn", limit: 2 }));
    expect(logsWatch.mock.calls[0]![1]).toMatchObject({ siteId: "site_1", minLevel: "warn", afterSeq: 2 });
    expect(logsWatch.mock.calls[1]![1]).toMatchObject({ afterSeq: 3 });

    // One-shot query mode without --follow
    const oneShot = await flamingo(["logs", "--site", "site_1", "--json"], { logsQuery });
    expect(oneShot.code).toBe(0);
    expect(JSON.parse(oneShot.stdout)).toMatchObject({ lastSeq: 2 });
  });

  it("takes the whole input as --input JSON, with bound action and options overriding its fields", async () => {
    const folderCreate = vi.fn<FlamingoBackend["folderCreate"]>(async (_auth, input) => ({
      id: "fld_9",
      orgId: "org_1",
      name: input.name,
      createdAt: "2026-12-05T00:00:00.000Z",
    }));
    const res = await flamingo(
      ["site", "folder-create", "--input", '{"name":"From JSON"}', "--name", "Board"],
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

    const res1 = await runWithAgent(["records", "query", "--collection", "tasks", "--site", "site_1", "--agent", "Codex"]);
    expect(res1.code).toBe(0);
    const res2 = await runWithAgent(["records", "query", "--collection", "tasks", "--site", "site_1"], {
      FLAMINGO_AGENT_NAME: "Claude Code",
    });
    expect(res2.code).toBe(0);
    expect(seenAgentNames).toEqual(["Codex", "Claude Code"]);
  });

  it("manages connections through MCP and scopes only database actions to --site", async () => {
    const calls: unknown[] = [];
    const backend: Partial<FlamingoBackend> = {
      connectionsManage: async (_, input) => { calls.push(input); return { status: "applied" }; },
      connectionsInspect: async (_, section) => ({ section }),
      connectionsConnect: async (_, input) => ({ url: "https://example.test/v1/orgs/org/connections?connect=" + input.api }),
    };
    const scopes = ["connections:manage", "data:write"];
    const run = (...args: string[]) => flamingo(["connections", ...args, "--site", "site_1"], backend, scopes);
    expect((await run("inspect", "members")).stdout).toContain("members");
    const registration = { kind: "oauth2", preset: "google", clientId: "client", host: "calendarmcp.googleapis.com" };
    expect((await run("create", "--name", "calendar", "--registration", JSON.stringify(registration))).code).toBe(0);
    expect((await run("grant", "--name", "calendar", "--api", "agenda", "--revision", "r", "--generation", "g")).code).toBe(0);
    expect(calls).toEqual([
      { action: "create", name: "calendar", registration },
      { action: "grant", name: "calendar", siteId: "site_1", api: "agenda", revision: "r", generation: "g" },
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
          env: { FLAMINGO_CONFIG_DIR: configDir, FLAMINGO_SITE_ID: "site_1", FLAMINGO_URL: "https://example.test" },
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
            FLAMINGO_SITE_ID: "site_1",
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
      ...info, siteAuthoring: {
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
    const res = await flamingo(["records", "query", "--site", "site_1", "--limit", "500"], { recordsQuery });

    expect(res.code).toBe(1);
    expect(res.stderr).toContain("INVALID_QUERY: Invalid input for records_query");
    expect(res.stderr).toContain("collection");
    expect(recordsQuery).not.toHaveBeenCalled();
  });

  it("reports server errors with their hint", async () => {
    const res = await flamingo(["rules", "status", "--site", "site_x"], {
      rulesGet: async () => {
        throw new FlamingoError("NOT_FOUND", "No database 'site_x'.", { hint: "List databases with npx @semistrict/flamingo org inspect." });
      },
    });

    expect(res.code).toBe(1);
    expect(res.stderr).toBe("NOT_FOUND: No database 'site_x'.\nHint: List databases with npx @semistrict/flamingo org inspect.");
  });

  it("explains which scopes a command the credential cannot see needs when the server confirms permitted=false", async () => {
    const operations: BatchOperation[] = [{ op: "delete", path: "tasks/t1" }];
    const res = await flamingo(
      ["records", "mutate", "--site", "site_1", "--force", "--operations", JSON.stringify(operations)],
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
    const res = await flamingo(["records", "mutate", "--site", "site_1", "--force", "--operations", JSON.stringify(operations)], {}, [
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
    const code = await runCli(["records", "query", "--collection", "tasks", "--site", "site_1"], {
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
    const code = await runCli(["records", "query", "--collection", "tasks", "--site", "site_1"], {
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
    const res = await flamingo(["rules", "audit", "--site", "site_1"], {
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
    const sitePreview = vi.fn<FlamingoBackend["sitePreview"]>(async () => ({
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
    const res = await flamingo(["site", "preview", "--html", "<h1>Hi</h1>", "--device", "mobile", "--out", outFile], {
      sitePreview,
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

describe("flamingo CLI: screenshots of steps", () => {
  it("writes each step's screenshot next to the final one", async () => {
    const png = (name: string) => Buffer.from(name).toString("base64");
    const outFile = join(configDir, "page.png");
    const res = await flamingo(
      ["site", "preview", "--html", "<h1>Hi</h1>", "--actions", '[{"op":"screenshot"},{"op":"wait"},{"op":"screenshot"}]', "--out", outFile],
      {
        sitePreview: async () => ({
          screenshotBase64: png("final"),
          steps: [
            { action: 1, height: 800, screenshotBase64: png("first") },
            { action: 3, height: 900, screenshotBase64: png("second") },
          ],
          mimeType: "image/png",
          device: "desktop",
          width: 1280,
          height: 900,
          contentHeight: 900,
          deviceScaleFactor: 1,
          isMobile: false,
          hasTouch: false,
          title: "Steps",
          colorScheme: "dark",
          console: [],
          pageErrors: [],
          failedRequests: [],
        }),
      },
    );
    expect(res.stderr).toBe("");
    const step = (n: number) => join(configDir, `page-${n}.png`);
    expect(JSON.parse(res.stdout)).toMatchObject({
      savedTo: outFile,
      steps: [
        { action: 1, height: 800, savedTo: step(1), screenshotBytes: 5 },
        { action: 3, height: 900, savedTo: step(2), screenshotBytes: 6 },
      ],
    });
    expect(res.stdout).not.toContain("screenshotBase64");
    const files = await Promise.all([outFile, step(1), step(2)].map((path) => readFile(path, "utf8")));
    expect(files).toEqual(["final", "first", "second"]);
  });
});

describe("flamingo CLI: help and sign-in", () => {
  it("lists every command, a group's commands, and a command's options", async () => {
    const overview = await flamingo(["--help"]);
    expect(overview.code).toBe(0);
    expect(overview.stdout).toContain("Usage: npx @semistrict/flamingo <command>");
    expect(overview.stdout).toContain("deploy [dir]");
    expect(overview.stdout).toContain("records query");
    expect(overview.stdout).toContain("site folder-create");
    expect(overview.stdout).not.toContain("site manage");

    const group = await flamingo(["rules"]);
    expect(group.stdout).toContain("rules status");
    expect(group.stdout).toContain("rules test");
    expect(group.stdout).toContain("rules audit");
    expect(group.stdout).toContain("rules fmt <rules>");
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

describe("flamingo CLI: rules files", () => {
  it("parses rules source offline via `rules fmt` and `--ast`", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flamingo-rules-"));
    try {
      const source = `// comments are preserved in the AST
match /tasks/{taskId} { allow read: if request.auth != null; }`;
      await writeFile(join(dir, "flamingo.rules"), source);

      const ast = await flamingo(["rules", "fmt", join(dir, "flamingo.rules"), "--ast"]);
      expect(ast.code).toBe(0);
      const parsed = JSON.parse(ast.stdout) as { matches: Array<{ allows: unknown[] }> };
      expect(parsed.matches[0]!.allows).toHaveLength(1);

      const fmt = await flamingo(["rules", "fmt", join(dir, "flamingo.rules")]);
      expect(fmt.code).toBe(0);
      expect(fmt.stdout).toBe(source);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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

    const envJson = await flamingo(["records", "get", "tasks/t_1", "--site", "site_1"], failingBackend, undefined, {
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
      ["records", "get", "tasks/t_1", "--site", "site_1", "--no-json-errors"],
      failingBackend,
      undefined,
      { env: { FLAMINGO_JSON_ERRORS: "1" } },
    );
    expect(overridden.code).toBe(1);
    expect(overridden.stderr).toContain("RULE_DENIED: Security Rules denied get on 'tasks/t_1'.");
    expect(() => JSON.parse(overridden.stderr)).toThrow();
  });

  it("routes `records get` through genuine `records_get` and propagates rule/not-found errors", async () => {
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

    const res = await flamingo(["records", "get", "tasks/t_1", "--site", "site_1"], { recordsGet, recordsQuery });
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(rec);
    expect(recordsGet).toHaveBeenCalledWith(expect.anything(), { siteId: "site_1", path: "tasks/t_1" });
    expect(recordsQuery).not.toHaveBeenCalled();

    // Document NOT_FOUND and RULE_DENIED from records_get propagate directly without querying
    for (const err of [
      new FlamingoError("NOT_FOUND", "Record 'tasks/missing' not found."),
      new FlamingoError("RULE_DENIED", "Denied get."),
    ]) {
      const qSpy = vi.fn<FlamingoBackend["recordsQuery"]>(async () => ({ ...emptyPage, records: [rec] }));
      const failRes = await flamingo(["records", "get", "tasks/missing", "--site", "site_1", "--json-errors"], {
        recordsGet: async () => {
          throw err;
        },
        recordsQuery: qSpy,
      });
      expect(failRes.code).toBe(1);
      expect(JSON.parse(failRes.stderr)).toMatchObject({ error: { code: err.code } });
      expect(qSpy).not.toHaveBeenCalled();
    }

    const call = vi.fn(async (name: string) => {
      if (name === "records_get") return rec;
      throw new Error(`unexpected ${name}`);
    });
    const fakeConn = { call, callDiscovered: vi.fn(), close: vi.fn() } as unknown as FlamingoConnection;
    expect(await fetchSingleRecord(fakeConn, "site_1", "tasks/t_1")).toEqual(rec);
    expect(call).toHaveBeenCalledWith("records_get", { siteId: "site_1", path: "tasks/t_1" });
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
