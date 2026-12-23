import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import {
  FlamingoError,
  type LogEntry,
  type OrgOverview,
  type PagePreviewResult,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { formatErrorDetails, runCli } from "./cli.ts";
import { pageIdForRoute } from "./pages.ts";
import pkg from "../package.json" with { type: "json" };

let workDir: string;
let configDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "flamingo-sites-check-"));
  configDir = join(workDir, "config");
  await mkdir(configDir, { recursive: true });
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function flamingo(
  argv: string[],
  backend: Partial<FlamingoBackend> = {},
  scopes?: string[],
  opts?: { env?: Record<string, string | undefined> },
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    io: {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
      env: { FLAMINGO_CONFIG_DIR: configDir, FLAMINGO_URL: "http://127.0.0.1:8787", FLAMINGO_DISCOVERY: "0", ...opts?.env },
      cwd: workDir,
    },
    transport: async () => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await createFlamingoMcpServer({ backend: stubBackend(backend), auth: testAuth(scopes) }).connect(serverSide);
      return clientSide;
    },
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

const emptyPage: QueryResponse = {
  records: [],
  nextCursor: null,
  ops: { read: 0, write: 0, delete: 0, quotaRemaining: 100 },
};

function makeRecord(path: string, data: Record<string, unknown>, version = 1): RecordEnvelope {
  const parts = path.split("/");
  const id = parts.pop()!;
  const collection = parts.join("/");
  return {
    id,
    path,
    collection,
    version,
    data,
    ownerId: null,
    sessionId: null,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
    createdBy: null,
    updatedBy: null,
  };
}

function makePreview(overrides: Partial<PagePreviewResult> = {}): PagePreviewResult {
  return {
    screenshotBase64: Buffer.from("png").toString("base64"),
    mimeType: "image/png",
    device: "desktop",
    width: 1280,
    height: 800,
    contentHeight: 800,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    title: "App",
    route: "/",
    status: 200,
    colorScheme: "dark",
    console: [],
    pageErrors: [],
    failedRequests: [],
    ...overrides,
  };
}

