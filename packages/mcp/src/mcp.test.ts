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
    expect(all).toContain("records_mutate");
    expect(all).toContain("assets_edit");
    expect(all).toContain("org_theme_get");
    expect(all).toContain("org_theme_set");

    const memberOrg = await toolNames(testAuth(["org:read", "data:read"]));
    expect(memberOrg).toContain("org_theme_get");
    expect(memberOrg).not.toContain("org_theme_set");

    const readOnly = await toolNames(testAuth(["data:read"]));
    expect(readOnly).toEqual(["records_query", "records_watch", "assets_read_text", "apis_list", "pages_preview", "docs_get"]);

    // assets_edit needs both assets:write and data:write.
    expect(await toolNames(testAuth(["assets:write"]))).toEqual(["assets_upload", "docs_get"]);
  });

  it("advertises hosted-page theme CSS variables in server instructions", async () => {
    const client = await connect({ backend: stubBackend({}), auth: testAuth(["org:read"]) });
    expect(client.getInstructions()).toContain("--background");
    expect(client.getInstructions()).toContain("org_theme_get");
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

  it("returns failures as the canonical error envelope", async () => {
    const client = await connect({
      backend: stubBackend({
        rulesGet: async () => {
          throw new FlamingoError("NOT_FOUND", "No database 'db_x'.");
        },
      }),
      auth: testAuth(),
    });

    const result = await client.callTool({ name: "rules_get", arguments: { databaseId: "db_x" } });

    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      error: { code: "NOT_FOUND", message: "No database 'db_x'." },
    });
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
});
