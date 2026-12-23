import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DatabaseProjectManifestSchema,
  FlamingoError,
  parseJsonc,
  type BatchOperation,
  type RecordEnvelope,
} from "@flamingo/protocol";
const LEGACY_PAGES_COLLECTION = "flamingo:pages";
import type { FlamingoConnection } from "./connection.ts";
import { listPages, pullPagesDirectory, pushPagesDirectory } from "./pages.ts";
import { pullProject } from "./project/pull.ts";
import { syncProject } from "./project/sync.ts";

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "flamingo-pages-test-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function createMockPagesConnection(initial: RecordEnvelope[] = []) {
  const records = new Map<string, RecordEnvelope>(initial.map((r) => [r.id, r]));
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];

  const applyUpdate = (existing: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> => {
    const next: Record<string, unknown> = { ...existing };
    for (const [key, val] of Object.entries(patch)) {
      if (val && typeof val === "object" && "$unset" in val && (val as { $unset?: unknown }).$unset === true) {
        delete next[key];
      } else {
        next[key] = val;
      }
    }
    return next;
  };

  const connection = {
    call: async (tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      if (tool === "records_query") {
        return { records: [...records.values()], nextCursor: null };
      }
      if (tool === "records_mutate") {
        const ops = (args.operations ?? []) as BatchOperation[];
        for (const op of ops) {
          if (op.op === "create") {
            const id = op.id ?? `pg_${records.size + 1}`;
            records.set(id, {
              id,
              path: `${LEGACY_PAGES_COLLECTION}/${id}`,
              collection: LEGACY_PAGES_COLLECTION,
              version: 1,
              createdAt: "2026-12-19T00:00:00.000Z",
              updatedAt: "2026-12-19T00:00:00.000Z",
              ownerId: "usr_1",
              sessionId: null,
              createdBy: null,
              updatedBy: null,
              data: { ...op.data },
            });
          } else if (op.op === "update") {
            const id = op.path.split("/").pop()!;
            const prev = records.get(id)!;
            records.set(id, {
              ...prev,
              version: prev.version + 1,
              updatedAt: "2026-12-19T00:01:00.000Z",
              data: applyUpdate(prev.data, op.data),
            });
          } else if (op.op === "delete") {
            const id = op.path.split("/").pop()!;
            records.delete(id);
          }
        }
        return { results: [] };
      }
      if (tool === "org_inspect") {
        if (args.section === "overview") return { databases: [{ id: "db_1", name: "demo-site" }] };
        if (args.section === "templates") return [];
      }
      if (tool === "rules_inspect") {
        if (args.action === "get") {
          return {
            version: 1,
            rules: "match /{document=**} {\n  allow read: if request.auth != null;\n}\n",
            ast: { functions: [], matches: [] },
            indexes: [],
            indexedFields: [],
            fullTextFields: [],
            vectorFields: [],
          };
        }
        if (args.action === "plan") return { valid: true, diagnostics: [] };
      }
      if (tool === "apis_manage") return { apis: [] };
      if (tool === "bindings_manage") return { bindings: [] };
      if (tool === "database_manage") return { checkpointId: "cp_1" };
      throw new Error(`Unexpected tool call: ${tool}`);
    },
  } as unknown as FlamingoConnection;

  return { connection, records, calls };
}

