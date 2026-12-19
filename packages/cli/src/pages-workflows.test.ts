import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { FlamingoError, type DatabaseSummary, type QueryResponse } from "@flamingo/protocol";
import type { FlamingoBackend, PagesManageInput, PagesManageResult } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { runCli } from "./cli.ts";

let configDir: string;
let workDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-pages-wf-cfg-"));
  workDir = await mkdtemp(join(tmpdir(), "flamingo-pages-wf-work-"));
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
    env?: Record<string, string | undefined>;
    isInteractive?: boolean;
    confirm?: (prompt: string) => Promise<boolean>;
    failOnConnect?: boolean;
    signal?: AbortSignal;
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
      auth: testAuth(opts.scopes),
    }).connect(serverSide);
    return clientSide;
  });

  const code = await runCli(argv, {
    io: {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
      env: { FLAMINGO_CONFIG_DIR: configDir, FLAMINGO_URL: "http://127.0.0.1:8787", ...opts.env },
      cwd: workDir,
      isInteractive: opts.isInteractive,
      confirm: opts.confirm,
    },
    transport,
    signal: opts.signal,
  });

  return {
    code,
    stdout: stdout.join("\n"),
    stderr: stderr.join("\n"),
    transport,
  };
}

function makePageEntry() {
  return {
    id: "pg_home",
    route: "/dashboard",
    title: "Dashboard",
    slug: "dashboard",
    aliases: ["/old-dashboard"],
    url: "https://example.test/sites/org_1/db_1/dashboard",
    contentType: "text/html; charset=utf-8",
    storage: "inline" as const,
    sizeBytes: 18,
    spaFallback: false,
    hideChrome: false,
    theme: "inherit" as const,
    version: 2,
    updatedAt: "2026-06-01T00:00:00.000Z",
    body: "<h1>Dashboard</h1>",
  };
}

