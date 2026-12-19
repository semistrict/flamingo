import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { findCommand, type FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { FLAMINGO_MCP_SCOPES, type OrgOverview, type QueryResponse } from "@flamingo/protocol";
import { AGENT_ENV_VARS, detectAgentEnvironment, resolveAgentName } from "./agent-context.ts";
import { CredentialStore } from "./auth/credential-store.ts";
import { highlightJson, printJson, type CliIo } from "./cli-command.ts";
import { runCli } from "./cli.ts";
import { isDestructiveInvocation, redactSensitiveFields } from "./commands/server-commands.ts";
import { WORKFLOW_COMMANDS } from "./commands/workflows.ts";

let configDir: string;
let workDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-magic-cfg-"));
  workDir = await mkdtemp(join(tmpdir(), "flamingo-magic-work-"));
});

afterEach(async () => {
  await rm(configDir, { recursive: true, force: true });
  await rm(workDir, { recursive: true, force: true });
});

const emptyPage: QueryResponse = {
  records: [],
  nextCursor: null,
  ops: { read: 0, write: 0, delete: 0, quotaRemaining: 10 },
};

async function runTestCli(
  argv: string[],
  opts: {
    backend?: Partial<FlamingoBackend>;
    scopes?: string[];
    env?: Record<string, string | undefined>;
    cwd?: string;
    isTTY?: boolean;
    isInteractive?: boolean;
    confirm?: (prompt: string) => Promise<boolean>;
    openUrl?: (url: string) => void;
    fetchCatalog?: typeof globalThis.fetch;
    failOnConnect?: boolean;
    onTransport?: (target: { agentName?: string; mcpUrl: string; profile: string }) => void;
  } = {},
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const transport = vi.fn(async (target: { mcpUrl: string; store: CredentialStore; agentName?: string }) => {
    if (opts.failOnConnect) {
      throw new Error("Transport should not have been called for offline command");
    }
    opts.onTransport?.({ agentName: target.agentName, mcpUrl: target.mcpUrl, profile: target.store.profile });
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
      isTTY: opts.isTTY,
      isInteractive: opts.isInteractive,
      confirm: opts.confirm,
      openUrl: opts.openUrl,
    },
    transport,
    fetchCatalog: opts.fetchCatalog,
  });

  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n"), transport };
}

/* ------------------------------------------------------------------ */
/* 1. Offline Intent Command Search & Machine-Readable Schema          */
/* ------------------------------------------------------------------ */

describe("flamingo search & schema (offline)", () => {
  it("ranks commands offline with zero network/credentials using BM25, prefix, typo tolerance, and intent synonyms", async () => {
    const fetchCatalog = vi.fn(async () => {
      throw new Error("should never fetch catalog");
    });

    const synonymCases: Array<[string, string[]]> = [
      ["logs", ["logs"]],
      ["tables", ["records query", "records mutate", "records get"]],
      ["deploy", ["pages push", "sync"]],
      ["theme", ["org theme push", "org theme pull", "org inspect", "org set-theme"]],
      ["team", ["teams list", "teams create", "teams update", "teams delete"]],
      ["oauth", ["login", "auth scopes", "connections connect"]],
      ["secret", ["apis request-secret", "connections create", "connections rotate"]],
      ["backup", ["database checkpoint", "database rollback", "records export"]],
    ];

    for (const [query, expectedAny] of synonymCases) {
      const res = await runTestCli(["search", query], { failOnConnect: true, fetchCatalog });
      expect(res.code, `query=${query} stderr=${res.stderr}`).toBe(0);
      expect(res.transport).not.toHaveBeenCalled();
      expect(fetchCatalog).not.toHaveBeenCalled();
      const items = JSON.parse(res.stdout) as Array<{
        command: string;
        summary: string;
        category: string;
        mcpTool?: string;
        requiredScopes?: unknown[];
      }>;
      expect(items.length).toBeGreaterThan(0);
      expect(items.length).toBeLessThanOrEqual(5);
      const names = items.map((i) => i.command);
      expect(
        expectedAny.some((exp) => names.includes(exp)),
        `Expected query '${query}' to include one of ${expectedAny.join(", ")}, got: ${names.join(", ")}`,
      ).toBe(true);
    }

    // Typo tolerance & multi-word unquoted query & --limit
    const typo = await runTestCli(["search", "recrods", "qurey", "--limit", "3"], { failOnConnect: true });
    expect(typo.code).toBe(0);
    const typoResults = JSON.parse(typo.stdout) as Array<{
      command: string;
      mcpTool?: string;
      requiredScopes?: unknown[];
    }>;
    expect(typoResults).toHaveLength(3);
    expect(typoResults[0]).toMatchObject({
      command: "records query",
      mcpTool: "records_query",
      requiredScopes: ["data:read"],
    });

    // Prefix matching
    const prefix = await runTestCli(["search", "sch"], { failOnConnect: true });
    expect(prefix.code).toBe(0);
    expect((JSON.parse(prefix.stdout) as Array<{ command: string }>).map((r) => r.command)).toContain("schema");
  });

  it("emits exact offline JSON Schema for server commands, workflow metadata, --list, and help pointer", async () => {
    const serverSchema = await runTestCli(["schema", "records", "query"], { failOnConnect: true });
    expect(serverSchema.code).toBe(0);
    const parsed = JSON.parse(serverSchema.stdout) as {
      command: string;
      kind: string;
      mcpTool: string;
      requiredScopes: unknown[];
      annotations: { readOnlyHint: boolean };
      inputSchema: { type: string; properties: Record<string, unknown> };
    };
    expect(parsed.command).toBe("records query");
    expect(parsed.kind).toBe("server");
    expect(parsed.mcpTool).toBe("records_query");
    expect(parsed.requiredScopes).toEqual(["data:read"]);
    expect(parsed.annotations.readOnlyHint).toBe(true);
    expect(parsed.inputSchema.type).toBe("object");
    expect(parsed.inputSchema.properties).toHaveProperty("databaseId");
    expect(parsed.inputSchema.properties).toHaveProperty("collection");

    // Accepts MCP tool name directly too (returns full MCP schema)
    const byTool = await runTestCli(["schema", "database_manage"], { failOnConnect: true });
    expect(byTool.code).toBe(0);
    const dbSchema = JSON.parse(byTool.stdout) as {
      mcpTool: string;
      inputSchema: { properties: { action: { enum: string[] } } };
    };
    expect(dbSchema.mcpTool).toBe("database_manage");
    expect(dbSchema.inputSchema.properties.action.enum).toContain("create");
    expect(dbSchema.inputSchema.properties.action.enum).toContain("delete");

    // Expanded server subcommand narrows `action` to `{ const }` and omits `--action` from options
    const rotateSchemaRes = await runTestCli(["schema", "connections", "rotate"], { failOnConnect: true });
    expect(rotateSchemaRes.code).toBe(0);
    const rotateSchema = JSON.parse(rotateSchemaRes.stdout) as {
      command: string;
      kind: string;
      mcpTool: string;
      fixedAction: string;
      options: Array<{ name: string }>;
      inputSchema: { properties: { action: { const: string } }; required?: string[] };
    };
    expect(rotateSchema.command).toBe("connections rotate");
    expect(rotateSchema.kind).toBe("server");
    expect(rotateSchema.mcpTool).toBe("connections_manage");
    expect(rotateSchema.fixedAction).toBe("rotate");
    expect(rotateSchema.options.map((o) => o.name)).not.toContain("action");
    expect(rotateSchema.options.map((o) => o.name)).toContain("secret-stdin");
    expect(rotateSchema.inputSchema.properties.action.const).toBe("rotate");
    expect(rotateSchema.inputSchema.required ?? []).not.toContain("action");

    // Workflow command metadata
    const wfSchema = await runTestCli(["schema", "pages", "push"], { failOnConnect: true });
    expect(wfSchema.code).toBe(0);
    const wf = JSON.parse(wfSchema.stdout) as {
      command: string;
      kind: string;
      positionals: Array<{ name: string }>;
      options: Array<{ name: string }>;
    };
    expect(wf.command).toBe("pages push");
    expect(wf.kind).toBe("workflow");
    expect(wf.positionals).toEqual([{ name: "dir" }]);
    expect(wf.options.map((o) => o.name)).toContain("spa");

    // --list prints compact summary of all commands
    const listRes = await runTestCli(["schema", "--list"], { failOnConnect: true });
    expect(listRes.code).toBe(0);
    const list = JSON.parse(listRes.stdout) as { commands: Array<{ command: string }> };
    expect(list.commands.length).toBeGreaterThan(30);
    expect(list.commands.map((c) => c.command)).toContain("search");
    expect(list.commands.map((c) => c.command)).toContain("schema");
    expect(list.commands.map((c) => c.command)).toContain("records query");

    // Unknown command returns NOT_FOUND
    const missing = await runTestCli(["schema", "does", "not", "exist"], { failOnConnect: true });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("NOT_FOUND:");

    // --help appends schema pointer
    const help = await runTestCli(["records", "query", "--help"], { failOnConnect: true });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Run 'npx @semistrict/flamingo schema records query' for exact input schema.");
  });
});