describe("CLI pages title & slug support", () => {
  const htmlV1 = "<!doctype html><html><head><meta charset='utf-8' /></head><body><h1>Hello</h1></body></html>";
  const htmlV2 = "<!doctype html><html><head><meta charset='utf-8' /></head><body><h1>Updated</h1></body></html>";

  it("pushes routes['/'].title to index.html, skips unchanged re-pushes, and updates when title changes", async () => {
    await writeFile(join(workDir, "index.html"), htmlV1, "utf8");
    const { connection, records } = createMockPagesConnection();

    // First push applies routes["/"].title to /index.html
    const first = await pushPagesDirectory(connection, "db_1", workDir, {
      routes: { "/": { title: "Issue Tracker" } },
    });
    expect(first.uploaded).toBe(1);
    const created = [...records.values()][0]!;
    expect(created.data.route).toBe("/index.html");
    expect(created.data.title).toBe("Issue Tracker");

    // Re-push with same title skips as unchanged
    const second = await pushPagesDirectory(connection, "db_1", workDir, {
      routes: { "/": { title: "Issue Tracker" } },
    });
    expect(second.uploaded).toBe(0);
    expect(second.unchanged).toBe(1);

    // Re-push with a new title updates in place
    const third = await pushPagesDirectory(connection, "db_1", workDir, {
      routes: { "/": { title: "Team Issues" } },
    });
    expect(third.uploaded).toBe(1);
    expect(records.get(created.id)?.data.title).toBe("Team Issues");
  });

  it("preserves an existing page title on plain push (unchanged skip and body-only update)", async () => {
    await writeFile(join(workDir, "index.html"), htmlV1, "utf8");
    const { connection, records } = createMockPagesConnection();

    await pushPagesDirectory(connection, "db_1", workDir, {
      routes: { "/": { title: "Agent Board" } },
    });
    const pageId = [...records.keys()][0]!;

    // Plain push without routes skips unchanged page without treating title as removed
    const plainUnchanged = await pushPagesDirectory(connection, "db_1", workDir);
    expect(plainUnchanged.uploaded).toBe(0);
    expect(plainUnchanged.unchanged).toBe(1);
    expect(records.get(pageId)?.data.title).toBe("Agent Board");

    // Plain push after body edit updates body while preserving existing title
    await writeFile(join(workDir, "index.html"), htmlV2, "utf8");
    const plainUpdated = await pushPagesDirectory(connection, "db_1", workDir);
    expect(plainUpdated.uploaded).toBe(1);
    expect(records.get(pageId)?.data.body).toBe(htmlV2);
    expect(records.get(pageId)?.data.title).toBe("Agent Board");
  });

  it("sets route to '/<slug>' on non-root pages, rejects slug on root pages, and surfaces title & slug in listPages", async () => {
    await writeFile(join(workDir, "index.html"), htmlV1, "utf8");
    await writeFile(join(workDir, "about.html"), htmlV1, "utf8");
    const { connection, records, calls } = createMockPagesConnection();

    await expect(
      pushPagesDirectory(connection, "db_1", workDir, {
        routes: {
          "/": { title: "Home", slug: "custom-root-slug" },
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_QUERY",
    } satisfies Partial<FlamingoError>);

    await expect(
      pushPagesDirectory(connection, "db_1", workDir, {
        routes: {
          "/index.html": { title: "Home", slug: "custom-index-slug" },
        },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_QUERY",
    } satisfies Partial<FlamingoError>);

    await pushPagesDirectory(connection, "db_1", workDir, {
      routes: {
        "/": { title: "Home" },
        "/about.html": { title: "About Team", slug: "about-team" },
      },
    });

    const mutateCall = calls.find((c) => c.tool === "records_mutate");
    const ops = (mutateCall?.args.operations ?? []) as BatchOperation[];
    const aboutOp = ops.find((op) => op.op === "create" && op.data.slug === "about-team");
    expect(aboutOp && aboutOp.op === "create" ? aboutOp.data.route : undefined).toBe("/about-team");
    expect(aboutOp && aboutOp.op === "create" ? aboutOp.data.slug : undefined).toBe("about-team");

    const pages = await listPages(connection, "db_1");
    expect(pages).toHaveLength(2);

    const about = pages.find((p) => p.route === "/about-team");
    expect(about?.title).toBe("About Team");
    expect(about?.slug).toBe("about-team");

    const home = pages.find((p) => p.route === "/index.html");
    expect(home?.title).toBe("Home");
    expect(home?.slug).toBeUndefined();
    expect(records.get(home!.id)?.data.slug).toBeUndefined();

    // Re-pushing unchanged non-root page with same title & slug skips cleanly
    const rerun = await pushPagesDirectory(connection, "db_1", workDir, {
      routes: {
        "/": { title: "Home" },
        "/about.html": { title: "About Team", slug: "about-team" },
      },
    });
    expect(rerun.uploaded).toBe(0);
    expect(rerun.unchanged).toBe(2);
  });

  it("preserves an externally renamed page's route and slug on plain re-push", async () => {
    await writeFile(join(workDir, "about.html"), htmlV1, "utf8");
    const { connection, records, calls } = createMockPagesConnection();

    // First push creates deterministic ID for /about.html
    await pushPagesDirectory(connection, "db_1", workDir);
    const defaultId = [...records.keys()][0]!;
    expect(records.get(defaultId)?.data.route).toBe("/about.html");

    // Simulate external rename in Console or pages_manage to /team
    const existing = records.get(defaultId)!;
    records.set(defaultId, {
      ...existing,
      version: existing.version + 1,
      data: { ...existing.data, route: "/team", slug: "team" },
    });

    // Plain re-push with unchanged body skips cleanly
    const unchanged = await pushPagesDirectory(connection, "db_1", workDir);
    expect(unchanged.uploaded).toBe(0);
    expect(unchanged.unchanged).toBe(1);
    expect(records.get(defaultId)?.data.route).toBe("/team");
    expect(records.get(defaultId)?.data.slug).toBe("team");

    // Plain re-push after body edit updates in place preserving route & slug
    await writeFile(join(workDir, "about.html"), htmlV2, "utf8");
    calls.length = 0;
    const updated = await pushPagesDirectory(connection, "db_1", workDir);
    expect(updated.uploaded).toBe(1);
    expect(updated.routes).toEqual(["/team"]);
    expect(records.size).toBe(1);
    expect(records.get(defaultId)?.data.body).toBe(htmlV2);
    expect(records.get(defaultId)?.data.route).toBe("/team");
    expect(records.get(defaultId)?.data.slug).toBe("team");

    const mutateCall = calls.find((c) => c.tool === "records_mutate");
    const ops = (mutateCall?.args.operations ?? []) as BatchOperation[];
    expect(ops).toHaveLength(1);
    expect(ops[0]?.op).toBe("update");
    if (ops[0]?.op === "update") {
      expect(ops[0].data.route).toBe("/team");
      expect(ops[0].data.slug).toBeUndefined();
    }

    // Explicit route match takes precedence over deterministic ID fallback
    await writeFile(join(workDir, "team"), htmlV1, "utf8");
    await expect(pushPagesDirectory(connection, "db_1", workDir)).rejects.toMatchObject({
      code: "INVALID_QUERY",
    } satisfies Partial<FlamingoError>);
  });

  it("round-trips page titles and slugs cleanly through pullProject -> syncProject", async () => {
    const { connection } = createMockPagesConnection([
      {
        id: "pg_home",
        path: `${LEGACY_PAGES_COLLECTION}/pg_home`,
        collection: LEGACY_PAGES_COLLECTION,
        version: 1,
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
        ownerId: "usr_1",
        sessionId: null,
        createdBy: null,
        updatedBy: null,
        data: {
          route: "/index.html",
          title: "Explainer Doc",
          contentType: "text/html; charset=utf-8",
          cacheControl: "private, no-store",
          body: htmlV1,
        },
      },
      {
        id: "pg_guide",
        path: `${LEGACY_PAGES_COLLECTION}/pg_guide`,
        collection: LEGACY_PAGES_COLLECTION,
        version: 1,
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
        ownerId: "usr_1",
        sessionId: null,
        createdBy: null,
        updatedBy: null,
        data: {
          route: "/rollout-guide",
          title: "Rollout Guide",
          slug: "rollout-guide",
          contentType: "text/html; charset=utf-8",
          cacheControl: "private, no-store",
          body: htmlV2,
        },
      },
    ]);

    const pulled = await pullProject(connection, "db_1", workDir);
    const rawManifest = await readFile(pulled.manifestPath, "utf8");
    const manifest = DatabaseProjectManifestSchema.parse(parseJsonc(rawManifest, pulled.manifestPath));
    expect(manifest.pages?.routes?.["/index.html"]).toEqual({ title: "Explainer Doc" });
    expect(manifest.pages?.routes?.["/rollout-guide"]).toEqual({
      title: "Rollout Guide",
      slug: "rollout-guide",
      contentType: "text/html; charset=utf-8",
    });

    const synced = await syncProject(connection, "db_1", workDir, { dryRun: true });
    expect(synced.hasChanges).toBe(false);
    expect(synced.pages?.uploaded).toBe(0);
    expect(synced.pages?.unchanged).toBe(2);
  });

  it("rejects unsafe dotfiles, ignored directories, and special segments in pullPagesDirectory without writing any files", async () => {
    const makePageRecord = (id: string, route: string, body: string): RecordEnvelope => ({
      id,
      path: `${LEGACY_PAGES_COLLECTION}/${id}`,
      collection: LEGACY_PAGES_COLLECTION,
      version: 1,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      ownerId: "usr_1",
      sessionId: null,
      createdBy: null,
      updatedBy: null,
      data: {
        route,
        contentType: "text/plain; charset=utf-8",
        body,
      },
    });

    const unsafeRoutes = [
      "/.git/config",
      "/.envrc",
      "/.vscode/tasks.json",
      "/node_modules/.bin/tool",
      "/NODE_MODULES/pkg/index.js",
      "/node_modules./pkg/index.js",
      "/node_modules /pkg/index.js",
      "/NODE_M~1/pkg/index.js",
      "/sub/NUL.txt",
      "/sub/CON",
      "/sub/.npmrc",
      "/Thumbs.db",
      "/thumbs.db",
      "/foo\\bar",
      "/foo\0bar",
      "/sub/stream:ads",
    ];

    for (const unsafeRoute of unsafeRoutes) {
      const targetDir = await mkdtemp(join(tmpdir(), "flamingo-pages-unsafe-"));
      try {
        const { connection } = createMockPagesConnection([
          makePageRecord("pg_valid", "/index.html", htmlV1),
          makePageRecord("pg_evil", unsafeRoute, "malicious payload"),
        ]);

        await expect(pullPagesDirectory(connection, "db_1", targetDir)).rejects.toMatchObject({
          code: "INVALID_QUERY",
        } satisfies Partial<FlamingoError>);

        // Planning must reject before writing anything — even valid sibling pages.
        expect(await readdir(targetDir)).toEqual([]);
      } finally {
        await rm(targetDir, { recursive: true, force: true });
      }
    }
  });

  it("preserves dotfiles and node_modules directories when pulling with --clean", async () => {
    await mkdir(join(workDir, ".git"), { recursive: true });
    await writeFile(join(workDir, ".git", "config"), "[core]\n", "utf8");
    await writeFile(join(workDir, ".envrc"), "export FOO=1\n", "utf8");
    await mkdir(join(workDir, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(workDir, "node_modules", "pkg", "index.js"), "module.exports = {};\n", "utf8");
    await writeFile(join(workDir, "stale.html"), "<h1>old</h1>", "utf8");

    const { connection } = createMockPagesConnection([
      {
        id: "pg_home",
        path: `${LEGACY_PAGES_COLLECTION}/pg_home`,
        collection: LEGACY_PAGES_COLLECTION,
        version: 1,
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
        ownerId: "usr_1",
        sessionId: null,
        createdBy: null,
        updatedBy: null,
        data: {
          route: "/index.html",
          contentType: "text/html; charset=utf-8",
          body: htmlV1,
        },
      },
    ]);

    const res = await pullPagesDirectory(connection, "db_1", workDir, { clean: true });
    expect(res.pulled).toBe(1);
    expect(res.removed).toBe(1);
    expect(await readFile(join(workDir, ".git", "config"), "utf8")).toBe("[core]\n");
    expect(await readFile(join(workDir, ".envrc"), "utf8")).toBe("export FOO=1\n");
    expect(await readFile(join(workDir, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = {};\n");
  });
});
