import { describe, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { FlamingoError, type AuthContext } from "@flamingo/protocol";
import type { FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer, type CreateFlamingoMcpOptions } from "./index.ts";

async function connect(options: CreateFlamingoMcpOptions): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createFlamingoMcpServer(options).connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

const toolNames = async (auth: AuthContext) =>
  (await (await connect({ backend: stubBackend({}), auth })).listTools()).tools.map((t) => t.name);

describe("@flamingo/mcp", () => {
  it("lists only the tools the credential's scopes permit", async () => {
    const all = await toolNames(testAuth(["*"]));
    expect(all).toEqual([
      "org_inspect",
      "org_manage",
      "teams_manage",
      "inbox_read",
      "inbox_manage",
      "database_inspect",
      "database_manage",
      "rules_inspect",
      "rules_manage",
      "records_get",
      "records_query",
      "records_watch",
      "records_mutate",
      "logs_read",
      "assets_read",
      "assets_write",
      "pages_manage",
      "comments_manage",
      "pages_preview",
      "browser_navigate",
      "browser_navigate_back",
      "browser_navigate_forward",
      "browser_reload",
      "browser_snapshot",
      "browser_click",
      "browser_hover",
      "browser_drag",
      "browser_type",
      "browser_fill_form",
      "browser_select_option",
      "browser_press_key",
      "browser_mouse_move_xy",
      "browser_mouse_click_xy",
      "browser_mouse_drag_xy",
      "browser_take_screenshot",
      "browser_console_messages",
      "browser_network_requests",
      "browser_evaluate",
      "browser_wait_for",
      "browser_handle_dialog",
      "browser_file_upload",
      "browser_resize",
      "browser_tabs",
      "browser_set_role",
      "browser_close",
      "connections_catalog",
      "apis_manage",
      "connections_connect",
      "apis_fetch",
      "code_execute",
      "code_describe",
      "bindings_manage",
      "session_start",
      "session_status",
      "session_ls",
      "session_end",
      "view_open",
      "view_ls",
      "view_read",
      "view_snapshot",
      "view_click",
      "view_eval",
      "view_edit",
      "view_point",
      "sessions_manage",
      "docs_get",
    ]);

    const manager = await toolNames(testAuth(["connections:manage"]));
    expect(manager).toEqual(["connections_inspect", "connections_manage", "docs_get"]);
    const dbManager = await toolNames(testAuth(["db:manage"]));
    expect(dbManager).toEqual([
      "database_manage",
      "apis_manage",
      "bindings_manage",
      "docs_get",
    ]);

    const memberOrg = await toolNames(testAuth(["org:read", "data:read"]));
    expect(memberOrg).toContain("org_inspect");
    expect(memberOrg).toContain("inbox_read");
    expect(memberOrg).toContain("inbox_manage");
    expect(memberOrg).toContain("database_inspect");
    expect(memberOrg).not.toContain("org_manage");
    expect(memberOrg).not.toContain("teams_manage");
    expect(await toolNames(testAuth(["org:manage"]))).toContain("teams_manage");
    expect(memberOrg).not.toContain("database_manage");

    const readOnly = await toolNames(testAuth(["data:read"]));
    expect(readOnly).toEqual([
      "records_get",
      "records_query",
      "records_watch",
      "logs_read",
      "assets_read",
      "pages_manage",
      "comments_manage",
      "pages_preview",
      "browser_navigate",
      "browser_navigate_back",
      "browser_navigate_forward",
      "browser_reload",
      "browser_snapshot",
      "browser_click",
      "browser_hover",
      "browser_drag",
      "browser_type",
      "browser_fill_form",
      "browser_select_option",
      "browser_press_key",
      "browser_mouse_move_xy",
      "browser_mouse_click_xy",
      "browser_mouse_drag_xy",
      "browser_take_screenshot",
      "browser_console_messages",
      "browser_network_requests",
      "browser_evaluate",
      "browser_wait_for",
      "browser_handle_dialog",
      "browser_file_upload",
      "browser_resize",
      "browser_tabs",
      "browser_set_role",
      "browser_close",
      "apis_manage",
      "code_execute",
      "code_describe",
      "bindings_manage",
      "docs_get",
    ]);

    expect(await toolNames(testAuth(["assets:write"]))).toEqual(["assets_write", "docs_get"]);
    expect(await toolNames(testAuth(["data:write"]))).toContain("pages_manage");
    expect(await toolNames(testAuth(["data:write"]))).toContain("comments_manage");
  });

  it("advertises CLI pull/sync workflow, hosted-page theme CSS variables, and pages_preview in server instructions", async () => {
    const client = await connect({ backend: stubBackend({}), auth: testAuth(["org:read"]) });
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("flamingo pull");
    expect(instructions).toContain("flamingo sync");
    expect(instructions).toContain("pages push");
    expect(instructions).toContain("--background");
    expect(instructions).toContain("transparent");
    expect(instructions).toContain("16px");
    expect(instructions).toContain("height: 100%");
    expect(instructions).toContain("org_inspect");
    expect(instructions).toContain("pages_preview");
  });

  it("runs a tool's command with defaults applied and meters the call", async () => {
    const recordsQuery = vi.fn<FlamingoBackend["recordsQuery"]>(async () => ({
      records: [],
      nextCursor: null,
      ops: { read: 1, write: 0, delete: 0, quotaRemaining: 99 },
    }));
    const recordToolCall = vi.fn(async () => {});
    const auth = testAuth();
    const client = await connect({ backend: stubBackend({ recordsQuery }), auth, recordToolCall });

    const result = await client.callTool({
      name: "records_query",
      arguments: { databaseId: "db_1", collection: "tasks" },
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ nextCursor: null });
    expect(recordsQuery).toHaveBeenCalledWith(auth, {
      databaseId: "db_1",
      query: { collection: "tasks", collectionGroup: false, recursive: false, limit: 25, explain: false },
    });
    expect(recordToolCall).toHaveBeenCalledWith(auth, "records_query", "db_1");
  });

  it("delivers a validated team membership change to the organization backend", async () => {
    const addMember = vi.fn<ReturnType<FlamingoBackend["team"]>["addMember"]>(async (userId, role) => ({
      userId, role, addedAt: "2026-01-01T00:00:00.000Z",
    }));
    const team = vi.fn<FlamingoBackend["team"]>(() => ({
      get: vi.fn(), update: vi.fn(), delete: vi.fn(), removeMember: vi.fn(), setMemberRole: vi.fn(), addMember,
    }));
    const auth = testAuth(["org:manage"]);
    const client = await connect({ auth, backend: stubBackend({ assertOrgAdmin: async () => {}, team }) });
    const change = { teamId: "tm_1", userId: "usr_1", role: "lead" };
    const result = await client.callTool({ name: "teams_manage", arguments: { action: "add_member", ...change } });
    expect(result.isError).not.toBe(true);
    expect(team).toHaveBeenCalledWith(auth, change.teamId);
    expect(addMember).toHaveBeenCalledWith(change.userId, change.role);
  });

  it("returns failures as the canonical error envelope", async () => {
    const client = await connect({
      backend: stubBackend({
        rulesGet: async () => {
          throw new FlamingoError("NOT_FOUND", "No database 'db_x'.");
        },
      }),
      auth: testAuth(),
    });

    const result = await client.callTool({ name: "rules_inspect", arguments: { databaseId: "db_x" } });

    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      error: { code: "NOT_FOUND", message: "No database 'db_x'." },
    });
  });

  it("checks the caller's role before its arguments, reports invalid arguments as the canonical error envelope, and meters every call", async () => {
    const orgThemeSet = vi.fn<FlamingoBackend["orgThemeSet"]>();
    const recordToolCall = vi.fn(async () => {});
    const call = async (admin: boolean) => {
      const client = await connect({
        backend: stubBackend({
          orgThemeSet,
          assertOrgAdmin: async () => {
            if (!admin) throw new FlamingoError("FORBIDDEN_SCOPE", "Only organization admins can manage organization settings.");
          },
        }),
        auth: testAuth(),
        recordToolCall,
      });
      const result = await client.callTool({
        name: "org_manage",
        arguments: {
          action: "set_theme",
        },
      });
      return { isError: result.isError, body: JSON.parse((result.content as Array<{ text: string }>)[0]!.text) };
    };

    expect(await call(false)).toMatchObject({ isError: true, body: { error: { code: "FORBIDDEN_SCOPE" } } });
    expect(await call(true)).toMatchObject({
      isError: true,
      body: { error: { code: "INVALID_QUERY", message: expect.stringContaining("Provide 'theme'"), hint: expect.any(String) } },
    });
    expect(orgThemeSet).not.toHaveBeenCalled();
    // Every /mcp invocation counts, refused ones too (attributed to no database: none was validated).
    expect(recordToolCall.mock.calls).toEqual([
      [testAuth(), "org_manage", undefined],
      [testAuth(), "org_manage", undefined],
    ]);
  });

  it("returns pages_preview as a JSON metadata text block plus an MCP image content block", async () => {
    const pngBase64 = btoa("\x89PNG\r\n\x1a\n");
    const pagesPreview = vi.fn<FlamingoBackend["pagesPreview"]>(async () => ({
      screenshotBase64: pngBase64,
      mimeType: "image/png",
      device: "desktop",
      width: 728,
      height: 420,
      contentHeight: 420,
      deviceScaleFactor: 1,
      isMobile: false,
      hasTouch: false,
      title: "Team Board",
      route: "/",
      siteUrl: "https://flamingo.test/sites/tnt_1/db_1/",
      status: 200,
      colorScheme: "dark",
      as: "caller",
      console: [{ type: "log", text: "booted" }],
      pageErrors: [],
      failedRequests: [],
    }));
    const client = await connect({ backend: stubBackend({ pagesPreview }), auth: testAuth(["data:read"]) });

    const result = await client.callTool({
      name: "pages_preview",
      arguments: { databaseId: "db_1", width: 728, colorScheme: "dark" },
    });

    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    expect(content).toHaveLength(2);
    expect(content[0]!.type).toBe("text");
    const meta = JSON.parse(content[0]!.text!) as Record<string, unknown>;
    expect(meta).toMatchObject({
      width: 728,
      height: 420,
      contentHeight: 420,
      title: "Team Board",
      colorScheme: "dark",
      console: [{ type: "log", text: "booted" }],
    });
    expect(meta).not.toHaveProperty("screenshotBase64");
    expect(content[1]).toEqual({ type: "image", data: pngBase64, mimeType: "image/png" });

    // Neither databaseId nor html -> canonical INVALID_QUERY error
    const missing = await client.callTool({ name: "pages_preview", arguments: {} });
    expect(missing.isError).toBe(true);
    expect(JSON.parse((missing.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      error: { code: "INVALID_QUERY" },
    });

    // route without databaseId -> canonical INVALID_QUERY error
    const routeOnly = await client.callTool({ name: "pages_preview", arguments: { route: "/tasks" } });
    expect(routeOnly.isError).toBe(true);
    expect(JSON.parse((routeOnly.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      error: { code: "INVALID_QUERY" },
    });
  });

  it("exposes Playwright-style browser_take_screenshot as metadata JSON plus an MCP image block", async () => {
    const pngBase64 = btoa("\x89PNG\r\n\x1a\n");
    const browserTakeScreenshot = vi.fn<FlamingoBackend["browserTakeScreenshot"]>(async () => ({
      sessionId: "ses_1",
      screenshotBase64: pngBase64,
      mimeType: "image/png",
      width: 1280,
      height: 800,
      url: "https://flamingo.test/sites/tnt_1/db_1/",
      title: "App",
    }));
    const client = await connect({
      backend: stubBackend({ browserTakeScreenshot }),
      auth: testAuth(["data:read"]),
    });

    const result = await client.callTool({
      name: "browser_take_screenshot",
      arguments: { raw: true },
    });

    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    expect(content).toHaveLength(2);
    expect(JSON.parse(content[0]!.text!)).toMatchObject({
      sessionId: "ses_1",
      width: 1280,
      height: 800,
      title: "App",
    });
    expect(content[1]).toEqual({ type: "image", data: pngBase64, mimeType: "image/png" });
  });

  it("nudges agents to call pages_preview when mutating or editing flamingo:pages", async () => {
    const client = await connect({
      backend: stubBackend({
        recordsMutate: async () => ({ results: [{ op: "create" }] }),
        assetsEdit: async () => ({ version: 2, replacements: 1 }),
      }),
      auth: testAuth(["*"]),
    });

    const pageWrite = await client.callTool({
      name: "records_mutate",
      arguments: {
        databaseId: "db_1",
        operations: [
          {
            op: "create",
            collection: "flamingo:pages",
            data: { route: "/dashboard", contentType: "text/html; charset=utf-8", body: "<h1>Hi</h1>" },
          },
        ],
      },
    });
    expect(JSON.parse((pageWrite.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      next: expect.stringContaining('pages_preview({ databaseId: "db_1", route: "/dashboard" })'),
    });

    const regularWrite = await client.callTool({
      name: "records_mutate",
      arguments: {
        databaseId: "db_1",
        operations: [{ op: "create", collection: "tasks", data: { title: "Ship" } }],
      },
    });
    expect(JSON.parse((regularWrite.content as Array<{ text: string }>)[0]!.text)).not.toHaveProperty("next");

    const pageAssetEdit = await client.callTool({
      name: "assets_write",
      arguments: {
        databaseId: "db_1",
        action: "edit",
        path: "flamingo:pages/pg_1",
        edits: [{ target: "a", replacement: "b" }],
      },
    });
    expect(JSON.parse((pageAssetEdit.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      next: expect.stringContaining('pages_preview({ databaseId: "db_1", route: "/" })'),
    });
  });
});
