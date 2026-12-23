import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import {
  FlamingoError,
  type SiteSummary,
  type LogEntry,
  type OrgOverview,
  type SitePreviewResult,
} from "@flamingo/protocol";
import { formatErrorDetails, runCli } from "./cli.ts";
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

function makeSummary(
  siteId: string,
  pages: Array<{ route: string; contentType: string }>,
): SiteSummary {
  return {
    site: {
      id: siteId,
      orgId: "org_test",
      name: siteId,
      ownerId: "usr_1",
      folderId: null,
      folderName: null,
      createdAt: "2026-12-06T00:00:00.000Z",
      rulesVersion: 1,
      isTemplate: false,
    },
    totalRecords: 0,
    collections: [],
    pages: pages.map((p) => ({
      route: p.route,
      contentType: p.contentType,
    })),
    apis: [],
    assets: { count: 0, totalBytes: 0 },
  };
}

function makePreview(overrides: Partial<SitePreviewResult> = {}): SitePreviewResult {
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

function makeOverview(sites: OrgOverview["sites"]): OrgOverview {
  return {
    orgId: "org_test",
    name: "Test Org",
    plan: "pro",
    sites,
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

describe("flamingo site check / pages check", () => {
  it("passes (exit 0) for a healthy single database with --site and supports the pages check alias", async () => {
    const sitePreview = vi.fn<FlamingoBackend["sitePreview"]>(async () =>
      makePreview({
        siteUrl: "http://127.0.0.1:8787/sites/org_test/site_app/",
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
        { id: "site_app", orgId: "org_test", name: "Customer Portal", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: "/" },
      ]),
    );

    for (const cmd of [["site", "check"], ["site", "check"]]) {
      const res = await flamingo([...cmd, "--site", "site_app", "--route", "/dashboard", "--device", "mobile", "--color-scheme", "light"], {
        orgOverview,
        sitePreview,
        logsQuery,
      });
      expect(res.code, res.stderr).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({
        ok: true,
        checked: 1,
        failures: [],
      });
    }

    expect(sitePreview).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        siteId: "site_app",
        route: "/dashboard",
        device: "mobile",
        colorScheme: "light",
      }),
    );
    expect(logsQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        siteId: "site_app",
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
      source: "site",
      message: "Uncaught TypeError: Cannot read properties of null",
      code: null,
      route: "/",
      actor: null,
      details: {},
    };

    const orgOverview = vi.fn<FlamingoBackend["orgOverview"]>(async () =>
      makeOverview([
        { id: "site_ok", orgId: "org_test", name: "Healthy Site", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: "/" },
        { id: "site_no_site", orgId: "org_test", name: "Data Only", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: false },
        { id: "site_broken", orgId: "org_test", name: "Broken App", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: "/app" },
        { id: "site_unknown_site", orgId: "org_test", name: "Legacy Site", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z" },
      ]),
    );

    const siteSummary = vi.fn<FlamingoBackend["siteSummary"]>(async (_auth, input) => {
      if (input.siteId === "site_unknown_site") {
        return makeSummary("site_unknown_site", [{ route: "/", contentType: "text/html" }]);
      }
      return makeSummary(input.siteId, []);
    });

    const sitePreview = vi.fn<FlamingoBackend["sitePreview"]>(async (_auth, input) => {
      if (input.siteId === "site_broken") {
        return makePreview({
          siteUrl: "http://127.0.0.1:8787/sites/org_test/site_broken/",
          pageErrors: ["ReferenceError: foo is not defined"],
          console: [
            { type: "warn", text: "minor warning" },
            { type: "error", text: "Failed to mount app" },
          ],
          failedRequests: [{ url: "/missing.js", method: "GET", reason: "HTTP 404", status: 404 }],
        });
      }
      if (input.siteId === "site_unknown_site") {
        throw new FlamingoError("INTERNAL_ERROR", "Preview browser crashed");
      }
      return makePreview({ siteUrl: "http://127.0.0.1:8787/sites/org_test/site_ok/" });
    });

    const logsQuery = vi.fn<FlamingoBackend["logsQuery"]>(async (_auth, input) => ({
      entries: input.siteId === "site_broken" ? [logError] : [],
      nextBeforeSeq: null,
      lastSeq: 19,
    }));

    const res = await flamingo(["site", "check", "--all", "--log-limit", "10", "--since", "2026-12-18T00:00:00.000Z"], {
      orgOverview,
      siteSummary,
      sitePreview,
      logsQuery,
    });

    expect(res.code).toBe(1);
    const report = JSON.parse(res.stdout);
    expect(report).toEqual({
      ok: false,
      checked: 3,
      failures: [
        {
          siteId: "site_broken",
          name: "Broken App",
          siteUrl: "http://127.0.0.1:8787/sites/org_test/site_broken/",
          pageErrors: ["ReferenceError: foo is not defined"],
          consoleErrors: ["Failed to mount app"],
          failedRequests: [{ url: "/missing.js", method: "GET", reason: "HTTP 404", status: 404 }],
          recentLogErrors: [
            {
              seq: 19,
              ts: "2026-12-18T05:00:00.000Z",
              source: "site",
              message: "Uncaught TypeError: Cannot read properties of null",
              route: "/",
            },
          ],
        },
        {
          siteId: "site_unknown_site",
          name: "Legacy Site",
          siteUrl: "http://127.0.0.1:8787/sites/org_test/site_unknown_site/",
          pageErrors: ["site_preview failed (INTERNAL_ERROR): Preview browser crashed"],
          consoleErrors: [],
          failedRequests: [],
          recentLogErrors: [],
        },
      ],
    });
    expect(sitePreview).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ siteId: "site_no_site" }));
    expect(sitePreview).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ siteId: "site_broken", route: "/app" }));
    expect(logsQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ siteId: "site_broken", limit: 10, since: "2026-12-18T00:00:00.000Z" }),
    );
  });

  it("works without org:read when --site and --org are provided, and flags HTTP >= 400 preview responses", async () => {
    const res = await flamingo(
      ["site", "check", "--site", "site_1", "--org", "org_direct"],
      {
        siteSummary: async () => makeSummary("site_1", [{ route: "/", contentType: "text/html" }]),
        sitePreview: async () => makePreview({ status: 404 }),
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
          siteId: "site_1",
          name: "site_1",
          siteUrl: "http://127.0.0.1:8787/sites/org_direct/site_1/",
          pageErrors: ["HTTP 404 loading /"],
          consoleErrors: [],
          failedRequests: [],
          recentLogErrors: [],
        },
      ],
    });
  });

  it("fails with INVALID_QUERY when neither --site nor --all is given", async () => {
    const res = await flamingo(["site", "check", "--json-errors"]);
    expect(res.code).toBe(1);
    const parsed = JSON.parse(res.stderr);
    expect(parsed.error.code).toBe("INVALID_QUERY");
    expect(parsed.error.retryable).toBe(false);
    expect(parsed.error.details).toEqual({ missing: ["site", "all"] });
  });

  it("exits 1 with a structured failure when explicit --site has no hosted pages", async () => {
    const sitePreview = vi.fn<FlamingoBackend["sitePreview"]>(async () => makePreview());
    const logsQuery = vi.fn<FlamingoBackend["logsQuery"]>(async () => ({
      entries: [],
      nextBeforeSeq: null,
      lastSeq: 0,
    }));

    const fromOverview = await flamingo(["site", "check", "--site", "site_empty"], {
      orgOverview: async () =>
        makeOverview([
          { id: "site_empty", orgId: "org_test", name: "Data Only", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: false },
        ]),
      sitePreview,
      logsQuery,
    });
    expect(fromOverview.code).toBe(1);
    expect(JSON.parse(fromOverview.stdout)).toEqual({
      ok: false,
      checked: 0,
      failures: [
        {
          siteId: "site_empty",
          name: "Data Only",
          siteUrl: null,
          pageErrors: ["Site 'site_empty' has no deployed hosted site files."],
          consoleErrors: [],
          failedRequests: [],
          recentLogErrors: [],
        },
      ],
    });

    const fromQueryOnlyAssets = await flamingo(
      ["site", "check", "--site", "site_css_only", "--org", "org_direct"],
      {
        orgOverview: async () =>
          makeOverview([
            { id: "site_css_only", orgId: "org_test", name: "site_css_only", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z" },
          ]),
        siteSummary: async () => makeSummary("site_css_only", [{ route: "/styles.css", contentType: "text/css" }]),
        sitePreview,
        logsQuery,
      },
      ["org:read", "data:read"],
    );
    expect(fromQueryOnlyAssets.code).toBe(1);
    expect(JSON.parse(fromQueryOnlyAssets.stdout)).toEqual({
      ok: false,
      checked: 0,
      failures: [
        {
          siteId: "site_css_only",
          name: "site_css_only",
          siteUrl: null,
          pageErrors: ["Site 'site_css_only' has no deployed hosted site files."],
          consoleErrors: [],
          failedRequests: [],
          recentLogErrors: [],
        },
      ],
    });

    expect(sitePreview).not.toHaveBeenCalled();
    expect(logsQuery).not.toHaveBeenCalled();
  });

  it("resolves non-root HTML entry routes from site_inspect summary when siteRoute is null under --all and --site", async () => {
    const pagesByDb: Record<string, Array<{ route: string; contentType: string }>> = {
      site_non_root: [
        { route: "/app.js", contentType: "application/javascript" },
        { route: "/settings", contentType: "text/html; charset=utf-8" },
        { route: "/dashboard", contentType: "text/html" },
      ],
      site_index_html: [
        { route: "/about", contentType: "text/html" },
        { route: "/index.html", contentType: "text/html" },
      ],
      site_root_preferred: [
        { route: "/index.html", contentType: "text/html" },
        { route: "/", contentType: "text/html" },
      ],
    };

    const orgOverview = vi.fn<FlamingoBackend["orgOverview"]>(async () =>
      makeOverview([
        { id: "site_non_root", orgId: "org_test", name: "Dashboard App", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: null },
        { id: "site_index_html", orgId: "org_test", name: "Index Site", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: null },
        { id: "site_root_preferred", orgId: "org_test", name: "Root Site", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: null },
      ]),
    );
    const siteSummary = vi.fn<FlamingoBackend["siteSummary"]>(async (_auth, input) =>
      makeSummary(input.siteId, pagesByDb[input.siteId] ?? []),
    );
    const sitePreview = vi.fn<FlamingoBackend["sitePreview"]>(async (_auth, input) =>
      makePreview({
        route: input.route ?? "/",
        siteUrl: `http://127.0.0.1:8787/sites/org_test/${input.siteId}${input.route ?? "/"}`,
      }),
    );
    const logsQuery = vi.fn<FlamingoBackend["logsQuery"]>(async () => ({
      entries: [],
      nextBeforeSeq: null,
      lastSeq: 0,
    }));

    const allRes = await flamingo(["site", "check", "--all"], {
      orgOverview,
      siteSummary,
      sitePreview,
      logsQuery,
    });
    expect(allRes.code, allRes.stderr).toBe(0);
    expect(JSON.parse(allRes.stdout)).toEqual({ ok: true, checked: 3, failures: [] });
    expect(sitePreview).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ siteId: "site_non_root", route: "/dashboard" }));
    expect(sitePreview).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ siteId: "site_index_html", route: "/" }));
    expect(sitePreview).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ siteId: "site_root_preferred", route: "/" }));

    sitePreview.mockClear();
    const singleRes = await flamingo(["site", "check", "--site", "site_non_root"], {
      orgOverview,
      siteSummary,
      sitePreview,
      logsQuery,
    });
    expect(singleRes.code, singleRes.stderr).toBe(0);
    expect(JSON.parse(singleRes.stdout)).toEqual({ ok: true, checked: 1, failures: [] });
    expect(sitePreview).toHaveBeenCalledTimes(1);
    expect(sitePreview).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ siteId: "site_non_root", route: "/dashboard" }));
  });

  it("records a failure and continues sweeping under --all when a database without hasSite fails site_inspect", async () => {
    const orgOverview = vi.fn<FlamingoBackend["orgOverview"]>(async () =>
      makeOverview([
        { id: "site_inaccessible", orgId: "org_test", name: "Restricted Legacy DB", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z" },
        { id: "site_ok", orgId: "org_test", name: "Healthy Site", ownerId: "usr_1", createdAt: "2026-12-01T00:00:00Z", hasSite: true, siteRoute: "/" },
      ]),
    );
    const siteSummary = vi.fn<FlamingoBackend["siteSummary"]>(async (_auth, input) => {
      if (input.siteId === "site_inaccessible") {
        throw new FlamingoError("RULE_DENIED", "Access denied to database summary.");
      }
      return makeSummary(input.siteId, []);
    });
    const sitePreview = vi.fn<FlamingoBackend["sitePreview"]>(async () =>
      makePreview({ siteUrl: "http://127.0.0.1:8787/sites/org_test/site_ok/" }),
    );
    const logsQuery = vi.fn<FlamingoBackend["logsQuery"]>(async () => ({
      entries: [],
      nextBeforeSeq: null,
      lastSeq: 0,
    }));

    const res = await flamingo(["site", "check", "--all"], {
      orgOverview,
      siteSummary,
      sitePreview,
      logsQuery,
    });

    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toEqual({
      ok: false,
      checked: 2,
      failures: [
        {
          siteId: "site_inaccessible",
          name: "Restricted Legacy DB",
          siteUrl: "http://127.0.0.1:8787/sites/org_test/site_inaccessible/",
          pageErrors: ["site_inspect failed (RULE_DENIED): Access denied to database summary."],
          consoleErrors: [],
          failedRequests: [],
          recentLogErrors: [],
        },
      ],
    });
    expect(sitePreview).toHaveBeenCalledTimes(1);
    expect(sitePreview).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ siteId: "site_ok", route: "/" }));
  });
});