function makeOverview(databases: OrgOverview["databases"]): OrgOverview {
  return {
    orgId: "org_test",
    name: "Test Org",
    plan: "pro",
    databases,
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
}

describe("flamingo sites check / pages check", () => {
  it("passes (exit 0) for a healthy single database with --db and supports the pages check alias", async () => {
    const pagesPreview = vi.fn<FlamingoBackend["pagesPreview"]>(async () =>
      makePreview({
        siteUrl: "http://127.0.0.1:8787/sites/org_test/db_app/",
        console: [{ type: "log", text: "booted ok" }],
      }),
    );
    const logsQuery = vi.fn<FlamingoBackend["logsQuery"]>(async () => ({
      entries: [],
      nextBeforeSeq: null,
      lastSeq: 4,
    }));
    const orgOverview = vi.fn<FlamingoBackend["orgOverview"]>(async () =>
      makeOverview([
        { id: "db_app", orgId: "org_test", name: "Customer Portal", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: "/" },
      ]),
    );

    for (const cmd of [["sites", "check"], ["pages", "check"]]) {
      const res = await flamingo([...cmd, "--db", "db_app", "--route", "/dashboard", "--device", "mobile", "--color-scheme", "light"], {
        orgOverview,
        pagesPreview,
        logsQuery,
      });
      expect(res.code, res.stderr).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({
        ok: true,
        checked: 1,
        failures: [],
      });
    }

    expect(pagesPreview).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        databaseId: "db_app",
        route: "/dashboard",
        device: "mobile",
        colorScheme: "light",
      }),
    );
    expect(logsQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        databaseId: "db_app",
        minLevel: "error",
        limit: 20,
      }),
    );
  });

  it("checks all databases with hosted pages under --all, skips non-site DBs, and exits 1 with structured failures", async () => {
    const logError: LogEntry = {
      seq: 19,
      ts: "2026-12-18T05:00:00.000Z",
      level: "error",
      source: "page",
      message: "Uncaught TypeError: Cannot read properties of null",
      code: null,
      route: "/",
      actor: null,
      details: {},
    };

    const orgOverview = vi.fn<FlamingoBackend["orgOverview"]>(async () =>
      makeOverview([
        { id: "db_ok", orgId: "org_test", name: "Healthy Site", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: "/" },
        { id: "db_no_site", orgId: "org_test", name: "Data Only", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: false },
        { id: "db_broken", orgId: "org_test", name: "Broken App", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: "/app" },
        { id: "db_unknown_site", orgId: "org_test", name: "Legacy Site", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z" },
      ]),
    );

    const recordsQuery = vi.fn<FlamingoBackend["recordsQuery"]>(async (_auth, input) => {
      if (input.databaseId === "db_unknown_site") {
        return {
          ...emptyPage,
          records: [makeRecord("flamingo:pages/pg_1", { route: "/", contentType: "text/html", body: "<h1>Legacy</h1>" })],
        };
      }
      return emptyPage;
    });

    const pagesPreview = vi.fn<FlamingoBackend["pagesPreview"]>(async (_auth, input) => {
      if (input.databaseId === "db_broken") {
        return makePreview({
          siteUrl: "http://127.0.0.1:8787/sites/org_test/db_broken/",
          pageErrors: ["ReferenceError: foo is not defined"],
          console: [
            { type: "warn", text: "minor warning" },
            { type: "error", text: "Failed to mount app" },
          ],
          failedRequests: [{ url: "/missing.js", method: "GET", reason: "HTTP 404", status: 404 }],
        });
      }
      if (input.databaseId === "db_unknown_site") {
        throw new FlamingoError("INTERNAL_ERROR", "Preview browser crashed");
      }
      return makePreview({ siteUrl: "http://127.0.0.1:8787/sites/org_test/db_ok/" });
    });

    const logsQuery = vi.fn<FlamingoBackend["logsQuery"]>(async (_auth, input) => ({
      entries: input.databaseId === "db_broken" ? [logError] : [],
      nextBeforeSeq: null,
      lastSeq: 19,
    }));

    const res = await flamingo(["sites", "check", "--all", "--log-limit", "10", "--since", "2026-12-18T00:00:00.000Z"], {
      orgOverview,
      recordsQuery,
      pagesPreview,
      logsQuery,
    });

    expect(res.code).toBe(1);
    const report = JSON.parse(res.stdout);
    expect(report).toEqual({
      ok: false,
      checked: 3,
      failures: [
        {
          databaseId: "db_broken",
          name: "Broken App",
          siteUrl: "http://127.0.0.1:8787/sites/org_test/db_broken/",
          pageErrors: ["ReferenceError: foo is not defined"],
          consoleErrors: ["Failed to mount app"],
          failedRequests: [{ url: "/missing.js", method: "GET", reason: "HTTP 404", status: 404 }],
          recentLogErrors: [
            {
              seq: 19,
              ts: "2026-12-18T05:00:00.000Z",
              source: "page",
              message: "Uncaught TypeError: Cannot read properties of null",
              route: "/",
            },
          ],
        },
        {
          databaseId: "db_unknown_site",
          name: "Legacy Site",
          siteUrl: "http://127.0.0.1:8787/sites/org_test/db_unknown_site/",
          pageErrors: ["pages_preview failed (INTERNAL_ERROR): Preview browser crashed"],
          consoleErrors: [],
          failedRequests: [],
          recentLogErrors: [],
        },
      ],
    });
    expect(pagesPreview).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ databaseId: "db_no_site" }));
    expect(pagesPreview).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ databaseId: "db_broken", route: "/app" }));
    expect(logsQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ databaseId: "db_broken", limit: 10, since: "2026-12-18T00:00:00.000Z" }),
    );
  });

  it("works without org:read when --db and --org are provided, and flags HTTP >= 400 preview responses", async () => {
    const res = await flamingo(
      ["sites", "check", "--db", "db_1", "--org", "org_direct"],
      {
        recordsQuery: async () => ({
          ...emptyPage,
          records: [makeRecord("flamingo:pages/pg_1", { route: "/", contentType: "text/html", body: "<h1>Hi</h1>" })],
        }),
        pagesPreview: async () => makePreview({ status: 404 }),
        logsQuery: async () => ({ entries: [], nextBeforeSeq: null, lastSeq: 0 }),
      },
      ["data:read"],
    );

    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toEqual({
      ok: false,
      checked: 1,
      failures: [
        {
          databaseId: "db_1",
          name: "db_1",
          siteUrl: "http://127.0.0.1:8787/sites/org_direct/db_1/",
          pageErrors: ["HTTP 404 loading /"],
          consoleErrors: [],
          failedRequests: [],
          recentLogErrors: [],
        },
      ],
    });
  });

  it("fails with INVALID_QUERY when neither --db nor --all is given", async () => {
    const res = await flamingo(["sites", "check", "--json-errors"]);
    expect(res.code).toBe(1);
    const parsed = JSON.parse(res.stderr);
    expect(parsed.error.code).toBe("INVALID_QUERY");
    expect(parsed.error.retryable).toBe(false);
    expect(parsed.error.details).toEqual({ missing: ["db", "all"] });
  });

  it("exits 1 with a structured failure when explicit --db has no hosted pages", async () => {
    const pagesPreview = vi.fn<FlamingoBackend["pagesPreview"]>(async () => makePreview());
    const logsQuery = vi.fn<FlamingoBackend["logsQuery"]>(async () => ({
      entries: [],
      nextBeforeSeq: null,
      lastSeq: 0,
    }));

    const fromOverview = await flamingo(["sites", "check", "--db", "db_empty"], {
      orgOverview: async () =>
        makeOverview([
          { id: "db_empty", orgId: "org_test", name: "Data Only", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: false },
        ]),
      pagesPreview,
      logsQuery,
    });
    expect(fromOverview.code).toBe(1);
    expect(JSON.parse(fromOverview.stdout)).toEqual({
      ok: false,
      checked: 0,
      failures: [
        {
          databaseId: "db_empty",
          name: "Data Only",
          siteUrl: null,
          pageErrors: ["Database 'db_empty' has no hosted pages in 'flamingo:pages'."],
          consoleErrors: [],
          failedRequests: [],
          recentLogErrors: [],
        },
      ],
    });

    const fromQueryOnlyAssets = await flamingo(
      ["sites", "check", "--db", "db_css_only", "--org", "org_direct"],
      {
        recordsQuery: async () => ({
          ...emptyPage,
          records: [makeRecord("flamingo:pages/pg_css", { route: "/styles.css", contentType: "text/css", body: "body{}" })],
        }),
        pagesPreview,
        logsQuery,
      },
      ["data:read"],
    );
    expect(fromQueryOnlyAssets.code).toBe(1);
    expect(JSON.parse(fromQueryOnlyAssets.stdout)).toEqual({
      ok: false,
      checked: 0,
      failures: [
        {
          databaseId: "db_css_only",
          name: "db_css_only",
          siteUrl: null,
          pageErrors: ["Database 'db_css_only' has no hosted pages in 'flamingo:pages'."],
          consoleErrors: [],
          failedRequests: [],
          recentLogErrors: [],
        },
      ],
    });

    expect(pagesPreview).not.toHaveBeenCalled();
    expect(logsQuery).not.toHaveBeenCalled();
  });

  it("resolves non-root HTML entry routes from flamingo:pages when siteRoute is null under --all and --db", async () => {
    const pagesByDb: Record<string, RecordEnvelope[]> = {
      db_non_root: [
        makeRecord("flamingo:pages/pg_js", { route: "/app.js", contentType: "application/javascript", body: "console.log(1)" }),
        makeRecord("flamingo:pages/pg_settings", { route: "/settings", contentType: "text/html; charset=utf-8", body: "<h1>Settings</h1>" }),
        makeRecord("flamingo:pages/pg_dash", { route: "/dashboard", contentType: "text/html", body: "<h1>Dashboard</h1>" }),
      ],
      db_index_html: [
        makeRecord("flamingo:pages/pg_about", { route: "/about", contentType: "text/html", body: "<h1>About</h1>" }),
        makeRecord("flamingo:pages/pg_index", { route: "/index.html", contentType: "text/html", body: "<h1>Home</h1>" }),
      ],
      db_root_preferred: [
        makeRecord("flamingo:pages/pg_index", { route: "/index.html", contentType: "text/html", body: "<h1>Index</h1>" }),
        makeRecord("flamingo:pages/pg_root", { route: "/", contentType: "text/html", body: "<h1>Root</h1>" }),
      ],
    };

    const orgOverview = vi.fn<FlamingoBackend["orgOverview"]>(async () =>
      makeOverview([
        { id: "db_non_root", orgId: "org_test", name: "Dashboard App", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: null },
        { id: "db_index_html", orgId: "org_test", name: "Index Site", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: null },
        { id: "db_root_preferred", orgId: "org_test", name: "Root Site", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: null },
      ]),
    );
    const recordsQuery = vi.fn<FlamingoBackend["recordsQuery"]>(async (_auth, input) => ({
      ...emptyPage,
      records: pagesByDb[input.databaseId] ?? [],
    }));
    const pagesPreview = vi.fn<FlamingoBackend["pagesPreview"]>(async (_auth, input) =>
      makePreview({
        route: input.route ?? "/",
        siteUrl: `http://127.0.0.1:8787/sites/org_test/${input.databaseId}${input.route ?? "/"}`,
      }),
    );
    const logsQuery = vi.fn<FlamingoBackend["logsQuery"]>(async () => ({
      entries: [],
      nextBeforeSeq: null,
      lastSeq: 0,
    }));

    const allRes = await flamingo(["sites", "check", "--all"], {
      orgOverview,
      recordsQuery,
      pagesPreview,
      logsQuery,
    });
    expect(allRes.code, allRes.stderr).toBe(0);
    expect(JSON.parse(allRes.stdout)).toEqual({ ok: true, checked: 3, failures: [] });
    expect(pagesPreview).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ databaseId: "db_non_root", route: "/dashboard" }));
    expect(pagesPreview).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ databaseId: "db_index_html", route: "/index.html" }));
    expect(pagesPreview).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ databaseId: "db_root_preferred", route: "/" }));

    pagesPreview.mockClear();
    const singleRes = await flamingo(["sites", "check", "--db", "db_non_root"], {
      orgOverview,
      recordsQuery,
      pagesPreview,
      logsQuery,
    });
    expect(singleRes.code, singleRes.stderr).toBe(0);
    expect(JSON.parse(singleRes.stdout)).toEqual({ ok: true, checked: 1, failures: [] });
    expect(pagesPreview).toHaveBeenCalledTimes(1);
    expect(pagesPreview).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ databaseId: "db_non_root", route: "/dashboard" }));
  });

  it("records a failure and continues sweeping under --all when a database without hasSite fails records_query", async () => {
    const orgOverview = vi.fn<FlamingoBackend["orgOverview"]>(async () =>
      makeOverview([
        { id: "db_inaccessible", orgId: "org_test", name: "Restricted Legacy DB", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z" },
        { id: "db_ok", orgId: "org_test", name: "Healthy Site", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: "/" },
      ]),
    );
    const recordsQuery = vi.fn<FlamingoBackend["recordsQuery"]>(async (_auth, input) => {
      if (input.databaseId === "db_inaccessible") {
        throw new FlamingoError("RULE_DENIED", "Access denied to flamingo:pages.");
      }
      return emptyPage;
    });
    const pagesPreview = vi.fn<FlamingoBackend["pagesPreview"]>(async () =>
      makePreview({ siteUrl: "http://127.0.0.1:8787/sites/org_test/db_ok/" }),
    );
    const logsQuery = vi.fn<FlamingoBackend["logsQuery"]>(async () => ({
      entries: [],
      nextBeforeSeq: null,
      lastSeq: 0,
    }));

    const res = await flamingo(["sites", "check", "--all"], {
      orgOverview,
      recordsQuery,
      pagesPreview,
      logsQuery,
    });

    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toEqual({
      ok: false,
      checked: 2,
      failures: [
        {
          databaseId: "db_inaccessible",
          name: "Restricted Legacy DB",
          siteUrl: "http://127.0.0.1:8787/sites/org_test/db_inaccessible/",
          pageErrors: ["records_query failed (RULE_DENIED): Access denied to flamingo:pages."],
          consoleErrors: [],
          failedRequests: [],
          recentLogErrors: [],
        },
      ],
    });
    expect(pagesPreview).toHaveBeenCalledTimes(1);
    expect(pagesPreview).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ databaseId: "db_ok", route: "/" }));
  });
});

