import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { FLAMINGO_COMMANDS, missingFeatureError } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { runCli } from "./cli.ts";
import { inspectCommandDescriptor } from "./commands/discovery.ts";
import pkg from "../package.json" with { type: "json" };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "flamingo-discovery-"));
  await writeFile(join(dir, ".flamingo.json"), JSON.stringify({ server: "https://project.test", site: "site_test" }));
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
  siteId: { type: "string" },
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

it("discovers a new action-dispatched command, expands its actions, renders help before login and calls it once over MCP", async () => {
  const fetchCatalog = vi.fn<typeof fetch>(async () => Response.json({ commands: [report] }));
  for (const args of [[], ["reports"], ["reports", "run-daily"], ["reports", "run-daily", "all-rows"]]) {
    const help = await run([...args, "--help"], fetchCatalog);
    expect(help.stdout).toContain("reports run-daily all-rows");
    expect(help.stdout).not.toContain("--action");
    if (args.length === 3) expect(help.stdout).toContain("--max-rows");
    expect(help.transport).not.toHaveBeenCalled();
  }
  const result = await run([
    "reports", "run-daily", "all-rows", "--max-rows", "4", "--verbose", "--filters", '{"open":true}',
  ], fetchCatalog, report.name);
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(result.invoke).toHaveBeenCalledExactlyOnceWith({
    action: "all_rows", siteId: "site_test", maxRows: 4, verbose: true, filters: { open: true },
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

it("explains missing permissions for new tools when the server confirms permitted=false", async () => {
  const seenHeaders: Array<{ url: string; auth: string | null }> = [];
  const fetchCatalog = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seenHeaders.push({ url, auth: headers.get("authorization") });
    if (url.endsWith("/v1/commands/reports_run_daily")) {
      return Response.json({ ...report, permitted: false });
    }
    return Response.json({ commands: [report] });
  });
  const result = await run(["reports", "run-daily", "all-rows"], fetchCatalog);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("FORBIDDEN_SCOPE: This credential cannot run 'reports_run_daily'.");
  expect(result.stderr).toContain("reports:read or reports:manage");
  // Public discovery stays credential-free; authenticated descriptor check sends Bearer token to same origin.
  expect(seenHeaders[0]).toEqual({ url: "https://project.test/v1/commands?schemas=1", auth: null });
  expect(seenHeaders[1]).toEqual({ url: "https://project.test/v1/commands/reports_run_daily", auth: "Bearer test" });
});

it("reports CLI/server mismatch instead of FORBIDDEN_SCOPE when the server returns NOT_FOUND for a command", async () => {
  const fetchCatalog = vi.fn<typeof fetch>(async () =>
    Response.json(
      { error: { code: "NOT_FOUND", message: "Unknown Flamingo command 'records_mutate'.", details: {}, hint: "" } },
      { status: 404 },
    ),
  );
  const result = await run(
    ["records", "mutate", "--site", "site_test", "--force", "--operations", JSON.stringify([{ op: "delete", path: "tasks/t1" }])],
    fetchCatalog,
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("NOT_FOUND:");
  expect(result.stderr).toContain("records_mutate");
  expect(result.stderr).toContain(`Flamingo CLI ${pkg.version}`);
  expect(result.stderr).toContain("https://project.test");
  expect(result.stderr).toContain("npx @semistrict/flamingo@latest");
  expect(result.stderr).not.toContain("FORBIDDEN_SCOPE");
  expect(result.stderr).not.toContain("Sign in");
});

it("passes on why the server cannot run a command instead of blaming the CLI's version", async () => {
  const error = missingFeatureError("browser", "site_preview").toEnvelope();
  const result = await run(["site", "preview", "--site", "site_test"], async () => Response.json(error, { status: 404 }));
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("cannot render pages, so it has no site_preview");
  expect(result.stderr).toContain("npx @semistrict/flamingo dev preview");
  expect(result.stderr).not.toContain("npx @semistrict/flamingo@latest");
});

it("prints only the configured origin when a command is missing", async () => {
  const result = await run(
    ["records", "mutate", "--site", "site_test", "--force", "--operations", JSON.stringify([{ op: "delete", path: "tasks/t1" }])],
    async () => new Response(null, { status: 404 }),
    undefined,
    { FLAMINGO_URL: "https://user:secret@custom.test:8443/private?key=sensitive#fragment" },
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("https://custom.test:8443");
  expect(result.stderr).not.toMatch(/user:|secret|private|sensitive|fragment/);
});

it("reports CLI/server mismatch instead of FORBIDDEN_SCOPE on contradictory permitted=true descriptor", async () => {
  const fetchCatalog = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url.endsWith("/v1/commands/reports_run_daily")) {
      return Response.json({ ...report, permitted: true });
    }
    return Response.json({ commands: [report] });
  });
  const result = await run(["reports", "run-daily", "all-rows"], fetchCatalog);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("NOT_FOUND:");
  expect(result.stderr).toContain("reports_run_daily");
  expect(result.stderr).toContain(`Flamingo CLI ${pkg.version}`);
  expect(result.stderr).toContain("https://project.test");
  expect(result.stderr).toContain("npx @semistrict/flamingo@latest");
  expect(result.stderr).not.toContain("FORBIDDEN_SCOPE");
  expect(result.stderr).not.toContain("Sign in");
});

it("surfaces UNAUTHENTICATED when descriptor inspection returns HTTP 401", async () => {
  const fetchCatalog = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url.endsWith("/v1/commands/reports_run_daily")) {
      return Response.json({ error: { code: "UNAUTHENTICATED", message: "Invalid token" } }, { status: 401 });
    }
    return Response.json({ commands: [report] });
  });
  const result = await run(["reports", "run-daily", "all-rows"], fetchCatalog);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("UNAUTHENTICATED: The server rejected this credential.");
});

it("enforces same-origin safeguards before sending bearer credentials during descriptor inspection", async () => {
  const fetchCatalog = vi.fn<typeof fetch>(async (_input, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
    return Response.json(report);
  });
  const res = await inspectCommandDescriptor({
    server: "https://project.test",
    mcpUrl: "https://different-origin.test/mcp",
    toolName: "reports_run_daily",
    fetchCatalog,
    resolveToken: async () => "secret-token",
  });
  expect(res).toEqual({ status: "unavailable" });
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
});

it("keeps native workflows offline and uses bundled schemas on failure or explicit opt-out", async () => {
  const offline = vi.fn(async () => { throw new Error("offline"); });
  for (const args of [["docs", "cli"], ["--version"], ["rules", "status", "--help"]]) {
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
  const result = await run(["reports", "run-daily", "all-rows", "--filters", "@" + join(dir, ".flamingo.json")], fetchCatalog);
  expect(result.stderr).toContain("--input @file");
  expect(result.transport).not.toHaveBeenCalled();
});

it("preserves local connection secret handling with a live schema", async () => {
  const result = await run(["connections", "create", "--secret", "value"], async () =>
    Response.json(tool("connections_manage", { action: { enum: ["create"] }, secret: { type: "string" } })));
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("--secret-stdin");
  expect(result.transport).not.toHaveBeenCalled();
});
