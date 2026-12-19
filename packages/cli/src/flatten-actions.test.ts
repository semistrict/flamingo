import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { FLAMINGO_COMMANDS, type FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { FLAMINGO_MCP_SCOPES } from "@flamingo/protocol";
import { CLI_COMMANDS, GLOBAL_OPTIONS, runCli } from "./cli.ts";
import {
  commandPath,
  discoveredSubcommands,
  mergeCliCommands,
  OVERRIDDEN_COMMANDS,
  SERVER_COMMANDS,
} from "./commands/server-commands.ts";
import { WORKFLOW_COMMANDS } from "./commands/workflows.ts";
import { buildCommandSchema, searchCliCommands } from "./commands/workflows/cli-meta.ts";
import { completeWords } from "./commands/workflows/complete.ts";

let configDir: string;
let workDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-flatten-cfg-"));
  workDir = await mkdtemp(join(tmpdir(), "flamingo-flatten-work-"));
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
    failOnConnect?: boolean;
    fetchCatalog?: typeof globalThis.fetch;
    isInteractive?: boolean;
    confirm?: (prompt: string) => Promise<boolean>;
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
      auth: testAuth(opts.scopes ?? [...FLAMINGO_MCP_SCOPES, "connections:manage"]),
    }).connect(serverSide);
    return clientSide;
  });

  const code = await runCli(argv, {
    io: {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
      env: { FLAMINGO_CONFIG_DIR: configDir, FLAMINGO_DISCOVERY: opts.fetchCatalog ? "1" : "0" },
      cwd: workDir,
      isInteractive: opts.isInteractive,
      confirm: opts.confirm,
    },
    transport,
    fetchCatalog: opts.fetchCatalog,
  });

  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n"), transport };
}