describe("flamingo CLI: --json-errors and human error details", () => {
  it("emits the full canonical JSON error envelope on stderr with --json-errors", async () => {
    const res = await flamingo(["records", "query", "--collection", "tasks", "--db", "db_1", "--json-errors"], {
      recordsQuery: async () => {
        throw new FlamingoError("SCAN_LIMIT_EXCEEDED", "Query scanned more than 5000 documents.", {
          details: {
            scannedDocuments: 5001,
            suggestedIndexedFields: [{ match: "tasks/{id}", fields: ["status"] }],
          },
          hint: "Declare suggestedIndexedFields in indexedFields.",
        });
      },
    });

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(JSON.parse(res.stderr)).toEqual({
      error: {
        code: "SCAN_LIMIT_EXCEEDED",
        message: "Query scanned more than 5000 documents.",
        retryable: false,
        details: {
          scannedDocuments: 5001,
          suggestedIndexedFields: [{ match: "tasks/{id}", fields: ["status"] }],
        },
        hint: "Declare suggestedIndexedFields in indexedFields.",
      },
    });
  });

  it("preserves retryable: true and structured details in --json-errors and human mode for VERSION_CONFLICT", async () => {
    const backend: Partial<FlamingoBackend> = {
      recordsMutate: async () => {
        throw new FlamingoError("VERSION_CONFLICT", "Record 'tasks/t1' changed concurrently.", {
          details: { path: "tasks/t1", expectedVersion: 2, actualVersion: 4 },
        });
      },
    };
    const ops = JSON.stringify([{ op: "update", path: "tasks/t1", ifVersion: 2, data: { state: "done" } }]);

    const jsonRes = await flamingo(["records", "mutate", "--db", "db_1", "--operations", ops, "--jsonErrors"], backend);
    expect(jsonRes.code).toBe(1);
    expect(JSON.parse(jsonRes.stderr)).toMatchObject({
      error: {
        code: "VERSION_CONFLICT",
        retryable: true,
        details: { path: "tasks/t1", expectedVersion: 2, actualVersion: 4 },
      },
    });

    const humanRes = await flamingo(["records", "mutate", "--db", "db_1", "--operations", ops], backend);
    expect(humanRes.code).toBe(1);
    expect(humanRes.stderr).toContain("VERSION_CONFLICT: Record 'tasks/t1' changed concurrently.");
    expect(humanRes.stderr).toContain("Details:");
    expect(humanRes.stderr).toContain("  path: tasks/t1");
    expect(humanRes.stderr).toContain("  expectedVersion: 2");
    expect(humanRes.stderr).toContain("  actualVersion: 4");
    expect(humanRes.stderr).toContain("Retryable: true");
    expect(humanRes.stderr).toContain("Hint:");
  });

  it("emits canonical JSON envelopes for unknown commands and unknown options when --json-errors is set", async () => {
    const unknownCmd = await flamingo(["database", "manage", "folder-create", "--json-errors"]);
    expect(unknownCmd.code).toBe(1);
    expect(JSON.parse(unknownCmd.stderr)).toMatchObject({
      error: {
        code: "NOT_FOUND",
        retryable: false,
        details: { command: "database manage folder-create", suggestion: "flamingo database folder-create" },
      },
    });

    const unknownOpt = await flamingo(["sites", "check", "--all", "--devic", "mobile", "--json-errors"]);
    expect(unknownOpt.code).toBe(1);
    expect(JSON.parse(unknownOpt.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        retryable: false,
        details: { parseErrorCode: "ERR_PARSE_ARGS_UNKNOWN_OPTION" },
      },
    });
  });

  it("surfaces concise actionable details in human stderr mode (index fields, validation paths, CLI version)", () => {
    const lines = formatErrorDetails({
      suggestedIndexedFields: ["status", "assigneeId"],
      diagnostics: [{ line: 4, column: 12, message: "Unknown function 'nope'" }],
      issues: [{ path: ["auth", "clientId"], message: "Required" }],
      cliVersion: pkg.version,
    });

    expect(lines).toEqual([
      "suggestedIndexedFields: status, assigneeId",
      "diagnostics: line 4:12: Unknown function 'nope'",
      "issues: auth.clientId: Required",
      `cliVersion: ${pkg.version}`,
    ]);
  });
});

