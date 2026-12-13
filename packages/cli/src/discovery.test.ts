import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { FLAMINGO_COMMANDS } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { runCli } from "./cli.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "flamingo-discovery-"));
  await writeFile(join(dir, ".flamingo.json"), JSON.stringify({ server: "https://project.test", db: "db_test" }));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function tool(name: string, properties: Record<string, unknown> = {}) {
  return {
    name,
    title: "Run report",
    description: "A new command",
    requiredScopes: [["reports:read", "reports:manage"]],
    inputSchema: { type: "object", properties },
  };
}

const report = tool("reports_run_daily", {
  databaseId: { type: "string" },
  action: { enum: ["all_rows", "summary"] },
  maxRows: { type: "integer" },
  verbose: { type: "boolean" },
  filters: { type: "object" },
});

async function run(argv: string[], fetchCatalog: typeof fetch, name?: string, env = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const invoke = vi.fn();
  const transport = vi.fn(async () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    const mcp = createFlamingoMcpServer({ backend: stubBackend({}), auth: testAuth([]) });
    if (name) {
      mcp.registerTool(name, { inputSchema: z.looseObject({}) }, async (input: unknown) => {
        invoke(input);
        return { content: [{ type: "text", text: JSON.stringify(input) }] };
      });
    }
    await mcp.connect(server);
    return client;
  });
  const code = await runCli(argv, {
    io: {
      stdout: (m) => stdout.push(m), stderr: (m) => stderr.push(m), cwd: dir,
      env: { FLAMINGO_CONFIG_DIR: dir, FLAMINGO_TOKEN: "test", ...env },
    },
    transport, fetchCatalog,
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n"), invoke, transport };
}

it("matches the bundled command list when the server runs the same catalog", async () => {
  const commands = FLAMINGO_COMMANDS.map(({ name, title, description, requiredScopes, input }) => ({
    name, title, description, requiredScopes,
    inputSchema: input["~standard"].jsonSchema.input({ target: "draft-2020-12" }),
  }));
  const fetchCatalog = async () => Response.json({ commands });
  const bundled = await run(["--help"], fetchCatalog, undefined, { FLAMINGO_DISCOVERY: "0" });
  const live = await run(["--help"], fetchCatalog);
  expect(live.stdout).toEqual(bundled.stdout);
});

it("discovers a new command, renders its help before login and calls it once over MCP", async () => {
  const fetchCatalog = vi.fn<typeof fetch>(async () => Response.json({ commands: [report] }));
  for (const args of [[], ["reports"], ["reports", "run-daily"]]) {
    const help = await run([...args, "--help"], fetchCatalog);
    expect(help.stdout).toContain("reports run-daily [action]");
    if (args.length === 2) expect(help.stdout).toContain("--max-rows");
    expect(help.transport).not.toHaveBeenCalled();
  }
  const result = await run([
    "reports", "run-daily", "all-rows", "--max-rows", "4", "--verbose", "--filters", '{"open":true}',
  ], fetchCatalog, report.name);
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(result.invoke).toHaveBeenCalledExactlyOnceWith({
    action: "all_rows", databaseId: "db_test", maxRows: 4, verbose: true, filters: { open: true },
  });
  const [url, init] = fetchCatalog.mock.calls.at(-1)!;
  expect(String(url)).toBe("https://project.test/v1/commands?schemas=1");
  expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
  expect(init?.headers).toBeUndefined();
});

it("accepts a new section of a bundled tool from the selected server without stale local validation", async () => {
  const fetchCatalog = vi.fn<typeof fetch>(async () => Response.json(tool("org_inspect", {
    section: { enum: ["future_section"] }, includeDrafts: { type: "boolean" },
  })));
  const result = await run(["org", "inspect", "future-section", "--include-drafts", "--server", "https://other.test"], fetchCatalog, "org_inspect");
  expect(String(fetchCatalog.mock.calls[0]![0])).toBe("https://other.test/v1/commands/org_inspect");
  expect(result.invoke).toHaveBeenCalledExactlyOnceWith({ section: "future_section", includeDrafts: true });
  expect(result.code).toBe(0);
});

it("explains missing permissions for new tools without granting access", async () => {
  const result = await run(["reports", "run-daily"], async () => Response.json({ commands: [report] }));
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("reports:read or reports:manage");
});

it("keeps native workflows offline and uses bundled schemas on failure or explicit opt-out", async () => {
  const offline = vi.fn(async () => { throw new Error("offline"); });
  for (const args of [["docs", "cli"], ["--version"], ["pages", "push", "--help"]]) {
    expect((await run(args, offline)).code).toBe(0);
  }
  const args = ["records", "query", "--help"];
  expect((await run(args, offline, undefined, { FLAMINGO_DISCOVERY: "0" })).stdout).toContain("--collection");
  expect(offline).not.toHaveBeenCalled();
  for (const fetchCatalog of [offline, async () => Response.json(report), async () => new Response("unavailable")]) {
    expect((await run(args, fetchCatalog)).stdout).toContain("--collection");
  }
});

it("reserves local paths, global options and local file reads", async () => {
  const fetchCatalog = async () => Response.json({ commands: [
    { ...report, title: "report\u001b[0m" }, tool("pages_push"), tool("login_start"),
    tool("reports_unsafe", { token: { type: "string" } }), tool("reports_bad", { constructor: {} }),
  ] });
  const help = await run(["--help"], fetchCatalog);
  expect(help.stdout.match(/^  pages push /gm)).toHaveLength(1);
  expect(help.stdout).not.toMatch(/login start|reports unsafe|reports bad|\u001b/);
  const result = await run(["reports", "run-daily", "--filters", "@" + join(dir, ".flamingo.json")], fetchCatalog);
  expect(result.stderr).toContain("--input @file");
  expect(result.transport).not.toHaveBeenCalled();
});

it("preserves local connection secret handling with a live schema", async () => {
  const result = await run(["connections", "manage", "create", "--secret", "value"], async () =>
    Response.json(tool("connections_manage", { action: { enum: ["create"] }, secret: { type: "string" } })));
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("--secret-stdin");
  expect(result.transport).not.toHaveBeenCalled();
});