describe("Wave 28: Flattened CLI action-dispatched commands", () => {
  it("contains zero `manage` paths, zero duplicate paths, and zero `--action` dispatch flags", () => {
    const paths = CLI_COMMANDS.map((c) => c.path.join(" "));
    expect(new Set(paths).size).toBe(paths.length);

    for (const cmd of CLI_COMMANDS) {
      expect(cmd.path, `command '${cmd.path.join(" ")}' must not contain 'manage'`).not.toContain("manage");
      expect(cmd.path.join(" ")).not.toBe("rules inspect");
    }

    // Only audit-log filter commands may expose an `--action` option.
    const allowedAuditActionCommands = new Set([
      "org inspect",
      "org audit",
      "database inspect",
      "database audit",
    ]);
    for (const cmd of CLI_COMMANDS) {
      const key = cmd.path.join(" ");
      if (allowedAuditActionCommands.has(key)) continue;
      expect(
        cmd.options?.action,
        `command '${key}' must not expose an --action dispatch option`,
      ).toBeUndefined();
    }
  });

  it("exposes every action of every action-dispatched MCP tool as a flat CLI subcommand", () => {
    const cliPathSet = new Set(CLI_COMMANDS.map((c) => c.path.join(" ")));
    const expectedActionTools: string[] = [];

    for (const spec of FLAMINGO_COMMANDS) {
      if (OVERRIDDEN_COMMANDS.has(spec.name)) continue;
      const schema = z.toJSONSchema(spec.input, { io: "input", unrepresentable: "any" }) as {
        properties?: Record<string, { enum?: unknown[] }>;
      };
      const props = schema.properties ?? {};
      // Skip section-dispatched commands whose `action` is an audit-log filter.
      if (Array.isArray(props.section?.enum) && props.section.enum.length > 0) continue;
      const actionEnum = props.action?.enum;
      if (!Array.isArray(actionEnum) || actionEnum.length === 0) continue;

      expectedActionTools.push(spec.name);
      const base = commandPath(spec.name);
      for (const actionVal of actionEnum) {
        if (typeof actionVal !== "string") continue;
        const slug = actionVal.replaceAll("_", "-");
        const flatPath =
          base.length === 2 && (base[1] === "manage" || base[1] === "inspect")
            ? `${base[0]} ${slug}`
            : `${base.join(" ")} ${slug}`;
        expect(
          cliPathSet.has(flatPath),
          `Expected flat CLI subcommand '${flatPath}' for ${spec.name}(action='${actionVal}')`,
        ).toBe(true);
      }
    }

    expect(expectedActionTools).toEqual([
      "org_manage",
      "teams_manage",
      "inbox_manage",
      "database_manage",
      "rules_inspect",
      "rules_manage",
      "pages_manage",
      "comments_manage",
      "browser_tabs",
      "apis_manage",
      "connections_manage",
      "bindings_manage",
      "view_edit",
      "sessions_manage",
    ]);
  });

  it("dispatches flat subcommands to the exact underlying MCP tool + bound action payload", async () => {
    const workspaceSetStarred = vi.fn<FlamingoBackend["workspaceSetStarred"]>(async (_auth, input) => ({
      databaseId: input.databaseId,
      starred: input.starred,
      starredAt: input.starred ? "2026-12-19T00:00:00Z" : null,
      lastOpenedAt: null,
      lastOpenedSurface: null,
      lastEditedAt: null,
      lastEditSummary: null,
      openCount: 0,
      lastSeenEventSeq: 0,
      muted: false,
      mutedAt: null,
      updatedAt: "2026-12-19T00:00:00Z",
    }));
    const starRes = await runTestCli(["inbox", "star", "--db", "db_1"], {
      backend: { workspaceSetStarred },
    });
    expect(starRes.code, starRes.stderr).toBe(0);
    expect(workspaceSetStarred).toHaveBeenCalledWith(expect.anything(), { databaseId: "db_1", starred: true });

    const sessionsManage = vi.fn<FlamingoBackend["sessionsManage"]>(async () => ({
      sessionId: "ses_1",
      status: "active",
    }));
    const sessRes = await runTestCli(["sessions", "create", "--db", "db_1", "--agent-id", "agt_1"], {
      backend: { sessionsManage },
    });
    expect(sessRes.code, sessRes.stderr).toBe(0);
    expect(sessionsManage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "create", databaseId: "db_1", agentId: "agt_1" }),
    );

    const browserTabs = vi.fn<FlamingoBackend["browserTabs"]>(async () => ({
      sessionId: "bs_1",
      activeTabIndex: 0,
      tabs: [{ index: 0, url: "https://example.test", title: "Home", mode: "saved", active: true }],
    }));
    const tabsRes = await runTestCli(["browser", "tabs", "list"], {
      backend: { browserTabs },
    });
    expect(tabsRes.code, tabsRes.stderr).toBe(0);
    expect(browserTabs).toHaveBeenCalledWith(expect.anything(), { action: "list" });

    const edit = vi.fn(async () => ({ active: true, ref: "e7" }));
    const viewEditRes = await runTestCli(["view", "edit", "start", "--db", "db_1", "--ref", "e7"], {
      backend: {
        views: (() => ({
          current: () => ({ edit }),
        })) as unknown as FlamingoBackend["views"],
      },
    });
    expect(viewEditRes.code, viewEditRes.stderr).toBe(0);
    expect(edit).toHaveBeenCalledWith(expect.objectContaining({ action: "start", ref: "e7" }));

    const connectionsManage = vi.fn<FlamingoBackend["connectionsManage"]>(async () => ({ ok: true }));
    const connRes = await runTestCli(
      ["connections", "rotate", "--name", "github", "--revision", "rev_1", "--force"],
      { backend: { connectionsManage } },
    );
    expect(connRes.code, connRes.stderr).toBe(0);
    expect(connectionsManage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "rotate", name: "github", revision: "rev_1" }),
    );
  });

  it("rejects `--action` flag and prevents `--input` from silently overriding a bound action", async () => {
    // `--action` is an unknown flag on expanded subcommands
    const flagRes = await runTestCli(
      ["connections", "rotate", "--action", "delete", "--name", "github", "--json-errors"],
      { failOnConnect: true },
    );
    expect(flagRes.code).toBe(1);
    expect(JSON.parse(flagRes.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { parseErrorCode: "ERR_PARSE_ARGS_UNKNOWN_OPTION" },
      },
    });

    // Conflicting `action` in `--input` fails cleanly with INVALID_QUERY
    const conflictRes = await runTestCli(
      ["connections", "test", "--input", '{"action":"delete","name":"github"}', "--json-errors"],
      { failOnConnect: true },
    );
    expect(conflictRes.code).toBe(1);
    expect(conflictRes.transport).not.toHaveBeenCalled();
    expect(JSON.parse(conflictRes.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: {
          command: "connections test",
          expectedAction: "test",
          receivedAction: "delete",
        },
      },
    });

    // Matching `action` in `--input` is accepted on --dry-run
    const matchingRes = await runTestCli(
      ["connections", "test", "--input", '{"action":"test","name":"github"}', "--dry-run"],
      { failOnConnect: true },
    );
    expect(matchingRes.code, matchingRes.stderr).toBe(0);
    expect(JSON.parse(matchingRes.stdout)).toMatchObject({
      command: "connections test",
      toolName: "connections_manage",
      dryRun: true,
      validated: true,
      input: { action: "test", name: "github" },
    });
  });

  it("scopes `--secret-stdin` strictly to `connections create` and `connections rotate`", () => {
    const createCmd = SERVER_COMMANDS.find((c) => c.path.join(" ") === "connections create")!;
    const rotateCmd = SERVER_COMMANDS.find((c) => c.path.join(" ") === "connections rotate")!;
    const grantCmd = SERVER_COMMANDS.find((c) => c.path.join(" ") === "connections grant")!;
    const deleteCmd = SERVER_COMMANDS.find((c) => c.path.join(" ") === "connections delete")!;

    expect(createCmd.options?.["secret-stdin"]).toBeDefined();
    expect(rotateCmd.options?.["secret-stdin"]).toBeDefined();
    expect(createCmd.options?.secret).toBeUndefined();
    expect(rotateCmd.options?.secret).toBeUndefined();

    expect(grantCmd.options?.["secret-stdin"]).toBeUndefined();
    expect(deleteCmd.options?.["secret-stdin"]).toBeUndefined();
    expect(grantCmd.options?.secret).toBeUndefined();
  });

  it("enforces destructive confirmation on every destructive expanded subcommand", async () => {
    const destructiveCases: Array<[string[], string]> = [
      [["connections", "delete", "--name", "gh", "--revision", "r1"], "connections delete"],
      [["connections", "rotate", "--name", "gh", "--revision", "r1"], "connections rotate"],
      [["connections", "revoke", "--name", "gh", "--revision", "r1", "--grant", "k1"], "connections revoke"],
      [["connections", "suspend", "--name", "gh", "--revision", "r1"], "connections suspend"],
      [["connections", "disconnect", "--name", "gh"], "connections disconnect"],
      [["connections", "disconnect-here", "--name", "gh", "--db", "db_1", "--api", "gh"], "connections disconnect-here"],
      [["database", "folder-delete", "--folder-id", "fld_1"], "database folder-delete"],
      [["rules", "apply", "--db", "db_1", "--bundle", '{"rules":""}'], "rules apply"],
      [["rules", "set-roles", "--db", "db_1", "--principal-id", "u1", "--roles", '["editor"]'], "rules set-roles"],
      [["sessions", "close", "--db", "db_1", "--session-id", "ses_1"], "sessions close"],
      [["browser", "tabs", "close"], "browser tabs close"],
      [["view", "edit", "cancel", "--db", "db_1"], "view edit cancel"],
      [["bindings", "remove", "--db", "db_1", "--name", "TASKS"], "bindings remove"],
    ];

    for (const [argv, expectedLabel] of destructiveCases) {
      const res = await runTestCli([...argv, "--json-errors"], { failOnConnect: true });
      expect(res.code, `expected '${expectedLabel}' to require --force`).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stderr)).toMatchObject({
        error: {
          code: "INVALID_QUERY",
          details: { command: expectedLabel, destructive: true },
        },
      });
    }
  });

  it("prints multi-word group help for `browser tabs`, `view edit`, and `org theme`", async () => {
    for (const [argv, expectedItems] of [
      [["browser", "tabs"], ["browser tabs list", "browser tabs new", "browser tabs select", "browser tabs close"]],
      [["browser", "tabs", "--help"], ["browser tabs list", "browser tabs close"]],
      [["view", "edit"], ["view edit start", "view edit set", "view edit append", "view edit finish", "view edit cancel"]],
      [["view", "edit", "--help"], ["view edit start", "view edit cancel"]],
      [["org", "theme"], ["org theme push", "org theme pull"]],
    ] as const) {
      const res = await runTestCli([...argv], { failOnConnect: true });
      expect(res.code, `argv=${argv.join(" ")} stderr=${res.stderr}`).toBe(0);
      expect(res.stdout).toContain(`Commands in 'npx @semistrict/flamingo ${argv.filter((a) => a !== "--help").join(" ")}':`);
      for (const item of expectedItems) {
        expect(res.stdout).toContain(item);
      }
    }
  });

  it("expands discovered action-dispatched tools and deduplicates against workflows", () => {
    const discovered = discoveredSubcommands(
      [
        {
          name: "database_manage",
          title: "Manage Databases",
          description: "Manage DBs",
          requiredScopes: ["db:manage"],
          inputSchema: {
            type: "object",
            properties: {
              action: { enum: ["create", "folder_create", "archive_all"] },
              name: { type: "string" },
            },
          },
        },
        {
          name: "widgets_batch",
          title: "Widget Batch",
          description: "Batch widget actions",
          requiredScopes: ["data:write"],
          inputSchema: {
            type: "object",
            properties: {
              action: { enum: ["run_now", "dry_check"] },
              limit: { type: "number" },
            },
          },
        },
      ],
      WORKFLOW_COMMANDS,
      GLOBAL_OPTIONS,
    );

    const paths = discovered.map((c) => c.path.join(" "));
    // `database create` is skipped because WORKFLOW_COMMANDS already defines it.
    expect(paths).not.toContain("database create");
    expect(paths).not.toContain("database manage");
    expect(paths).toContain("database folder-create");
    expect(paths).toContain("database archive-all");
    expect(paths).toContain("widgets batch run-now");
    expect(paths).toContain("widgets batch dry-check");

    for (const cmd of discovered) {
      expect(cmd.options?.action).toBeUndefined();
    }

    const merged = mergeCliCommands(WORKFLOW_COMMANDS, discovered);
    const mergedPaths = merged.map((c) => c.path.join(" "));
    expect(new Set(mergedPaths).size).toBe(mergedPaths.length);
  });

  it("supports schema, search, and completion for flattened subcommands and exact MCP tool names", () => {
    const tabListSchema = buildCommandSchema(["browser", "tabs", "list"]);
    expect(tabListSchema).toMatchObject({
      command: "browser tabs list",
      kind: "server",
      mcpTool: "browser_tabs",
      fixedAction: "list",
    });
    expect(tabListSchema.options.map((o) => o.name)).not.toContain("action");
    expect((tabListSchema.inputSchema?.properties as Record<string, unknown>)?.action).toMatchObject({
      type: "string",
      const: "list",
    });

    const fullConnSchema = buildCommandSchema(["connections_manage"]);
    expect(fullConnSchema).toMatchObject({
      kind: "server",
      mcpTool: "connections_manage",
    });
    expect((fullConnSchema.inputSchema?.properties as { action?: { enum?: string[] } })?.action?.enum).toContain("rotate");

    const folderSearch = searchCliCommands("folder create", CLI_COMMANDS, 5);
    expect(folderSearch.map((r) => r.command)).toContain("database folder-create");

    expect(completeWords(["connections", ""], CLI_COMMANDS, GLOBAL_OPTIONS)).toEqual([
      "catalog",
      "connect",
      "create",
      "delete",
      "disconnect",
      "disconnect-here",
      "discover",
      "get",
      "grant",
      "inspect",
      "list",
      "maintainers",
      "resume",
      "revoke",
      "rotate",
      "suspend",
      "test",
    ]);
    expect(completeWords(["browser", "tabs", ""], CLI_COMMANDS, GLOBAL_OPTIONS)).toEqual([
      "close",
      "list",
      "new",
      "select",
    ]);
    expect(completeWords(["view", "edit", ""], CLI_COMMANDS, GLOBAL_OPTIONS)).toEqual([
      "append",
      "cancel",
      "finish",
      "set",
      "start",
    ]);
  });

  it("emits flattened CLI command names in local validation error hints", async () => {
    const res = await runTestCli(["database", "folder-create"], {
      backend: {},
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("INVALID_QUERY:");
    expect(res.stderr).toContain("npx @semistrict/flamingo database folder-create --help");
    expect(res.stderr).not.toContain("database manage");
  });
});
