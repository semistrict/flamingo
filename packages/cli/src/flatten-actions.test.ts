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
import { connectFlamingo } from "./connection.ts";
import { EMBEDDED_DOCS } from "./docs.ts";
import {
  ACTION_ALLOWED_FIELDS,
  ACTION_SUMMARIES,
  cliHelpCommandFor,
  commandPath,
  discoveredSubcommands,
  mergeCliCommands,
  OVERRIDDEN_COMMANDS,
  SERVER_COMMANDS,
  SHADOWED_ACTION_ALIASES,
  SHADOWED_ACTIONS,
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

  it("exposes every action of every action-dispatched MCP tool via a flat subcommand or curated workflow alias", () => {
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
        const actionKey = `${spec.name}:${actionVal}`;
        const slug = actionVal.replaceAll("_", "-");
        const flatPath =
          base.length === 2 && (base[1] === "manage" || base[1] === "inspect")
            ? `${base[0]} ${slug}`
            : `${base.join(" ")} ${slug}`;
        if (SHADOWED_ACTIONS.has(actionKey)) {
          const aliasPath = SHADOWED_ACTION_ALIASES[actionKey]!;
          expect(
            cliPathSet.has(aliasPath),
            `Expected curated workflow alias '${aliasPath}' for shadowed ${actionKey}`,
          ).toBe(true);
          expect(
            cliPathSet.has(flatPath),
            `Shadowed ${actionKey} must not also expose duplicate sibling '${flatPath}'`,
          ).toBe(false);
        } else {
          expect(
            cliPathSet.has(flatPath),
            `Expected flat CLI subcommand '${flatPath}' for ${spec.name}(action='${actionVal}')`,
          ).toBe(true);
        }
      }
    }

    // Shadowed duplicate commands & overridden `inbox read` must not appear as duplicate siblings.
    for (const removed of ["inbox read", "comments create", "bindings remove", "rules get", "rules roles", "rules set-roles"]) {
      expect(cliPathSet.has(removed), `duplicate sibling '${removed}' must be suppressed`).toBe(false);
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

  it("curates ACTION_SUMMARIES and ACTION_ALLOWED_FIELDS for every bundled expanded action with valid schema keys", () => {
    for (const spec of FLAMINGO_COMMANDS) {
      if (OVERRIDDEN_COMMANDS.has(spec.name)) continue;
      const schema = z.toJSONSchema(spec.input, { io: "input", unrepresentable: "any" }) as {
        properties?: Record<string, { enum?: unknown[] }>;
      };
      const props = schema.properties ?? {};
      if (Array.isArray(props.section?.enum) && props.section.enum.length > 0) continue;
      const actionEnum = props.action?.enum;
      if (!Array.isArray(actionEnum) || actionEnum.length === 0) continue;

      const validPropNames = new Set(Object.keys(props));
      for (const actionVal of actionEnum) {
        if (typeof actionVal !== "string") continue;
        const key = `${spec.name}:${actionVal}`;
        const allowed = ACTION_ALLOWED_FIELDS[key];
        expect(allowed, `Missing ACTION_ALLOWED_FIELDS entry for '${key}'`).toBeDefined();
        for (const field of allowed!) {
          expect(
            validPropNames.has(field),
            `ACTION_ALLOWED_FIELDS['${key}'] references unknown schema field '${field}'`,
          ).toBe(true);
          expect(field, `ACTION_ALLOWED_FIELDS['${key}'] must not include bound 'action'`).not.toBe("action");
        }
        if (!SHADOWED_ACTIONS.has(key)) {
          expect(ACTION_SUMMARIES[key], `Missing curated ACTION_SUMMARIES entry for '${key}'`).toBeTruthy();
        }
      }
    }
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
      [["sessions", "close", "--db", "db_1", "--session-id", "ses_1"], "sessions close"],
      [["browser", "tabs", "close"], "browser tabs close"],
      [["view", "edit", "cancel", "--db", "db_1"], "view edit cancel"],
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

  it("scopes CLI options and schema properties per action without breaking --input JSON", async () => {
    const connTestHelp = await runTestCli(["connections", "test", "--help"], { failOnConnect: true });
    expect(connTestHelp.code, connTestHelp.stderr).toBe(0);
    expect(connTestHelp.stdout).toContain("--name");
    expect(connTestHelp.stdout).toContain("--revision");
    expect(connTestHelp.stdout).toContain("--input");
    for (const forbidden of ["--registration", "--issuer", "--preset", "--auth-mode", "--client-id", "--members", "--grant", "--database-id", "--secret-stdin"]) {
      expect(connTestHelp.stdout, `connections test --help must not show ${forbidden}`).not.toContain(forbidden);
    }

    const folderCreateHelp = await runTestCli(["database", "folder-create", "--help"], { failOnConnect: true });
    expect(folderCreateHelp.code, folderCreateHelp.stderr).toBe(0);
    expect(folderCreateHelp.stdout).toContain("--name");
    expect(folderCreateHelp.stdout).toContain("--input");
    for (const forbidden of ["--slug", "--template", "--checkpoint-id", "--folder-id", "--database-id", "--database-ids", "--confirm-database-id", "--label"]) {
      expect(folderCreateHelp.stdout, `database folder-create --help must not show ${forbidden}`).not.toContain(forbidden);
    }

    const connTestSchema = buildCommandSchema(["connections", "test"]);
    expect(connTestSchema.options.map((o) => o.name).sort()).toEqual(["input", "name", "revision"]);
    const connTestProps = Object.keys((connTestSchema.inputSchema?.properties ?? {}) as Record<string, unknown>).sort();
    expect(connTestProps).toEqual(["action", "name", "revision"]);

    const folderCreateSchema = buildCommandSchema(["database", "folder-create"]);
    expect(folderCreateSchema.options.map((o) => o.name).sort()).toEqual(["input", "name"]);
    const folderCreateProps = Object.keys((folderCreateSchema.inputSchema?.properties ?? {}) as Record<string, unknown>).sort();
    expect(folderCreateProps).toEqual(["action", "name"]);

    const browserTabsListSchema = buildCommandSchema(["browser", "tabs", "list"]);
    expect(browserTabsListSchema.options.map((o) => o.name).sort()).toEqual(["input", "session-id"]);
    expect(Object.keys((browserTabsListSchema.inputSchema?.properties ?? {}) as Record<string, unknown>).sort()).toEqual([
      "action",
      "sessionId",
    ]);

    // Sibling-action flags are rejected at parse time on scoped subcommands
    const badFlag = await runTestCli(
      ["connections", "test", "--name", "github", "--issuer", "https://example.test", "--json-errors"],
      { failOnConnect: true },
    );
    expect(badFlag.code).toBe(1);
    expect(JSON.parse(badFlag.stderr)).toMatchObject({
      error: { code: "INVALID_QUERY", details: { parseErrorCode: "ERR_PARSE_ARGS_UNKNOWN_OPTION" } },
    });

    // --input JSON still works end-to-end on scoped subcommands
    const dryRunJson = await runTestCli(
      ["database", "folder-create", "--input", '{"name":"Production"}', "--dry-run"],
      { failOnConnect: true },
    );
    expect(dryRunJson.code, dryRunJson.stderr).toBe(0);
    expect(JSON.parse(dryRunJson.stdout)).toMatchObject({
      command: "database folder-create",
      toolName: "database_manage",
      input: { action: "folder_create", name: "Production" },
    });
  });

  it("uses flattened hints on missing database errors and schema fallback in cliHelpCommandFor / connectFlamingo", async () => {
    const missingDb = await runTestCli(["records", "query", "--collection", "tasks", "--db", "nonexistent"], {
      backend: {
        orgOverview: async () => ({
          orgId: "org_1",
          name: "Acme",
          plan: "pro",
          databases: [],
          folders: [],
          agents: [],
          oidcProviders: [],
          quota: {
            opsLimit: 1000,
            opsUsed: 0,
            opsRemaining: 1000,
            storageBytesUsed: 0,
            storageBytesLimit: 1000,
            resetsAt: "2027-01-01T00:00:00Z",
          },
        }),
      },
    });
    expect(missingDb.code).toBe(1);
    expect(missingDb.stderr).toContain("npx @semistrict/flamingo database create <name>");
    expect(missingDb.stderr).not.toContain("database manage");

    // cliHelpCommandFor returns `schema <toolName>` when action is missing/invalid for flattened tools
    expect(cliHelpCommandFor("database_manage", {})).toBe("schema database_manage");
    expect(cliHelpCommandFor("connections_manage", { action: "nonexistent" })).toBe("schema connections_manage");
    expect(cliHelpCommandFor("rules_inspect", {})).toBe("schema rules_inspect");
    expect(cliHelpCommandFor("rules_inspect", { action: "roles" })).toBe("roles list");
    expect(cliHelpCommandFor("rules_manage", { action: "set_roles" })).toBe("roles set");
    expect(cliHelpCommandFor("inbox_read", {})).toBe("inbox list");
    expect(cliHelpCommandFor("inbox_read", { mode: "watch" })).toBe("inbox watch");
    expect(cliHelpCommandFor("records_get", {})).toBe("records get");

    // Standalone connectFlamingo works without importing server-commands.ts and respects injected helpCommandFor
    const [clientA, serverA] = InMemoryTransport.createLinkedPair();
    await createFlamingoMcpServer({ backend: stubBackend({}), auth: testAuth([...FLAMINGO_MCP_SCOPES]) }).connect(serverA);
    const defaultConn = await connectFlamingo(clientA);
    await expect(
      defaultConn.call("database_manage", {} as never),
    ).rejects.toMatchObject({
      code: "INVALID_QUERY",
      hint: "See 'npx @semistrict/flamingo database manage --help'.",
    });
    await defaultConn.close();

    const [clientB, serverB] = InMemoryTransport.createLinkedPair();
    await createFlamingoMcpServer({ backend: stubBackend({}), auth: testAuth([...FLAMINGO_MCP_SCOPES]) }).connect(serverB);
    const injectedConn = await connectFlamingo(clientB, { helpCommandFor: cliHelpCommandFor });
    await expect(
      injectedConn.call("database_manage", {} as never),
    ).rejects.toMatchObject({
      code: "INVALID_QUERY",
      hint: "See 'npx @semistrict/flamingo schema database_manage'.",
    });
    await injectedConn.close();
  });

  it("skips collisions in discoveredSubcommands (first-wins) and enforces the same workflow rule as mergeCliCommands", () => {
    const discovered = discoveredSubcommands(
      [
        {
          name: "alpha_manage",
          title: "First Alpha",
          description: "First tool",
          requiredScopes: ["data:read"],
          inputSchema: { type: "object", properties: { action: { enum: ["sync"] }, firstOnly: { type: "string" } } },
        },
        {
          name: "alpha_sync",
          title: "Second Alpha",
          description: "Colliding second tool",
          requiredScopes: ["data:read"],
          inputSchema: { type: "object", properties: { secondOnly: { type: "string" } } },
        },
        {
          name: "login_extra",
          title: "Blocked by 1-word login workflow",
          description: "Shadowed by login",
          requiredScopes: ["org:read"],
          inputSchema: { type: "object", properties: {} },
        },
      ],
      WORKFLOW_COMMANDS,
      GLOBAL_OPTIONS,
    );

    const alphaSync = discovered.find((c) => c.path.join(" ") === "alpha sync");
    expect(alphaSync).toBeDefined();
    expect(alphaSync?.toolName).toBe("alpha_manage");
    expect(alphaSync?.options?.["first-only"]).toBeDefined();
    expect(alphaSync?.options?.["second-only"]).toBeUndefined();
    expect(discovered.map((c) => c.path.join(" "))).not.toContain("login extra");

    // mergeCliCommands also rejects a server command shadowed by a 1-word workflow prefix
    const merged = mergeCliCommands(WORKFLOW_COMMANDS, [
      { path: ["login", "extra"], summary: "Blocked", async run() {} },
    ]);
    expect(merged.map((c) => c.path.join(" "))).not.toContain("login extra");
  });

  it("keeps embedded CLI docs free of stale manage / rules inspect CLI invocations", () => {
    const stalePattern =
      /\b(?:flamingo\s+[a-z-]+\s+manage\b|(?:database|connections|rules|pages|comments|bindings|apis|teams|inbox|sessions|org)\s+manage\b|rules\s+inspect\b)/i;

    for (const doc of EMBEDDED_DOCS) {
      const match = stalePattern.exec(doc.markdown);
      expect(
        match,
        `Embedded doc '${doc.slug}' still contains stale CLI invocation: '${match?.[0] ?? ""}'`,
      ).toBeNull();
    }
  });
});