describe("flamingo pages single-page CLI workflows", () => {
  it("fetches a page with `pages get` using id or route locator detection", async () => {
    const pagesManage = vi.fn<FlamingoBackend["pagesManage"]>(async (_auth, input): Promise<PagesManageResult> => {
      const page = makePageEntry();
      return {
        action: "get",
        databaseId: input.databaseId,
        page,
        url: page.url ?? null,
      };
    });

    const byId = await runTestCli(["pages", "get", "pg_home", "--db", "db_1"], {
      backend: { pagesManage },
    });
    expect(byId.code, byId.stderr).toBe(0);
    expect(pagesManage).toHaveBeenCalledTimes(1);
    expect(pagesManage.mock.calls[0]![1]).toEqual<PagesManageInput>({
      databaseId: "db_1",
      action: "get",
      id: "pg_home",
    });
    expect(JSON.parse(byId.stdout)).toMatchObject({ action: "get", page: { id: "pg_home" } });

    const byRoute = await runTestCli(["pages", "get", "/dashboard", "--db", "db_1"], {
      backend: { pagesManage },
    });
    expect(byRoute.code, byRoute.stderr).toBe(0);
    expect(pagesManage).toHaveBeenCalledTimes(2);
    expect(pagesManage.mock.calls[1]![1]).toEqual<PagesManageInput>({
      databaseId: "db_1",
      action: "get",
      route: "/dashboard",
    });
  });

  it("updates slug with `pages set-slug` using id or targetRoute and validates --dry-run offline", async () => {
    const pagesManage = vi.fn<FlamingoBackend["pagesManage"]>(async (_auth, input): Promise<PagesManageResult> => {
      const page = { ...makePageEntry(), slug: "new-dash", route: "/new-dash", aliases: ["/dashboard"] };
      return {
        action: "update",
        databaseId: input.databaseId,
        page,
        url: page.url ?? null,
      };
    });

    const dryOffline = await runTestCli(["pages", "set-slug", "pg_home", "new-dash", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryOffline.code, dryOffline.stderr).toBe(0);
    expect(dryOffline.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryOffline.stdout)).toEqual({
      command: "pages set-slug",
      toolName: "pages_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "update",
        id: "pg_home",
        slug: "new-dash",
      },
    });

    const dryWithDb = await runTestCli(["pages", "set-slug", "/dashboard", "new-dash", "--db", "db_1", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryWithDb.code, dryWithDb.stderr).toBe(0);
    expect(JSON.parse(dryWithDb.stdout)).toEqual({
      command: "pages set-slug",
      toolName: "pages_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "update",
        targetRoute: "/dashboard",
        slug: "new-dash",
      },
    });

    const byId = await runTestCli(["pages", "set-slug", "pg_home", "new-dash", "--db", "db_1"], {
      backend: { pagesManage },
    });
    expect(byId.code, byId.stderr).toBe(0);
    expect(pagesManage.mock.calls[0]![1]).toEqual<PagesManageInput>({
      databaseId: "db_1",
      action: "update",
      id: "pg_home",
      slug: "new-dash",
    });

    const byRoute = await runTestCli(["pages", "set-slug", "/dashboard", "new-dash", "--db", "db_1"], {
      backend: { pagesManage },
    });
    expect(byRoute.code, byRoute.stderr).toBe(0);
    expect(pagesManage.mock.calls[1]![1]).toEqual<PagesManageInput>({
      databaseId: "db_1",
      action: "update",
      targetRoute: "/dashboard",
      slug: "new-dash",
    });
  });

  it("updates title (and optional --slug) with `pages rename` and validates --dry-run offline", async () => {
    const pagesManage = vi.fn<FlamingoBackend["pagesManage"]>(async (_auth, input): Promise<PagesManageResult> => {
      const page = { ...makePageEntry(), title: "Team Dashboard", slug: "team-dashboard", route: "/team-dashboard" };
      return {
        action: "update",
        databaseId: input.databaseId,
        page,
        url: page.url ?? null,
      };
    });

    const dry = await runTestCli(
      ["pages", "rename", "/dashboard", "Team Dashboard", "--slug", "team-dashboard", "--db", "db_1", "--dry-run"],
      { failOnConnect: true },
    );
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "pages rename",
      toolName: "pages_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "update",
        targetRoute: "/dashboard",
        title: "Team Dashboard",
        slug: "team-dashboard",
      },
    });

    const byId = await runTestCli(["pages", "rename", "pg_home", "Team Dashboard", "--db", "db_1"], {
      backend: { pagesManage },
    });
    expect(byId.code, byId.stderr).toBe(0);
    expect(pagesManage.mock.calls[0]![1]).toEqual<PagesManageInput>({
      databaseId: "db_1",
      action: "update",
      id: "pg_home",
      title: "Team Dashboard",
    });

    const byRouteWithSlug = await runTestCli(
      ["pages", "rename", "/dashboard", "Team Dashboard", "--slug", "team-dashboard", "--db", "db_1"],
      { backend: { pagesManage } },
    );
    expect(byRouteWithSlug.code, byRouteWithSlug.stderr).toBe(0);
    expect(pagesManage.mock.calls[1]![1]).toEqual<PagesManageInput>({
      databaseId: "db_1",
      action: "update",
      targetRoute: "/dashboard",
      title: "Team Dashboard",
      slug: "team-dashboard",
    });
  });

  it("handles `pages delete` DB-before-prompt ordering, confirmation, --force, and --dry-run", async () => {
    const pagesManage = vi.fn<FlamingoBackend["pagesManage"]>(async (_auth, input): Promise<PagesManageResult> => ({
      action: "delete",
      databaseId: input.databaseId,
      deleted: true,
      id: "pg_home",
      route: "/dashboard",
    }));

    // Missing --db fails BEFORE prompting the user.
    const confirmSpy = vi.fn(async () => true);
    const missingDb = await runTestCli(["pages", "delete", "pg_home", "--json-errors"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(missingDb.code).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();

    // Non-interactive without --force fails fast with hint.
    const blocked = await runTestCli(["pages", "delete", "pg_home", "--db", "db_1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(blocked.code).toBe(1);
    expect(blocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(blocked.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { command: "pages delete pg_home", destructive: true },
        hint: "Destructive action requires --force in non-interactive mode (or preview with --dry-run).",
      },
    });

    // Interactive decline aborts with zero network calls.
    const prompts: string[] = [];
    const declined = await runTestCli(["pages", "delete", "/dashboard", "--db", "db_1"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return false;
      },
    });
    expect(declined.code).toBe(1);
    expect(prompts).toEqual(["Confirm pages delete /dashboard? [y/N]"]);
    expect(declined.stderr).toContain("Aborted.");

    // Interactive accept calls pages_manage delete with route locator.
    const accepted = await runTestCli(["pages", "delete", "/dashboard", "--db", "db_1"], {
      backend: { pagesManage },
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return true;
      },
    });
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(pagesManage.mock.calls[0]![1]).toEqual<PagesManageInput>({
      databaseId: "db_1",
      action: "delete",
      route: "/dashboard",
    });

    // --force bypasses prompt and calls pages_manage delete with id locator.
    const forced = await runTestCli(["pages", "delete", "pg_home", "--db", "db_1", "--force"], {
      backend: { pagesManage },
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(forced.code, forced.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(pagesManage.mock.calls[1]![1]).toEqual<PagesManageInput>({
      databaseId: "db_1",
      action: "delete",
      id: "pg_home",
    });

    // --dry-run validates offline without prompting or connecting.
    const dry = await runTestCli(["pages", "delete", "/dashboard", "--db", "db_1", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dry.code, dry.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "pages delete",
      toolName: "pages_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "delete",
        route: "/dashboard",
      },
    });
  });

  it("rejects invalid locators, slugs, and titles with INVALID_QUERY offline", async () => {
    const cases: string[][] = [
      ["pages", "get", "   ", "--json-errors"],
      ["pages", "get", "nested/not-a-route", "--json-errors"],
      ["pages", "get", `/${"a".repeat(2049)}`, "--json-errors"],
      ["pages", "set-slug", "pg_home", "   ", "--json-errors"],
      ["pages", "set-slug", "pg_home", "s".repeat(129), "--json-errors"],
      ["pages", "rename", "pg_home", "   ", "--json-errors"],
      ["pages", "rename", "pg_home", "t".repeat(201), "--json-errors"],
      ["pages", "rename", "pg_home", "Title", "--slug", "   ", "--json-errors"],
      ["pages", "rename", "pg_home", "Title", "--slug", "--json-errors"],
      ["pages", "delete", "bad/id", "--json-errors"],
    ];

    for (const argv of cases) {
      const res = await runTestCli(argv, { failOnConnect: true });
      expect(res.code, `expected failure for ${argv.join(" ")}`).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });
    }
  });

  it("uses canonical /s/<org>/<db>/ and org-subdomain siteUrl after push, and falls back safely when missing, forbidden, or unsafe", async () => {
    const serverUrl = "https://flamingo.semistrict.com";
    const emptyPage: QueryResponse = {
      records: [],
      nextCursor: null,
      ops: { read: 0, write: 0, delete: 0, quotaRemaining: 1 },
    };
    const makeSummary = (siteUrl: string | null) =>
      ({
        database: {
          id: "db_1",
          orgId: "org_1",
          name: "My App",
          slug: "my-app",
          ownerId: "usr_1",
          folderId: null,
          folderName: null,
          createdAt: "2026-06-01T00:00:00.000Z",
          rulesVersion: 1,
          isTemplate: false,
          siteUrl,
        },
        totalRecords: 0,
        collections: [],
        pages: [],
        apis: [],
        assets: { count: 0, totalBytes: 0 },
        siteUrl,
      }) as unknown as DatabaseSummary;

    const siteDir = join(workDir, "site");
    await mkdir(siteDir, { recursive: true });
    await writeFile(join(siteDir, "index.html"), "<h1>Hello</h1>", "utf8");

    // 1. First push to a brand-new DB resolves siteUrl AFTER recordsMutate so it immediately returns canonical /s/<org>/<db>/ URL
    let published = false;
    const pathUrl = `${serverUrl}/s/team/my-app/`;
    const pushRes = await runTestCli(["pages", "push", siteDir, "--db", "db_1", "--org", "org_1"], {
      env: { FLAMINGO_URL: serverUrl },
      backend: {
        recordsQuery: async () => emptyPage,
        recordsMutate: async () => {
          published = true;
          return { results: [] };
        },
        databaseSummary: async () => makeSummary(published ? pathUrl : null),
      },
    });
    expect(pushRes.code, pushRes.stderr).toBe(0);
    const pushJson = JSON.parse(pushRes.stdout) as { uploaded: number; siteUrl: string; next: string };
    expect(pushJson.uploaded).toBe(1);
    expect(pushJson.siteUrl).toBe(pathUrl);
    expect(pushJson.next).toContain(pathUrl);

    // 2. `pages list` accepts canonical org-subdomain siteUrl
    const subdomainUrl = "https://team.flamingo.semistrict.com/my-app/";
    const listSubdomain = await runTestCli(["pages", "list", "--db", "db_1", "--org", "org_1"], {
      env: { FLAMINGO_URL: serverUrl },
      backend: {
        recordsQuery: async () => emptyPage,
        databaseSummary: async () => makeSummary(subdomainUrl),
      },
    });
    expect(listSubdomain.code, listSubdomain.stderr).toBe(0);
    expect(JSON.parse(listSubdomain.stdout)).toMatchObject({ databaseId: "db_1", siteUrl: subdomainUrl });

    // 3. `pages push --dry-run` returns canonical siteUrl without failing
    const dryRes = await runTestCli(["pages", "push", siteDir, "--dry-run", "--db", "db_1", "--org", "org_1"], {
      env: { FLAMINGO_URL: serverUrl },
      backend: {
        recordsQuery: async () => emptyPage,
        databaseSummary: async () => makeSummary(pathUrl),
      },
    });
    expect(dryRes.code, dryRes.stderr).toBe(0);
    expect(JSON.parse(dryRes.stdout)).toMatchObject({ dryRun: true, siteUrl: pathUrl });

    // 4. Unsafe cross-origin or javascript: URLs fall back to /sites/<orgId>/<databaseId>/
    for (const badUrl of [
      "javascript:alert(1)",
      "https://evil.example.com/s/team/my-app/",
      "https://user:pass@flamingo.semistrict.com/s/team/my-app/",
    ]) {
      const listUnsafe = await runTestCli(["pages", "list", "--db", "db_1", "--org", "org_1"], {
        env: { FLAMINGO_URL: serverUrl },
        backend: {
          recordsQuery: async () => emptyPage,
          databaseSummary: async () => makeSummary(badUrl),
        },
      });
      expect(listUnsafe.code, listUnsafe.stderr).toBe(0);
      expect(JSON.parse(listUnsafe.stdout)).toMatchObject({
        databaseId: "db_1",
        siteUrl: `${serverUrl}/sites/org_1/db_1/`,
      });
    }

    // 5. FORBIDDEN_SCOPE from database_inspect falls back gracefully to /sites/<orgId>/<databaseId>/
    const listForbidden = await runTestCli(["pages", "list", "--db", "db_1", "--org", "org_1"], {
      env: { FLAMINGO_URL: serverUrl },
      backend: {
        recordsQuery: async () => emptyPage,
        databaseSummary: async () => {
          throw new FlamingoError("FORBIDDEN_SCOPE", "Missing org:read");
        },
      },
    });
    expect(listForbidden.code, listForbidden.stderr).toBe(0);
    expect(JSON.parse(listForbidden.stdout)).toMatchObject({
      databaseId: "db_1",
      siteUrl: `${serverUrl}/sites/org_1/db_1/`,
    });

    // 6. --watch resolves canonical siteUrl after first push
    const ac = new AbortController();
    let watchPublished = false;
    const watchRes = await runTestCli(["pages", "push", siteDir, "--watch", "--db", "db_1", "--org", "org_1"], {
      env: { FLAMINGO_URL: serverUrl },
      signal: ac.signal,
      backend: {
        recordsQuery: async () => emptyPage,
        recordsMutate: async () => {
          watchPublished = true;
          queueMicrotask(() => ac.abort());
          return { results: [] };
        },
        databaseSummary: async () => makeSummary(watchPublished ? subdomainUrl : null),
      },
    });
    expect(watchRes.code, watchRes.stderr).toBe(0);
    expect(JSON.parse(watchRes.stdout)).toMatchObject({ uploaded: 1, siteUrl: subdomainUrl });
  });
});