describe("flamingo pages list: exact UTF-8 sizeBytes calculation", () => {
  it("reports exact UTF-8 byte length (matching disk bytes, not JSON-escaped or 2x inflated) for a ~28 KB inline HTML page", async () => {
    const siteDir = join(workDir, "site-28k");
    await mkdir(siteDir, { recursive: true });

    // Build a ~28 KB HTML file packed with quotes, newlines, backslashes, and multi-byte UTF-8
    // so any JSON-escaping or UTF-16 bug would noticeably inflate sizeBytes.
    const row = `<div data-quote="hello \\"world\\" &amp; 'single'" class="card">\n  <p>Metric — café 🚀</p>\n</div>\n`;
    const body = `<!doctype html><html><head><meta charset="utf-8"><title>Dashboard</title></head><body>\n${row.repeat(260)}</body></html>`;
    const expectedBytes = Buffer.byteLength(body, "utf8");
    expect(expectedBytes).toBeGreaterThan(26_000);
    expect(expectedBytes).toBeLessThan(35_000);
    expect(expectedBytes).toBeGreaterThan(body.length); // confirms multi-byte UTF-8 characters are present

    await writeFile(join(siteDir, "index.html"), body, "utf8");

    const storedRecords: RecordEnvelope[] = [];
    const pushed = await flamingo(["pages", "push", siteDir, "--db", "db_1", "--org", "org_1"], {
      recordsQuery: async () => emptyPage,
      recordsMutate: async (_auth, input) => {
        for (const op of input.operations) {
          if (op.op === "create") {
            storedRecords.push(makeRecord(`${op.collection}/${op.id ?? "pg_gen"}`, op.data));
          }
        }
        return {
          results: input.operations.map((_, i) => ({ index: i, id: "pg_1", path: "flamingo:pages/pg_1", version: 1 })),
          ops: { read: 0, write: input.operations.length, delete: 0, quotaRemaining: 100 },
        };
      },
    });
    expect(pushed.code, pushed.stderr).toBe(0);

    const emptyId = await pageIdForRoute("/empty.txt");
    const assetId = await pageIdForRoute("/bundle.js");
    const listRecords: RecordEnvelope[] = [
      ...storedRecords,
      makeRecord(`flamingo:pages/${emptyId}`, { route: "/empty.txt", contentType: "text/plain", body: "" }),
      makeRecord(`flamingo:pages/${assetId}`, {
        route: "/bundle.js",
        contentType: "application/javascript",
        asset: { $asset: "ast_bundle", sizeBytes: 72_450, sha256: "abc", url: "https://example.test/bundle.js" },
      }),
    ];

    const listed = await flamingo(["pages", "list", "--db", "db_1", "--org", "org_1"], {
      recordsQuery: async () => ({ ...emptyPage, records: listRecords }),
    });
    expect(listed.code, listed.stderr).toBe(0);

    const out = JSON.parse(listed.stdout) as {
      pages: Array<{ route: string; storage: string; sizeBytes: number | null }>;
    };
    const byRoute = new Map(out.pages.map((p) => [p.route, p]));
    expect(byRoute.get("/index.html")).toMatchObject({ storage: "inline", sizeBytes: expectedBytes });
    expect(byRoute.get("/empty.txt")).toMatchObject({ storage: "inline", sizeBytes: 0 });
    expect(byRoute.get("/bundle.js")).toMatchObject({ storage: "asset", sizeBytes: 72_450 });
  });
});