describe("flamingo CLI: --json-errors and human error details", () => {
  it("emits the full canonical JSON error envelope on stderr with --json-errors", async () => {
    const res = await flamingo(["records", "query", "--collection", "tasks", "--site", "site_1", "--json-errors"], {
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

    const jsonRes = await flamingo(["records", "mutate", "--site", "site_1", "--operations", ops, "--json-errors"], backend);
    expect(jsonRes.code).toBe(1);
    expect(JSON.parse(jsonRes.stderr)).toMatchObject({
      error: {
        code: "VERSION_CONFLICT",
        retryable: true,
        details: { path: "tasks/t1", expectedVersion: 2, actualVersion: 4 },
      },
    });

    const humanRes = await flamingo(["records", "mutate", "--site", "site_1", "--operations", ops], backend);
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
    const unknownCmd = await flamingo(["records", "mutte", "--json-errors"]);
    expect(unknownCmd.code).toBe(1);
    expect(JSON.parse(unknownCmd.stderr)).toMatchObject({
      error: {
        code: "NOT_FOUND",
        retryable: false,
        details: { command: "records mutte", suggestion: "flamingo records mutate" },
      },
    });

    const unknownOpt = await flamingo(["site", "check", "--all", "--devic", "mobile", "--json-errors"]);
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