/* ------------------------------------------------------------------ */
/* 2. Universal Credential-Free --dry-run & Destructive Guard          */
/* ------------------------------------------------------------------ */

describe("universal --dry-run & destructive guard", () => {
  it("validates locally with zero credentials/network and redacts sensitive fields on --dry-run", async () => {
    const fetchCatalog = vi.fn(async () => {
      throw new Error("should not fetch catalog on --dry-run");
    });

    const dry = await runTestCli(
      ["records", "query", "--db", "db_1", "--collection", "tasks", "--limit", "10", "--dry-run"],
      { failOnConnect: true, fetchCatalog },
    );
    expect(dry.code).toBe(0);
    expect(dry.transport).not.toHaveBeenCalled();
    expect(fetchCatalog).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toMatchObject({
      command: "records query",
      toolName: "records_query",
      dryRun: true,
      validated: true,
      input: { databaseId: "db_1", collection: "tasks", limit: 10 },
    });

    // Local Zod validation failure on invalid input (still zero network)
    const bad = await runTestCli(["database", "folder-create", "--dry-run"], {
      failOnConnect: true,
    });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("INVALID_QUERY:");

    // Sensitive field scrubbing (secret, clientSecret, password, token, $secret leaves)
    const ops = JSON.stringify([
      {
        op: "create",
        collection: "configs",
        data: {
          name: "stripe",
          secret: "sk_live_123",
          clientSecret: "cs_456",
          password: "hunter2",
          token: "tok_abc",
          nested: { auth: { $secret: "super-secret-leaf" }, public: "visible" },
        },
      },
    ]);
    const redactedRes = await runTestCli(
      ["records", "mutate", "--db", "My Friendly App", "--operations", ops, "--dry-run"],
      { failOnConnect: true },
    );
    expect(redactedRes.code).toBe(0);
    const parsed = JSON.parse(redactedRes.stdout) as {
      dryRun: boolean;
      validated: boolean;
      input: { databaseId: string; operations: Array<{ data: Record<string, unknown> }> };
    };
    expect(parsed.dryRun).toBe(true);
    expect(parsed.validated).toBe(true);
    expect(parsed.input.databaseId).toBe("My Friendly App");
    expect(parsed.input.operations[0]!.data).toEqual({
      name: "stripe",
      secret: "<redacted>",
      clientSecret: "<redacted>",
      password: "<redacted>",
      token: "<redacted>",
      nested: { auth: { $secret: "<redacted>" }, public: "visible" },
    });

    // Direct helper check for arrays & snake_case variants
    expect(
      redactSensitiveFields({
        client_secret: "a",
        access_token: "b",
        list: [{ $secret: "c" }, { ok: 1 }],
      }),
    ).toEqual({
      client_secret: "<redacted>",
      access_token: "<redacted>",
      list: [{ $secret: "<redacted>" }, { ok: 1 }],
    });
  });

  it("blocks destructive server commands without --force in non-interactive/agent mode and allows --force / --dry-run", async () => {
    const folderDelete = vi.fn<FlamingoBackend["folderDelete"]>(async () => ({
      deleted: true as const,
      folderId: "fld_1",
    }));

    // Non-interactive without --force -> fails fast with exit 1 & canonical hint
    const blocked = await runTestCli(
      ["database", "folder-delete", "--folder-id", "fld_1", "--json-errors"],
      { failOnConnect: true },
    );
    expect(blocked.code).toBe(1);
    expect(blocked.transport).not.toHaveBeenCalled();
    const envelope = JSON.parse(blocked.stderr) as { error: { code: string; hint: string; details: Record<string, unknown> } };
    expect(envelope.error.code).toBe("INVALID_QUERY");
    expect(envelope.error.hint).toBe(
      "Destructive action requires --force in non-interactive mode (or preview with --dry-run).",
    );
    expect(envelope.error.details).toMatchObject({ command: "database folder-delete", destructive: true });

    // Agent environment forces non-interactive refusal even when isInteractive is true
    const agentBlocked = await runTestCli(["database", "folder-delete", "--folder-id", "fld_1"], {
      failOnConnect: true,
      isInteractive: true,
      env: { CLAUDECODE: "1" },
    });
    expect(agentBlocked.code).toBe(1);
    expect(agentBlocked.stderr).toContain(
      "Destructive action requires --force in non-interactive mode (or preview with --dry-run).",
    );

    // Non-dispatch execution commands (`code execute`, `view eval`) do NOT require --force
    const codeExecute = vi.fn<FlamingoBackend["codeExecute"]>(async () => ({
      result: 1,
      logs: [],
      ops: { read: 0, write: 0, delete: 0, quotaRemaining: 10 },
    }));
    const codeAllowed = await runTestCli(["code", "execute", "--db", "db_1", "--code", "export default () => 1"], {
      backend: { codeExecute },
    });
    expect(codeAllowed.code, codeAllowed.stderr).toBe(0);
    expect(codeExecute).toHaveBeenCalledTimes(1);

    const evaluate = vi.fn(async () => ({
      name: "default",
      url: "https://example.test/sites/org_1/db_1/",
      title: "Flamingo",
      valueJson: JSON.stringify("Flamingo"),
    }));
    const viewEvalAllowed = await runTestCli(["view", "eval", "document.title", "--db", "db_1"], {
      backend: {
        views: (() => ({
          current: () => ({ evaluate }),
        })) as unknown as FlamingoBackend["views"],
      },
    });
    expect(viewEvalAllowed.code, viewEvalAllowed.stderr).toBe(0);
    expect(evaluate).toHaveBeenCalledTimes(1);

    // `records mutate` blocks delete ops without --force, but allows create ops without --force
    const delBlocked = await runTestCli(
      ["records", "mutate", "--db", "db_1", "--operations", JSON.stringify([{ op: "delete", path: "tasks/t1" }])],
      { failOnConnect: true },
    );
    expect(delBlocked.code).toBe(1);
    expect(delBlocked.stderr).toContain("Destructive action requires --force");

    const createAllowed = await runTestCli(
      ["records", "mutate", "--db", "db_1", "--operations", JSON.stringify([{ op: "create", collection: "tasks", data: { title: "Hi" } }])],
      {
        backend: {
          recordsMutate: async () => ({
            results: [{ op: "create", path: "tasks/t1", id: "t1", version: 1 }],
            ops: { read: 0, write: 1, delete: 0, quotaRemaining: 10 },
          }),
        },
      },
    );
    expect(createAllowed.code, createAllowed.stderr).toBe(0);

    // Non-destructive expanded action (`database folder-create`) does NOT require --force
    const created = await runTestCli(["database", "folder-create", "--name", "Notes"], {
      backend: {
        folderCreate: async () => ({
          id: "fld_new",
          orgId: "org_1",
          name: "Notes",
          createdAt: "2026-01-01T00:00:00Z",
        }),
      },
    });
    expect(created.code).toBe(0);

    // Destructive action WITH --force succeeds
    const forced = await runTestCli(
      ["database", "folder-delete", "--folder-id", "fld_1", "--force"],
      { backend: { folderDelete } },
    );
    expect(forced.code, forced.stderr).toBe(0);
    expect(folderDelete).toHaveBeenCalledTimes(1);

    // Destructive action WITH --dry-run succeeds offline without --force
    const preview = await runTestCli(
      ["database", "folder-delete", "--folder-id", "fld_1", "--dry-run"],
      { failOnConnect: true },
    );
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({ dryRun: true, validated: true });
  });

  it("prompts Confirm <command>? [y/N] on an interactive human TTY without --force", async () => {
    const prompts: string[] = [];
    const folderDelete = vi.fn<FlamingoBackend["folderDelete"]>(async () => ({
      deleted: true as const,
      folderId: "fld_1",
    }));

    // Declined -> exit 1, zero network
    const declined = await runTestCli(
      ["database", "folder-delete", "--folder-id", "fld_1"],
      {
        failOnConnect: true,
        isInteractive: true,
        confirm: async (prompt) => {
          prompts.push(prompt);
          return false;
        },
      },
    );
    expect(declined.code).toBe(1);
    expect(prompts).toEqual(["Confirm database folder-delete? [y/N]"]);
    expect(declined.stderr).toContain("Aborted.");

    // Confirmed -> proceeds
    const confirmed = await runTestCli(
      ["database", "folder-delete", "--folder-id", "fld_1"],
      {
        backend: { folderDelete },
        isInteractive: true,
        confirm: async (prompt) => {
          prompts.push(prompt);
          return true;
        },
      },
    );
    expect(confirmed.code, confirmed.stderr).toBe(0);
    expect(folderDelete).toHaveBeenCalledTimes(1);
    expect(prompts).toEqual(["Confirm database folder-delete? [y/N]", "Confirm database folder-delete? [y/N]"]);
  });

  it("refuses --dry-run on every workflow without supportsDryRun (including records delete) before executing", async () => {
    const expectedDryRunWorkflows = new Set([
      "sync",
      "pull",
      "starters launch",
      "pages push",
      "pages pull",
      "pages set-slug",
      "pages rename",
      "pages delete",
      "comments post",
      "comments reply",
      "comments resolve",
      "comments reopen",
      "comments delete",
      "inbox mark-read",
      "inbox archive",
      "inbox notify",
      "rules push",
      "roles set",
      "roles revoke",
      "records import",
      "org theme push",
      "bindings push",
      "bindings delete",
      "code run",
      "database create",
      "database clone",
      "database rename",
      "database set-slug",
      "database checkpoint",
      "database rollback",
      "database delete",
      "teams create",
      "teams rename",
      "teams add-member",
      "teams remove-member",
      "teams delete",
      "apis remove",
      "apis request-secret",
    ]);

    for (const cmd of WORKFLOW_COMMANDS) {
      const name = cmd.path.join(" ");
      if (cmd.supportsDryRun === true) {
        expect(expectedDryRunWorkflows.has(name), `unexpected supportsDryRun workflow '${name}'`).toBe(true);
        continue;
      }
      expect(expectedDryRunWorkflows.has(name), `workflow '${name}' should declare supportsDryRun: true`).toBe(false);
      const res = await runTestCli([...cmd.path, "--dry-run", "--json-errors"], { failOnConnect: true });
      expect(res.code, `expected '${name} --dry-run' to exit 1`).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      const envelope = JSON.parse(res.stderr) as { error: { code: string; message: string; hint?: string } };
      expect(envelope.error.code).toBe("INVALID_QUERY");
      expect(envelope.error.message).toBe(`'${name}' does not support --dry-run.`);
      expect(envelope.error.hint).toBeTruthy();
    }

    // Regression check: `flamingo records delete tasks/1 --dry-run` NEVER deletes real data.
    const recordsMutate = vi.fn<FlamingoBackend["recordsMutate"]>();
    const delDry = await runTestCli(
      ["records", "delete", "tasks/1", "--db", "db_1", "--dry-run", "--json-errors"],
      { backend: { recordsMutate } },
    );
    expect(delDry.code).toBe(1);
    expect(recordsMutate).not.toHaveBeenCalled();
    expect(delDry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(delDry.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        message: "'records delete' does not support --dry-run.",
      },
    });
  });

  it("guards destructive connections_manage, rules_manage, sessions_manage, browser_tabs, view_edit, and destructive non-dispatch commands without blocking view_eval or code_execute", async () => {
    const blockedServerCalls: Array<{ argv: string[]; expectedCommand: string }> = [
      {
        argv: ["connections", "rotate", "--name", "github", "--revision", "rev_1"],
        expectedCommand: "connections rotate",
      },
      {
        argv: ["connections", "suspend", "--name", "github", "--revision", "rev_1"],
        expectedCommand: "connections suspend",
      },
      {
        argv: ["connections", "disconnect", "--name", "github"],
        expectedCommand: "connections disconnect",
      },
      {
        argv: ["connections", "disconnect-here", "--name", "github", "--db", "db_1", "--api", "gh"],
        expectedCommand: "connections disconnect-here",
      },
      {
        argv: ["rules", "apply", "--db", "db_1", "--bundle", '{"rules":""}'],
        expectedCommand: "rules apply",
      },
      {
        argv: ["rules", "set-roles", "--db", "db_1", "--principal-id", "usr_1", "--roles", '["editor"]'],
        expectedCommand: "rules set-roles",
      },
      {
        argv: ["sessions", "close", "--db", "db_1", "--session-id", "ses_1"],
        expectedCommand: "sessions close",
      },
      {
        argv: ["browser", "tabs", "close"],
        expectedCommand: "browser tabs close",
      },
      {
        argv: ["view", "edit", "cancel", "--db", "db_1"],
        expectedCommand: "view edit cancel",
      },
    ];

    for (const { argv, expectedCommand } of blockedServerCalls) {
      const res = await runTestCli([...argv, "--json-errors"], { failOnConnect: true });
      expect(res.code, `expected ${expectedCommand} to be blocked`).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      const envelope = JSON.parse(res.stderr) as { error: { code: string; details: Record<string, unknown>; hint: string } };
      expect(envelope.error.code).toBe("INVALID_QUERY");
      expect(envelope.error.details).toMatchObject({ command: expectedCommand, destructive: true });
      expect(envelope.error.hint).toContain("--force");
    }

    // Session cancel/close, database delete, records_mutate delete, and destructive non-dispatch names are guarded;
    // view_eval and code_execute are NOT blocked just because MCP sets destructiveHint: true.
    const sessionsSpec = findCommand("sessions_manage")!;
    expect(isDestructiveInvocation(sessionsSpec, { action: "cancel" }, true)).toBe(true);
    expect(isDestructiveInvocation(sessionsSpec, { action: "close" }, true)).toBe(true);
    expect(isDestructiveInvocation(sessionsSpec, { action: "get" }, true)).toBe(false);

    const dbSpec = findCommand("database_manage")!;
    expect(isDestructiveInvocation(dbSpec, { action: "delete" }, true)).toBe(true);
    expect(isDestructiveInvocation(dbSpec, { action: "create" }, true)).toBe(false);

    const mutateSpec = findCommand("records_mutate")!;
    expect(isDestructiveInvocation(mutateSpec, { operations: [{ op: "delete", path: "tasks/t1" }] }, false)).toBe(true);
    expect(isDestructiveInvocation(mutateSpec, { operations: [{ op: "create", collection: "tasks", data: {} }] }, false)).toBe(false);

    expect(isDestructiveInvocation(findCommand("view_eval")!, { databaseId: "db_1", expression: "document.title" }, false)).toBe(false);
    expect(isDestructiveInvocation(findCommand("code_execute")!, { databaseId: "db_1", code: "export default () => 1" }, false)).toBe(false);
    expect(
      isDestructiveInvocation(
        {
          name: "code_execute",
          title: "Execute Code",
          description: "",
          requiredScopes: ["data:read"],
          inputSchema: { type: "object", properties: {} },
        },
        { databaseId: "db_1", code: "export default () => 1" },
        false,
      ),
    ).toBe(false);
    expect(
      isDestructiveInvocation(
        {
          name: "browser_close",
          title: "Close Browser",
          description: "",
          requiredScopes: ["data:read"],
          inputSchema: { type: "object", properties: {} },
        },
        {},
        false,
      ),
    ).toBe(true);

    // Non-destructive connections_manage action (`test`) is NOT blocked by the destructive guard.
    const connTest = vi.fn<FlamingoBackend["connectionsManage"]>(async () => ({ ok: true }));
    const testRes = await runTestCli(["connections", "test", "--name", "github"], {
      backend: { connectionsManage: connTest },
      scopes: [...FLAMINGO_MCP_SCOPES, "connections:manage"],
    });
    expect(testRes.code, testRes.stderr).toBe(0);
    expect(connTest).toHaveBeenCalledTimes(1);

    // Passing --force executes guarded server actions cleanly.
    const sessionsManage = vi.fn<FlamingoBackend["sessionsManage"]>(async () => ({
      sessionId: "ses_1",
      status: "closed",
    }));
    const closed = await runTestCli(
      ["sessions", "close", "--db", "db_1", "--session-id", "ses_1", "--force"],
      { backend: { sessionsManage } },
    );
    expect(closed.code, closed.stderr).toBe(0);
    expect(sessionsManage).toHaveBeenCalledTimes(1);
  });

  it("guards destructive native workflows (records delete, sync --prune, pages push --prune, pull --clean, pages pull --clean) while respecting --dry-run", async () => {
    const projectDir = join(workDir, "proj");
    const pagesDir = join(projectDir, "pages");
    await mkdir(pagesDir, { recursive: true });
    await writeFile(
      join(projectDir, "flamingo.jsonc"),
      JSON.stringify({ schemaVersion: 1, name: "demo", pages: { dir: "pages" } }),
    );
    await writeFile(join(pagesDir, "index.html"), "<h1>Hi</h1>");

    // 1. records delete: blocked without --force, prompts interactively, succeeds with --force
    const delBlocked = await runTestCli(["records", "delete", "tasks/t1", "--db", "db_1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(delBlocked.code).toBe(1);
    expect(delBlocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(delBlocked.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { command: "records delete tasks/t1", destructive: true },
        hint: "Destructive action requires --force in non-interactive mode.",
      },
    });

    const delDeclinedPrompts: string[] = [];
    const delDeclined = await runTestCli(["records", "delete", "tasks/t1", "--db", "db_1"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: async (prompt) => {
        delDeclinedPrompts.push(prompt);
        return false;
      },
    });
    expect(delDeclined.code).toBe(1);
    expect(delDeclinedPrompts).toEqual(["Confirm records delete tasks/t1? [y/N]"]);
    expect(delDeclined.stderr).toContain("Aborted.");

    const recordsMutate = vi.fn<FlamingoBackend["recordsMutate"]>(async () => ({
      results: [{ deleted: true, path: "tasks/t1" }],
      ops: { read: 0, write: 0, delete: 1, quotaRemaining: 10 },
    }));
    const delForced = await runTestCli(["records", "delete", "tasks/t1", "--db", "db_1", "--force"], {
      backend: { recordsMutate },
    });
    expect(delForced.code, delForced.stderr).toBe(0);
    expect(recordsMutate).toHaveBeenCalledTimes(1);

    // 2. sync --prune: blocked without --force, allowed on --dry-run without --force
    const syncBlocked = await runTestCli(["sync", projectDir, "--prune", "--db", "db_1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(syncBlocked.code).toBe(1);
    expect(syncBlocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(syncBlocked.stderr)).toMatchObject({
      error: { code: "INVALID_QUERY", details: { command: "sync --prune", destructive: true } },
    });

    const syncDry = await runTestCli(["sync", projectDir, "--prune", "--dry-run"], { failOnConnect: true });
    expect(syncDry.code, syncDry.stderr).toBe(0);
    expect(JSON.parse(syncDry.stdout)).toMatchObject({ dryRun: true, offline: true });

    // 3. pages push --prune: blocked without --force, allowed on --dry-run without --force
    const pushBlocked = await runTestCli(["pages", "push", pagesDir, "--prune", "--db", "db_1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(pushBlocked.code).toBe(1);
    expect(pushBlocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(pushBlocked.stderr)).toMatchObject({
      error: { code: "INVALID_QUERY", details: { command: "pages push --prune", destructive: true } },
    });

    const pushDry = await runTestCli(["pages", "push", pagesDir, "--prune", "--dry-run", "--db", "db_1", "--org", "org_1"], {
      backend: { recordsQuery: async () => emptyPage },
    });
    expect(pushDry.code, pushDry.stderr).toBe(0);
    expect(JSON.parse(pushDry.stdout)).toMatchObject({ dryRun: true, uploaded: 1 });

    // 4. pull --clean: blocked without --force, allowed on --dry-run without --force, allowed with --force
    const pullDir = join(workDir, "pulled");
    await mkdir(join(pullDir, "pages"), { recursive: true });
    await writeFile(join(pullDir, "pages", "stale.html"), "<p>stale</p>");

    const pullBlocked = await runTestCli(["pull", pullDir, "--clean", "--db", "db_1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(pullBlocked.code).toBe(1);
    expect(pullBlocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(pullBlocked.stderr)).toMatchObject({
      error: { code: "INVALID_QUERY", details: { command: "pull --clean", destructive: true } },
    });

    const pullBackend: Partial<FlamingoBackend> = {
      orgOverview: async () =>
        ({
          orgId: "org_1",
          name: "Acme",
          plan: "pro",
          databases: [{ id: "db_1", orgId: "org_1", ownerId: null, name: "Demo", folderId: null, createdAt: "2026-01-01T00:00:00Z" }],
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
        }) as OrgOverview,
      databaseSummary: async () =>
        ({
          id: "db_1",
          name: "Demo",
          orgId: "org_1",
          template: null,
        }) as unknown as Awaited<ReturnType<FlamingoBackend["databaseSummary"]>>,
      rulesGet: async () =>
        ({
          version: 1,
          rules: "",
          indexes: [],
          indexedFields: [],
          fullTextFields: [],
          vectorFields: [],
        }) as unknown as Awaited<ReturnType<FlamingoBackend["rulesGet"]>>,
      apisList: async () => ({ apis: [] }) as unknown as Awaited<ReturnType<FlamingoBackend["apisList"]>>,
      bindingsList: async () => ({ bindings: [] }) as unknown as Awaited<ReturnType<FlamingoBackend["bindingsList"]>>,
      templatesList: async () => [] as unknown as Awaited<ReturnType<FlamingoBackend["templatesList"]>>,
      recordsQuery: async () => ({
        ...emptyPage,
        records: [
          {
            id: "pg_index",
            path: "flamingo:pages/pg_index",
            collection: "flamingo:pages",
            version: 1,
            ownerId: null,
            sessionId: null,
            createdBy: null,
            updatedBy: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            data: { route: "/index.html", contentType: "text/html; charset=utf-8", body: "<h1>Live</h1>" },
          },
        ],
      }),
    };

    const pullDry = await runTestCli(["pull", pullDir, "--clean", "--dry-run", "--db", "db_1"], {
      backend: pullBackend,
    });
    expect(pullDry.code, pullDry.stderr).toBe(0);
    expect(JSON.parse(pullDry.stdout)).toMatchObject({ dryRun: true });
    // Stale file still exists after dry-run
    expect(await readFile(join(pullDir, "pages", "stale.html"), "utf8")).toBe("<p>stale</p>");

    const pullForced = await runTestCli(["pull", pullDir, "--clean", "--force", "--no-link", "--db", "db_1"], {
      backend: pullBackend,
    });
    expect(pullForced.code, pullForced.stderr).toBe(0);
    await expect(readFile(join(pullDir, "pages", "stale.html"), "utf8")).rejects.toThrow();

    // 5. pages pull --clean: blocked without --force, allowed on --dry-run without --force
    const pagesPullDir = join(workDir, "pages-pulled");
    await mkdir(pagesPullDir, { recursive: true });
    await writeFile(join(pagesPullDir, "old.html"), "<p>old</p>");

    const pagesPullBlocked = await runTestCli(["pages", "pull", pagesPullDir, "--clean", "--db", "db_1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(pagesPullBlocked.code).toBe(1);
    expect(pagesPullBlocked.transport).not.toHaveBeenCalled();

    const pagesPullDry = await runTestCli(["pages", "pull", pagesPullDir, "--clean", "--dry-run", "--db", "db_1"], {
      backend: { recordsQuery: async () => emptyPage },
    });
    expect(pagesPullDry.code, pagesPullDry.stderr).toBe(0);
    expect(JSON.parse(pagesPullDry.stdout)).toMatchObject({ dryRun: true, removed: 1 });
  });

  it("redacts plain-string headers, query, defaultHeaders, credential-like field names, and nested $secret on --dry-run", async () => {
    expect(
      redactSensitiveFields({
        headers: {
          Authorization: "Bearer super-secret",
          "X-Api-Key": "ak_plain_123",
          "X-Custom-Header": "plain-header-value",
        },
        defaultHeaders: {
          "X-Tenant-Token": "tt_999",
          "X-Env": "prod-secret",
        },
        query: {
          api_key: "qk_123",
          extra: "plain-query-value",
        },
        apiKey: "ak_top",
        privateKey: "-----BEGIN PRIVATE KEY-----",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
        sessionToken: "sess_tok_123",
        idToken: "id_tok_456",
        credential: "cred_789",
        "X-Api-Key": "xak_1",
        Authorization: "Basic dXNlcjpwYXNz",
        nested: {
          auth: { $secret: "nested-leaf-secret" },
          safe: "visible",
        },
      }),
    ).toEqual({
      headers: {
        Authorization: "<redacted>",
        "X-Api-Key": "<redacted>",
        "X-Custom-Header": "<redacted>",
      },
      defaultHeaders: {
        "X-Tenant-Token": "<redacted>",
        "X-Env": "<redacted>",
      },
      query: {
        api_key: "<redacted>",
        extra: "<redacted>",
      },
      apiKey: "<redacted>",
      privateKey: "<redacted>",
      secretAccessKey: "<redacted>",
      sessionToken: "<redacted>",
      idToken: "<redacted>",
      credential: "<redacted>",
      "X-Api-Key": "<redacted>",
      Authorization: "<redacted>",
      nested: {
        auth: { $secret: "<redacted>" },
        safe: "visible",
      },
    });

    // End-to-end --dry-run on `apis fetch` redacts plain-string `headers` values.
    const fetchDry = await runTestCli(
      [
        "apis",
        "fetch",
        "--db",
        "db_1",
        "--url",
        "https://api.example.com/v1/items",
        "--headers",
        JSON.stringify({ Authorization: "Bearer live_123", "X-Custom": "raw-val" }),
        "--dry-run",
      ],
      { failOnConnect: true },
    );
    expect(fetchDry.code, fetchDry.stderr).toBe(0);
    expect(JSON.parse(fetchDry.stdout)).toMatchObject({
      dryRun: true,
      input: {
        headers: {
          Authorization: "<redacted>",
          "X-Custom": "<redacted>",
        },
      },
    });

    // End-to-end --dry-run on `connections create` redacts `defaultHeaders`.
    const connDry = await runTestCli(
      [
        "connections",
        "create",
        "--name",
        "acme",
        "--registration",
        JSON.stringify({
          kind: "bearer",
          host: "api.example.com",
          defaultHeaders: { "X-Api-Key": "ak_123", "X-Tenant": "acme-secret" },
        }),
        "--dry-run",
      ],
      { failOnConnect: true },
    );
    expect(connDry.code, connDry.stderr).toBe(0);
    expect(JSON.parse(connDry.stdout)).toMatchObject({
      dryRun: true,
      input: {
        registration: {
          defaultHeaders: {
            "X-Api-Key": "<redacted>",
            "X-Tenant": "<redacted>",
          },
        },
      },
    });

    // Non-object string `query` (e.g. `assets read --query needle`) is preserved.
    const assetsDry = await runTestCli(
      ["assets", "read", "--db", "db_1", "--path", "flamingo:pages/home", "--query", "needle", "--dry-run"],
      { failOnConnect: true },
    );
    expect(assetsDry.code, assetsDry.stderr).toBe(0);
    expect(JSON.parse(assetsDry.stdout)).toMatchObject({
      dryRun: true,
      input: { query: "needle" },
    });
  });
});

/* ------------------------------------------------------------------ */
/* 3. --db Name Resolution, Agent Detection, Adaptive JSON & --quiet   */
/* ------------------------------------------------------------------ */

describe("--db resolution, agent detection, adaptive JSON, and --quiet", () => {
  const overview: OrgOverview = {
    orgId: "org_1",
    name: "Acme",
    plan: "pro",
    databases: [
      { id: "db_tasks_1", orgId: "org_1", ownerId: null, name: "Tasks App", folderId: null, createdAt: "2026-01-01T00:00:00Z" },
      { id: "db_dup_1", orgId: "org_1", ownerId: null, name: "Sandbox", folderId: null, createdAt: "2026-01-01T00:00:00Z" },
      { id: "db_dup_2", orgId: "org_1", ownerId: null, name: "sandbox", folderId: null, createdAt: "2026-01-02T00:00:00Z" },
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

  it("resolves friendly --db names case-insensitively, caches per invocation, prints to stderr, and respects -q/--quiet", async () => {
    const orgOverview = vi.fn(async () => overview);
    const recordsQuery = vi.fn(async () => emptyPage);

    const res = await runTestCli(["records", "query", "--db", "tasks app", "--collection", "items"], {
      backend: { orgOverview, recordsQuery },
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("Using database: Tasks App (db_tasks_1)");
    expect(orgOverview).toHaveBeenCalledTimes(1);
    expect(recordsQuery).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ databaseId: "db_tasks_1" }));

    // Quiet mode suppresses stderr status chatter while still emitting JSON stdout
    const quietRes = await runTestCli(["records", "query", "--db", "Tasks App", "--collection", "items", "-q"], {
      backend: { orgOverview, recordsQuery },
    });
    expect(quietRes.code).toBe(0);
    expect(quietRes.stderr).toBe("");
    expect(JSON.parse(quietRes.stdout)).toEqual(emptyPage);

    // Works in workflows too (and shares overview cache across resolveDatabaseId + resolveOrgId)
    const overviewForPages = vi.fn(async () => overview);
    const wfRes = await runTestCli(["pages", "list", "--db", "Tasks App"], {
      backend: { orgOverview: overviewForPages, recordsQuery },
    });
    expect(wfRes.code).toBe(0);
    expect(wfRes.stderr).toContain("Using database: Tasks App (db_tasks_1)");
    expect(JSON.parse(wfRes.stdout)).toMatchObject({ databaseId: "db_tasks_1" });

    // Ambiguous name lists all matches
    const ambiguous = await runTestCli(["records", "query", "--db", "Sandbox", "--collection", "items"], {
      backend: { orgOverview },
    });
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stderr).toContain("ambiguous");
    expect(ambiguous.stderr).toContain("db_dup_1");
    expect(ambiguous.stderr).toContain("db_dup_2");

    // Missing name prints helpful hint listing available databases (even when -q is set, errors still print)
    const missing = await runTestCli(["records", "query", "--db", "Ghost DB", "--collection", "items", "-q"], {
      backend: { orgOverview },
    });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("NOT_FOUND:");
    expect(missing.stderr).toContain("Tasks App (db_tasks_1)");
  });

  it("detects all 13 coding-agent and CI environments and sets X-Flamingo-Agent-Name cleanly", async () => {
    expect(AGENT_ENV_VARS).toHaveLength(13);
    for (const envVar of AGENT_ENV_VARS) {
      const detected = detectAgentEnvironment({ [envVar]: "1" });
      expect(detected, `envVar=${envVar}`).toBeDefined();
      expect(detected!.envVar).toBe(envVar);
      expect(detected!.name.length).toBeGreaterThan(0);
      // Falsy values are ignored
      expect(detectAgentEnvironment({ [envVar]: "0" })).toBeUndefined();
      expect(detectAgentEnvironment({ [envVar]: "false" })).toBeUndefined();
    }

    // Precedence: explicit --agent > FLAMINGO_AGENT_NAME > detected harness
    expect(resolveAgentName("Custom", { FLAMINGO_AGENT_NAME: "EnvName", CLAUDECODE: "1" })).toBe("Custom");
    expect(resolveAgentName(undefined, { FLAMINGO_AGENT_NAME: "EnvName", CLAUDECODE: "1" })).toBe("EnvName");
    expect(resolveAgentName(undefined, { CURSOR_AGENT: "true" })).toBe("Cursor");

    // Passed through to transport as agentName (which sets X-Flamingo-Agent-Name)
    let seenAgent: string | undefined;
    const res = await runTestCli(["records", "query", "--db", "db_1", "--collection", "tasks"], {
      backend: { recordsQuery: async () => emptyPage },
      env: { GEMINI_CLI: "1" },
      onTransport: ({ agentName }) => {
        seenAgent = agentName;
      },
    });
    expect(res.code).toBe(0);
    expect(seenAgent).toBe("Gemini CLI");
  });

  it("syntax-highlights JSON on TTY < 50 KB, disables on NO_COLOR / piped / >= 50 KB", () => {
    const sample = { key: "value", num: 42, ok: true, off: false, empty: null };

    const capture = (ioOverrides: Partial<CliIo>) => {
      const lines: string[] = [];
      const io: CliIo = { stdout: (m) => lines.push(m), stderr: () => {}, env: {}, ...ioOverrides };
      printJson(io, sample);
      return lines.join("\n");
    };

    // TTY without NO_COLOR -> highlighted
    const colored = capture({ isTTY: true, env: {} });
    expect(colored).toContain("\x1b[36m"); // key cyan
    expect(colored).toContain("\x1b[32m"); // string green
    expect(colored).toContain("\x1b[33m"); // number yellow
    expect(colored).toContain("\x1b[35m"); // boolean magenta
    expect(colored).toContain("\x1b[2m");  // null dim
    const stripped = colored.replace(/\x1b\[[0-9;]*m/g, "");
    expect(JSON.parse(stripped)).toEqual(sample);

    // Piped / non-TTY -> raw JSON
    const piped = capture({ isTTY: false, env: {} });
    expect(piped).not.toContain("\x1b[");
    expect(JSON.parse(piped)).toEqual(sample);

    // NO_COLOR=1 on TTY -> raw JSON
    const noColor = capture({ isTTY: true, env: { NO_COLOR: "1" } });
    expect(noColor).not.toContain("\x1b[");
    expect(JSON.parse(noColor)).toEqual(sample);

    // >= 50 KB on TTY -> raw JSON
    const bigLines: string[] = [];
    printJson(
      { stdout: (m) => bigLines.push(m), stderr: () => {}, env: {}, isTTY: true },
      { blob: "x".repeat(52 * 1024) },
    );
    expect(bigLines.join("\n")).not.toContain("\x1b[");

    // Highlight preserves special JSON string content cleanly
    const special = JSON.stringify({ "a:b": "true 123 null" }, null, 2);
    expect(highlightJson(special).replace(/\x1b\[[0-9;]*m/g, "")).toBe(special);
  });
});

/* ------------------------------------------------------------------ */
/* 4. Multi-Profile Auth, --no-browser Login, and `flamingo auth scopes` */
/* ------------------------------------------------------------------ */

describe("multi-profile auth, --no-browser login, and auth scopes", () => {
  it("isolates named profiles in credentials.json while keeping 'default' 100% backwards-compatible and lock-safe", async () => {
    const mcpUrl = "https://flamingo.test/mcp";
    const defaultStore = new CredentialStore(configDir);
    const stagingStore = new CredentialStore(configDir, "staging");
    const prodStore = new CredentialStore(configDir, "prod");

    // Concurrent updates across profiles serialize through the shared file lock cleanly.
    await Promise.all([
      defaultStore.update(mcpUrl, () => ({
        tokens: { access_token: "tok_default", token_type: "Bearer", scope: "openid data:read" },
      })),
      stagingStore.update(mcpUrl, () => ({
        tokens: { access_token: "tok_staging", token_type: "Bearer", scope: "openid data:read data:write" },
      })),
      prodStore.update(mcpUrl, () => ({
        tokens: { access_token: "tok_prod", token_type: "Bearer", scope: "openid org:read" },
      })),
    ]);

    const rawFile = JSON.parse(await readFile(defaultStore.path, "utf8")) as {
      version: number;
      servers: Record<string, { tokens?: { access_token: string } }>;
      profiles?: Record<string, Record<string, { tokens?: { access_token: string } }>>;
    };
    expect(rawFile.version).toBe(1);
    expect(rawFile.servers[mcpUrl]?.tokens?.access_token).toBe("tok_default");
    expect(rawFile.profiles?.staging?.[mcpUrl]?.tokens?.access_token).toBe("tok_staging");
    expect(rawFile.profiles?.prod?.[mcpUrl]?.tokens?.access_token).toBe("tok_prod");
    expect(await defaultStore.listProfiles()).toEqual(["default", "prod", "staging"]);

    // Precedence: --profile > FLAMINGO_PROFILE > .flamingo.json > default
    await writeFile(join(workDir, ".flamingo.json"), JSON.stringify({ server: "https://flamingo.test", profile: "prod" }));

    const fromProj = await runTestCli(["status", "--offline"], { failOnConnect: true });
    expect(fromProj.code).toBe(0);
    expect(JSON.parse(fromProj.stdout)).toMatchObject({
      profile: { value: "prod", source: "project" },
      auth: { signedIn: true, profile: "prod", scopes: ["openid", "org:read"] },
    });

    const fromEnv = await runTestCli(["status", "--offline"], {
      failOnConnect: true,
      env: { FLAMINGO_PROFILE: "staging" },
    });
    expect(JSON.parse(fromEnv.stdout)).toMatchObject({
      profile: { value: "staging", source: "env" },
      auth: { signedIn: true, profile: "staging", scopes: ["openid", "data:read", "data:write"] },
    });

    const fromFlag = await runTestCli(["status", "--offline", "--profile", "default"], {
      failOnConnect: true,
      env: { FLAMINGO_PROFILE: "staging" },
    });
    expect(JSON.parse(fromFlag.stdout)).toMatchObject({
      profile: { value: "default", source: "flag" },
      auth: { signedIn: true, profile: "default", scopes: ["openid", "data:read"] },
    });

    // Removing a named profile does not affect default or other profiles
    await stagingStore.remove(mcpUrl);
    expect((await stagingStore.get(mcpUrl)).tokens).toBeUndefined();
    expect((await defaultStore.get(mcpUrl)).tokens?.access_token).toBe("tok_default");
    expect((await prodStore.get(mcpUrl)).tokens?.access_token).toBe("tok_prod");

    // Invalid profile name fails cleanly
    const invalidProfile = await runTestCli(["status", "--offline", "--profile", "../bad"], { failOnConnect: true });
    expect(invalidProfile.code).toBe(1);
    expect(invalidProfile.stderr).toContain("Invalid profile name");
  });

  it("supports `flamingo login --no-browser` without calling openUrl", async () => {
    const codes = new Map<string, { challenge: string; redirectUri: string }>();
    let origin = "";
    const readBody = async (req: IncomingMessage) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      return body;
    };
    const server: Server = createServer(async (req, res) => {
      const url = new URL(req.url!, origin);
      const json = (status: number, body: unknown) =>
        res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return json(200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json(200, {
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url.pathname === "/register" && req.method === "POST") {
        return json(201, { ...JSON.parse(await readBody(req)), client_id: "cli_nobrowser" });
      }
      if (url.pathname === "/authorize") {
        const code = "code_nb";
        const redirectUri = url.searchParams.get("redirect_uri")!;
        codes.set(code, { challenge: url.searchParams.get("code_challenge")!, redirectUri });
        const back = new URL(redirectUri);
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state")!);
        return res.writeHead(302, { Location: back.toString() }).end();
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
        const grant = codes.get(params.code ?? "");
        const challenge = createHash("sha256").update(params.code_verifier ?? "").digest("base64url");
        if (!grant || grant.challenge !== challenge) return json(400, { error: "invalid_grant" });
        return json(200, {
          access_token: "tok_nb",
          token_type: "Bearer",
          expires_in: 3600,
          scope: [...FLAMINGO_MCP_SCOPES].join(" "),
        });
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const openUrl = vi.fn();
      const stderrLines: string[] = [];
      const code = await runCli(["login", "--no-browser", "--profile", "remote", "--server", origin], {
        io: {
          stdout: () => {},
          stderr: (m) => {
            stderrLines.push(m);
            const urlMatch = /(http:\/\/127\.0\.0\.1:\d+\/authorize\S+)/.exec(m);
            if (urlMatch) void fetch(urlMatch[1]!);
          },
          openUrl,
          env: { FLAMINGO_CONFIG_DIR: configDir },
          cwd: workDir,
        },
      });
      expect(code).toBe(0);
      expect(openUrl).not.toHaveBeenCalled();
      expect(stderrLines.join("\n")).toContain("Open this URL in your browser to sign in:");

      // Stored under profile 'remote'
      const remoteStore = new CredentialStore(configDir, "remote");
      expect((await remoteStore.get(`${origin}/mcp`)).tokens?.access_token).toBe("tok_nb");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("inspects stored scopes offline via `flamingo auth scopes` and highlights missing re-login scopes", async () => {
    const server = "https://flamingo.test";
    const store = new CredentialStore(configDir);
    await store.update(`${server}/mcp`, () => ({
      tokens: {
        access_token: "tok_std",
        token_type: "Bearer",
        scope: ["openid", "offline_access", ...FLAMINGO_MCP_SCOPES].join(" "),
      },
    }));

    const res = await runTestCli(["auth", "scopes", "--server", server], { failOnConnect: true });
    expect(res.code).toBe(0);
    const body = JSON.parse(res.stdout) as {
      signedIn: boolean;
      profile: string;
      scopes: string[];
      permittedGroups: Array<{ group: string }>;
      requiresRelogin: Array<{ group: string; missingScopes: string[]; reloginCommand: string }>;
    };
    expect(body.signedIn).toBe(true);
    expect(body.profile).toBe("default");
    expect(body.scopes).toContain("data:read");
    expect(body.permittedGroups.map((g) => g.group)).toContain("records");
    const connBlocked = body.requiresRelogin.find((g) => g.group === "connections");
    expect(connBlocked).toBeDefined();
    expect(connBlocked!.missingScopes).toContain("connections:manage");
    expect(connBlocked!.reloginCommand).toBe("npx @semistrict/flamingo login --connections");

    // When connections:manage IS granted, connections is no longer in requiresRelogin
    await store.update(`${server}/mcp`, () => ({
      tokens: {
        access_token: "tok_conn",
        token_type: "Bearer",
        scope: ["openid", ...FLAMINGO_MCP_SCOPES, "connections:manage"].join(" "),
      },
    }));
    const withConn = await runTestCli(["auth", "scopes", "--server", server], { failOnConnect: true });
    const withConnBody = JSON.parse(withConn.stdout) as {
      requiresRelogin: Array<{ group: string }>;
    };
    expect(withConnBody.requiresRelogin.find((g) => g.group === "connections")).toBeUndefined();

    // JWT --token decodes scopes offline; unsigned-in profile reports signedIn: false
    const jwtPayload = Buffer.from(JSON.stringify({ scope: "data:read org:read" })).toString("base64url");
    const jwtRes = await runTestCli(["auth", "scopes", "--server", server, "--token", `hdr.${jwtPayload}.sig`], {
      failOnConnect: true,
    });
    expect(jwtRes.code).toBe(0);
    expect(JSON.parse(jwtRes.stdout)).toMatchObject({
      signedIn: true,
      scopeSource: "jwt",
      scopes: ["data:read", "org:read"],
    });

    const signedOut = await runTestCli(["auth", "scopes", "--server", server, "--profile", "empty"], {
      failOnConnect: true,
    });
    expect(signedOut.code).toBe(0);
    expect(JSON.parse(signedOut.stdout)).toMatchObject({ signedIn: false, profile: "empty", scopes: [] });
  });
});

/* ------------------------------------------------------------------ */
/* 5. Dynamic Shell Completions (`flamingo complete`)                  */
/* ------------------------------------------------------------------ */

describe("flamingo complete (bash, zsh, fish & offline -- handler)", () => {
  it("generates completion scripts for bash, zsh, and fish", async () => {
    for (const [shell, expectedSnippet] of [
      ["bash", "complete -F _flamingo_completions flamingo"],
      ["zsh", "#compdef flamingo"],
      ["fish", "complete -c flamingo"],
    ] as const) {
      const res = await runTestCli(["complete", shell], { failOnConnect: true });
      expect(res.code).toBe(0);
      expect(res.stdout).toContain(expectedSnippet);
      expect(res.stdout).toContain("flamingo complete --");
    }

    const invalid = await runTestCli(["complete", "tcsh"], { failOnConnect: true });
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain("Unsupported shell");
  });

  it("completes subcommands, nested paths, dispatch enum values, and flags offline via `complete --`", async () => {
    const complete = async (...words: string[]) => {
      const res = await runTestCli(["complete", "--", ...words], { failOnConnect: true });
      expect(res.code).toBe(0);
      expect(res.transport).not.toHaveBeenCalled();
      return res.stdout ? res.stdout.split("\n") : [];
    };

    // Top-level commands
    const top = await complete("");
    expect(top).toContain("records");
    expect(top).toContain("search");
    expect(top).toContain("schema");
    expect(top).toContain("complete");

    // Prefix top-level
    expect(await complete("rec")).toEqual(["records"]);

    // Second-level subcommands
    const recSub = await complete("records", "");
    expect(recSub).toContain("query");
    expect(recSub).toContain("mutate");
    expect(recSub).toContain("get");

    // Nested 3-level subcommands (`org theme pull|push`)
    expect(await complete("org", "theme", "")).toEqual(["pull", "push"]);

    // Flattened database subcommands (no `manage`!)
    const dbSub = await complete("database", "");
    expect(dbSub).toContain("create");
    expect(dbSub).toContain("delete");
    expect(dbSub).toContain("rollback");
    expect(dbSub).toContain("folder-create");
    expect(dbSub).not.toContain("manage");
    expect(await complete("database", "del")).toEqual(["delete"]);

    // Flattened multi-word subcommands (`browser tabs`, `view edit`)
    expect(await complete("browser", "tabs", "")).toEqual(["close", "list", "new", "select"]);
    expect(await complete("view", "edit", "")).toEqual(["append", "cancel", "finish", "set", "start"]);

    // Section dispatch enum values on `org inspect`
    const orgSections = await complete("org", "inspect", "");
    expect(orgSections).toContain("theme");
    expect(orgSections).toContain("audit-log");
    expect(await complete("org", "inspect", "--section", "th")).toEqual(["theme"]);

    // Flags (including `--help` after `--` without triggering help output!)
    const queryFlags = await complete("records", "query", "--l");
    expect(queryFlags).toContain("--limit");
    const globalFlags = await complete("--d");
    expect(globalFlags).toContain("--db");
    expect(globalFlags).toContain("--dry-run");
    expect(await complete("--h")).toContain("--help");

    // Expanded connections flags do NOT include `--action`
    const rotateFlags = await complete("connections", "rotate", "--");
    expect(rotateFlags).toContain("--secret-stdin");
    expect(rotateFlags).not.toContain("--action");

    // Completing a string flag value does not emit unrelated flags
    expect(await complete("records", "query", "--db", "")).toEqual([]);
  });
});
