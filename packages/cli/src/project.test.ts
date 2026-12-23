import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "@flamingo/core";
import {
  FlamingoError,
  parseJsonc,
  resolveOrgTheme,
  type ActiveRulesBundle,
  type DatabaseTemplateInfo,
  type InstalledBinding,
  type RecordEnvelope,
  type RulesDiagnostic,
} from "@flamingo/protocol";
const LEGACY_PAGES_COLLECTION = "flamingo:pages";
import { runCli, type TransportFactory } from "./cli.ts";
import { deriveProjectDatabaseName } from "./commands/workflows/project.ts";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";

const AUTH = {
  orgId: "tnt_proj",
  principalType: "user" as const,
  uid: "usr_owner",
  issuer: null,
  member: { id: "mem_1", roles: ["admin"], dbGrants: ["*"] },
  dbRoles: ["owner"],
  agent: null,
  session: null,
  claims: {},
  scopes: ["*"],
};

interface MockDbState {
  id: string;
  name: string;
  rules: ActiveRulesBundle;
  apis: Map<string, Record<string, unknown>>;
  bindings: Map<string, InstalledBinding>;
  records: Map<string, RecordEnvelope>;
  assets: Map<string, { bytes: Uint8Array; mimeType: string; sha256: string }>;
  template: DatabaseTemplateInfo | null;
  checkpoints: Array<{ id: string; label?: string }>;
  calls: string[];
  /** Set to make `rules_plan` refuse the bundle with these diagnostics. */
  planDiagnostics?: RulesDiagnostic[];
}

function makeMockBackend() {
  let dbCounter = 1;
  let assetCounter = 1;
  let cpCounter = 1;
  const dbs = new Map<string, MockDbState>();

  const createMockDb = (id: string, name: string): MockDbState => {
    const state: MockDbState = {
      id,
      name,
      rules: {
        version: 1,
        rules: "match /{document=**} {\n  allow read: if request.auth != null;\n}\n",
        ast: { functions: [], matches: [] } as unknown as ActiveRulesBundle["ast"],
        indexes: [],
        indexedFields: [],
        fullTextFields: [],
        vectorFields: [],
      },
      apis: new Map(),
      bindings: new Map(),
      records: new Map(),
      assets: new Map(),
      template: null,
      checkpoints: [],
      calls: [],
    };
    dbs.set(id, state);
    return state;
  };

  createMockDb("db_live", "live-app");

  const getDb = (id: string): MockDbState => {
    const db = dbs.get(id);
    if (!db) throw new FlamingoError("NOT_FOUND", `Database '${id}' not found.`);
    return db;
  };

  const expandRecord = (db: MockDbState, rec: RecordEnvelope): RecordEnvelope => {
    const data: Record<string, unknown> = { ...rec.data };
    if (data.asset && typeof data.asset === "object" && "$asset" in data.asset) {
      const assetId = (data.asset as { $asset: string }).$asset;
      const a = db.assets.get(assetId);
      if (a) {
        data.asset = {
          $asset: assetId,
          url: `https://assets.test/${db.id}/${assetId}`,
          expiresAt: "2099-01-01T00:00:00.000Z",
          sizeBytes: a.bytes.byteLength,
          mimeType: a.mimeType,
          sha256: a.sha256,
        };
      }
    }
    return { ...rec, data };
  };

  const backend: Partial<FlamingoBackend> = {
    orgThemeGet: async () => resolveOrgTheme(null),
    orgOverview: async () => ({
      orgId: "tnt_proj",
      name: "Project Org",
      plan: "free",
      oidcProviders: [],
      agents: [],
      folders: [],
      quota: {
        opsLimit: 10000,
        opsUsed: 0,
        opsRemaining: 10000,
        storageBytesLimit: 10_000_000,
        storageBytesUsed: 0,
        resetsAt: "2099-01-01T00:00:00.000Z",
      },
      databases: [...dbs.values()].map((d) => ({
        id: d.id,
        orgId: "tnt_proj",
        name: d.name,
        ownerId: "usr_owner",
        createdAt: "2026-01-01T00:00:00.000Z",
        rulesVersion: d.rules.version,
      })),
    }),
    databaseCreate: async (_auth, input) => {
      const id = `db_created_${dbCounter++}`;
      const db = createMockDb(id, input.name ?? "unnamed");
      db.calls.push("database_create");
      return {
        id,
        orgId: "tnt_proj",
        name: db.name,
        ownerId: "usr_owner",
        createdAt: "2026-01-01T00:00:00.000Z",
        rulesVersion: 1,
      };
    },
    databaseCheckpoint: async (_auth, input) => {
      const db = getDb(input.databaseId);
      const cp = { id: `cp_${cpCounter++}`, label: input.label };
      db.checkpoints.push(cp);
      db.calls.push("database_checkpoint");
      return {
        checkpointId: cp.id,
        bookmark: `bm_${cp.id}`,
        ...(cp.label ? { label: cp.label } : {}),
        createdAt: "2026-01-01T00:00:00.000Z",
      };
    },
    rulesGet: async (_auth, input) => {
      const db = getDb(input.databaseId);
      return db.rules;
    },
    apisList: async (_auth, input) => {
      const db = getDb(input.databaseId);
      return {
        callbackUrl: "https://flamingo.test/v1/apis/oauth/callback",
        apis: [...db.apis.entries()].map(([id, data]) => ({ id, ...data })),
      };
    },
    bindingsList: async (_auth, input) => ({
      bindings: [...getDb(input.databaseId).bindings.values()].sort((a, b) => a.name.localeCompare(b.name)),
    }),
    templatesList: async () => [...dbs.values()].map((d) => d.template).filter(Boolean) as DatabaseTemplateInfo[],
    databaseTemplateSet: async (_auth, input) => {
      const db = getDb(input.databaseId);
      db.calls.push("database_template_set");
      if (input.template === null) {
        db.template = null;
        return null;
      }
      db.template = {
        orgId: "tnt_proj",
        databaseId: db.id,
        title: input.template.title,
        description: input.template.description ?? "",
        visibility: "org",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      return db.template;
    },
    assetsUpload: async (_auth, input) => {
      const db = getDb(input.databaseId);
      const assetId = `ast_${assetCounter++}`;
      const bytes = input.contentBase64 ? Buffer.from(input.contentBase64, "base64") : new Uint8Array(0);
      const sha = await sha256Hex(bytes);
      db.assets.set(assetId, { bytes: new Uint8Array(bytes), mimeType: input.mimeType, sha256: sha });
      return { assetId, status: "staged_verified", sizeBytes: bytes.byteLength, sha256: sha };
    },
    recordsQuery: async (_auth, input) => {
      const db = getDb(input.databaseId);
      const col = input.query.collection;
      const matches = [...db.records.values()]
        .filter((r) => r.collection === col)
        .map((r) => expandRecord(db, r));
      return {
        records: matches,
        nextCursor: null,
        ops: { read: matches.length, write: 0, delete: 0, quotaRemaining: 1000 },
      };
    },
    recordsMutate: async (_auth, input) => {
      const db = getDb(input.databaseId);
      db.calls.push("records_mutate");
      const results: unknown[] = [];
      for (const op of input.operations) {
        if (op.op === "create") {
          const id = op.id ?? `rec_${db.records.size + 1}`;
          const path = `${op.collection}/${id}`;
          const rec: RecordEnvelope = {
            id,
            path,
            collection: op.collection,
            version: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            ownerId: "usr_owner",
            sessionId: null,
            createdBy: null,
            updatedBy: null,
            data: { ...op.data },
          };
          db.records.set(path, rec);
          results.push(expandRecord(db, rec));
        } else if (op.op === "update") {
          const prev = db.records.get(op.path);
          if (!prev) throw new FlamingoError("NOT_FOUND", `Record '${op.path}' not found`);
          const nextData = { ...prev.data };
          for (const [k, v] of Object.entries(op.data)) {
            if (v && typeof v === "object" && "$unset" in v) delete nextData[k];
            else nextData[k] = v;
          }
          const rec: RecordEnvelope = { ...prev, version: prev.version + 1, data: nextData };
          db.records.set(op.path, rec);
          results.push(expandRecord(db, rec));
        } else if (op.op === "delete") {
          db.records.delete(op.path);
          results.push({ deleted: true, path: op.path });
        }
      }
      return { results };
    },
  };

  const transport: TransportFactory = async () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    const mcp = createFlamingoMcpServer({ backend: backend as FlamingoBackend, auth: AUTH });
    await mcp.connect(server);
    return client;
  };

  const mockFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const match = /^https:\/\/assets\.test\/([^/]+)\/([^/]+)$/.exec(url);
    if (!match) return new Response("not found", { status: 404 });
    const db = dbs.get(match[1]!);
    const asset = db?.assets.get(match[2]!);
    if (!asset) return new Response("not found", { status: 404 });
    return new Response(new Uint8Array(asset.bytes), { status: 200, headers: { "Content-Type": asset.mimeType } });
  };

  return { dbs, transport, mockFetch };
}

describe("flamingo project format (flamingo.jsonc): init, sync, diff, pull", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "flamingo-proj-test-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function run(
    argv: string[],
    opts: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      transport?: TransportFactory;
      fetch?: typeof globalThis.fetch;
      isInteractive?: boolean;
      confirm?: (prompt: string) => Promise<boolean>;
    } = {},
  ) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, {
      io: {
        stdout: (m) => out.push(m),
        stderr: (m) => err.push(m),
        env: { FLAMINGO_CONFIG_DIR: join(tmpDir, ".cfg"), FLAMINGO_URL: "http://127.0.0.1:8787", ...opts.env },
        cwd: opts.cwd ?? tmpDir,
        isInteractive: opts.isInteractive,
        confirm: opts.confirm,
      },
      transport: opts.transport,
      fetch: opts.fetch,
    });
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  }

  it("scaffolds a JSONC project with `flamingo init`, syncs to live DB with checkpoint, and is idempotent", async () => {
    const mock = makeMockBackend();
    const projectDir = join(tmpDir, "my-board");

    // 1. Scaffold with `flamingo init`
    const initRes = await run(["init", projectDir]);
    expect(initRes.code).toBe(0);
    const initJson = JSON.parse(initRes.stdout) as { files: string[] };
    expect(initJson.files).toContain("flamingo.jsonc");
    expect(initJson.files).toContain("flamingo.rules");
    expect(initJson.files).toContain("pages/index.html");

    const rawManifest = await readFile(join(projectDir, "flamingo.jsonc"), "utf8");
    expect(rawManifest).toContain("// Flamingo database project manifest");
    expect(parseJsonc<{ schemaVersion: number }>(rawManifest)).toMatchObject({
      schemaVersion: 1,
    });

    // Add a binary asset, an embed page with per-route override, and an API with $secretEnv
    await writeFile(join(projectDir, "pages", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    await writeFile(join(projectDir, "pages", "embed.html"), "<!doctype html><h1>Embed</h1>\n");
    await mkdir(join(projectDir, "apis"), { recursive: true });
    await writeFile(
      join(projectDir, "apis", "github.jsonc"),
      `// GitHub OAuth API
{
  "name": "GitHub",
  "hosts": ["api.github.com"],
  "auth": {
    "type": "oauth2",
    "preset": "github",
    "clientId": "Iv1.abc",
    "clientSecret": { "$secretEnv": "GH_SECRET" },
  },
}
`,
    );
    await writeFile(
      join(projectDir, "flamingo.jsonc"),
      `// Updated project manifest
{
  "schemaVersion": 1,
  "name": "my-board",
  "rules": "flamingo.rules",
  "indexedFields": [
    { "match": "tasks/{taskId}", "fields": ["status"] },
  ],
  "pages": {
    "dir": "pages",
    "spa": true,
    "theme": "flamingo",
    "routes": {
      "/embed.html": { "hideChrome": true, "theme": "none" },
    },
  },
  "apis": "apis",
}
`,
    );

    // 2. `flamingo diff --exit-code` reports changes and returns exit code 2 without mutating
    const diffBefore = await run(["diff", projectDir, "--db", "db_live", "--exit-code"], {
      transport: mock.transport,
      fetch: mock.mockFetch,
      env: { GH_SECRET: "super-secret-value-9999" },
    });
    expect(diffBefore.code).toBe(2);
    const diffJson = JSON.parse(diffBefore.stdout) as { hasChanges: boolean; dryRun: boolean; pages: { uploaded: number } };
    expect(diffJson.hasChanges).toBe(true);
    expect(diffJson.dryRun).toBe(true);
    expect(diffJson.pages.uploaded).toBe(4);
    expect(mock.dbs.get("db_live")!.checkpoints.length).toBe(0);

    // 3. `flamingo sync` without a Git remote refuses declarative config mutation and directs users to Git push
    const configBlocked = await run(["sync", projectDir, "--db", "db_live"], {
      transport: mock.transport,
      fetch: mock.mockFetch,
      env: { GH_SECRET: "super-secret-value-9999" },
    });
    expect(configBlocked.code).toBe(1);
    expect(configBlocked.stderr).toContain("deployed via Git");

    // 4. `flamingo sync --only pages` takes an automatic safety checkpoint and applies pages
    const syncPages = await run(["sync", projectDir, "--db", "db_live", "--only", "pages"], {
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(syncPages.code, syncPages.stderr).toBe(0);
    const syncPagesJson = JSON.parse(syncPages.stdout) as {
      hasChanges: boolean;
      checkpointId?: string;
      pages: { uploaded: number };
    };
    expect(syncPagesJson.hasChanges).toBe(true);
    expect(syncPagesJson.checkpointId).toBe("cp_2");
    expect(syncPagesJson.pages.uploaded).toBe(4);

    // Verify per-route override reached flamingo:pages
    const liveDb = mock.dbs.get("db_live")!;
    const embedRec = [...liveDb.records.values()].find((r) => r.collection === LEGACY_PAGES_COLLECTION && r.data.route === "/embed.html");
    expect(embedRec?.data.hideChrome).toBe(true);
    expect(embedRec?.data.theme).toBe("none");

    // Simulate Git-deployed rules + API (with masked secret hint) on live DB, then verify pull & diff
    liveDb.rules = {
      ...liveDb.rules,
      version: 2,
      rules: await readFile(join(projectDir, "flamingo.rules"), "utf8"),
      indexedFields: [{ match: "tasks/{taskId}", fields: ["status"] }],
    };
    liveDb.apis.set("github", {
      name: "GitHub",
      hosts: ["api.github.com"],
      paths: ["/"],
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      auth: {
        type: "oauth2",
        preset: "github",
        clientId: "Iv1.abc",
        clientSecret: { $secret: true, hint: "…9999", setAt: "2026-01-01T00:00:00.000Z" },
        scopes: [],
        tokens: "viewer",
      },
    });

    // 5. `flamingo pull` into a brand-new directory reproduces the entire project and diffs cleanly!
    const pulledDir = join(tmpDir, "pulled-board");
    const pullRes = await run(["pull", pulledDir, "--db", "db_live"], {
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(pullRes.code).toBe(0);
    const pullJson = JSON.parse(pullRes.stdout) as { pagesPulled: number; apisPulled: string[] };
    expect(pullJson.pagesPulled).toBe(4);
    expect(pullJson.apisPulled).toEqual(["github"]);

    // Pulled API JSONC redacted the secret to null
    const pulledApiRaw = await readFile(join(pulledDir, "apis", "github.jsonc"), "utf8");
    expect(pulledApiRaw).not.toContain("super-secret-value-9999");
    expect(parseJsonc<{ auth: { clientSecret: null } }>(pulledApiRaw).auth.clientSecret).toBeNull();

    // `flamingo diff --exit-code` on the pulled directory (using its auto-written .flamingo.json!) is clean!
    const diffPulled = await run(["diff", "--exit-code"], {
      cwd: pulledDir,
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(diffPulled.code).toBe(0);
    expect(JSON.parse(diffPulled.stdout).hasChanges).toBe(false);
  });

  it("supports `flamingo sync --create --seed` for pages and seed documents", async () => {
    const mock = makeMockBackend();
    const projectDir = join(tmpDir, "seeded-app");
    await mkdir(join(projectDir, "pages"), { recursive: true });
    await writeFile(
      join(projectDir, "flamingo.jsonc"),
      `{
  "schemaVersion": 1,
  "name": "seeded-app",
  "pages": { "dir": "pages", "spa": true },
  "seed": "seed.jsonc",
}
`,
    );
    await writeFile(join(projectDir, "pages", "index.html"), "<!doctype html><h1>Seeded</h1>\n");
    await writeFile(
      join(projectDir, "seed.jsonc"),
      `// Initial seed data
{
  "documents": [
    { "collection": "channels", "id": "general", "data": { "title": "General" } },
  ],
}
`,
    );

    const createSync = await run(["sync", projectDir, "--create", "--seed"], {
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(createSync.code, createSync.stderr).toBe(0);
    const createdJson = JSON.parse(createSync.stdout) as {
      databaseId: string;
      createdDatabase: boolean;
      seed: { created: number; skipped: number };
    };
    expect(createdJson.createdDatabase).toBe(true);
    expect(createdJson.databaseId).toBe("db_created_1");
    expect(createdJson.seed).toEqual({ created: 1, skipped: 0, total: 1 });

    // .flamingo.json was bound automatically; re-running --seed skips existing doc
    const reseed = await run(["sync", "--seed"], {
      cwd: projectDir,
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(reseed.code).toBe(0);
    expect(JSON.parse(reseed.stdout).seed).toEqual({ created: 0, skipped: 1, total: 1 });
  });

  it("diffs and pulls stored bindings (TypeScript modules in bindings/)", async () => {
    const mock = makeMockBackend();
    const projectDir = join(tmpDir, "tasks-app");
    await mkdir(join(projectDir, "bindings"), { recursive: true });
    const TASK_LIST_SOURCE = "export default class Tasks { async open(): Promise<string[]> { return []; } }\n";
    const NOTES_SOURCE = "export default class Notes { async all() { return []; } }\n";
    await writeFile(join(projectDir, "bindings", "tasks.ts"), TASK_LIST_SOURCE);
    await writeFile(join(projectDir, "bindings", "notes.js"), NOTES_SOURCE);
    const manifest = (bindings: Record<string, unknown>) =>
      writeFile(join(projectDir, "flamingo.jsonc"), JSON.stringify({ schemaVersion: 1, name: "tasks-app", bindings }, null, 2));
    const tasks = { description: "Tasks, as objects.", source: "bindings/tasks.ts" };
    await manifest({ TASK_LIST: tasks, NOTES: { description: "Notes.", source: "bindings/notes.js" } });
    const live = mock.dbs.get("db_live")!;

    // `diff` plans both installs without touching the database.
    const diff = await run(["diff", projectDir, "--db", "db_live", "--exit-code"], { transport: mock.transport, fetch: mock.mockFetch });
    expect(diff.code).toBe(2);
    expect(JSON.parse(diff.stdout).bindings).toEqual({ installed: ["NOTES", "TASK_LIST"], unchanged: [], removed: [] });
    expect(live.bindings.size).toBe(0);

    // Populate live Git-deployed binding and verify `pull` reproduces it cleanly.
    live.bindings.set("TASK_LIST", {
      name: "TASK_LIST",
      description: "Tasks, as objects.",
      source: TASK_LIST_SOURCE.replace("[];", '["t1"];'),
      version: 2,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    const pulledDir = join(tmpDir, "pulled-tasks");
    const pull = await run(["pull", pulledDir, "--db", "db_live"], { transport: mock.transport, fetch: mock.mockFetch });
    expect(pull.code).toBe(0);
    expect(JSON.parse(pull.stdout).bindingsPulled).toEqual(["TASK_LIST"]);
    expect(await readFile(join(pulledDir, "bindings", "task-list.ts"), "utf8")).toBe(TASK_LIST_SOURCE.replace("[];", '["t1"];'));
    expect(parseJsonc<{ bindings: unknown }>(await readFile(join(pulledDir, "flamingo.jsonc"), "utf8")).bindings).toEqual({
      TASK_LIST: { ...tasks, source: "bindings/task-list.ts" },
    });
    const diffPulled = await run(["diff", "--exit-code"], { cwd: pulledDir, transport: mock.transport, fetch: mock.mockFetch });
    expect(diffPulled.code).toBe(0);

    // A module the manifest names but the directory lacks fails before anything is sent.
    await manifest({ TASK_LIST: tasks, GONE: { description: "Missing.", source: "bindings/gone.js" } });
    const missing = await run(["sync", projectDir, "--db", "db_live"], { transport: mock.transport, fetch: mock.mockFetch });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Binding 'GONE' source file 'bindings/gone.js' not found");
  });

  it("stops a sync whose rules fail offline validation before any checkpoint or change", async () => {
    const mock = makeMockBackend();
    const projectDir = join(tmpDir, "invalid-rules-app");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "flamingo.jsonc"), `{ "schemaVersion": 1, "name": "invalid-rules-app", "rules": "flamingo.rules" }\n`);
    await writeFile(join(projectDir, "flamingo.rules"), "match /notes/{noteId} {\n  allow read: if @@@;\n}\n");
    const live = mock.dbs.get("db_live")!;

    const blocked = await run(["sync", projectDir, "--db", "db_live"], { transport: mock.transport, fetch: mock.mockFetch });
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain("INVALID_RULES");
    expect(live.checkpoints).toEqual([]);
  });

  it("diffs and pulls connection-backed APIs", async () => {
    const mock = makeMockBackend();
    const pullDir = join(tmpDir, "conn-pulled");
    const live = mock.dbs.get("db_live")!;
    live.apis.set("github", {
      name: "GitHub",
      hosts: ["api.github.com"],
      paths: ["/"],
      methods: ["GET"],
      auth: { type: "connection", name: "github", scopes: ["repo"], tools: [] },
    });

    // Pull should reproduce the connection-backed API on disk
    const pull = await run(["pull", pullDir, "--db", "db_live"], {
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(pull.code).toBe(0);
    const pulledApiRaw = await readFile(join(pullDir, "apis", "github.jsonc"), "utf8");
    expect(pulledApiRaw).toContain('"type": "connection"');
    expect(pulledApiRaw).toContain('"name": "github"');

    // Re-diffing the pulled project should also report zero changes
    const pulledDiff = await run(["diff", pullDir, "--db", "db_live", "--only", "apis"], {
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(pulledDiff.code).toBe(0);
    expect(JSON.parse(pulledDiff.stdout).hasChanges).toBe(false);
  });

  it("derives project database names from both POSIX and Windows paths (L4)", () => {
    expect(deriveProjectDatabaseName("C:\\Users\\alice\\my-app")).toBe("my-app");
    expect(deriveProjectDatabaseName("C:\\Users\\alice\\my-app\\")).toBe("my-app");
    expect(deriveProjectDatabaseName("C:/Users/alice/my-app/")).toBe("my-app");
    expect(deriveProjectDatabaseName("/Users/alice/my-app")).toBe("my-app");
    expect(deriveProjectDatabaseName("/Users/alice/my-app/")).toBe("my-app");
    expect(deriveProjectDatabaseName("my-app")).toBe("my-app");
    expect(deriveProjectDatabaseName("C:\\")).toBe("flamingo-app");
    expect(deriveProjectDatabaseName("/")).toBe("flamingo-app");
    expect(deriveProjectDatabaseName("")).toBe("flamingo-app");
  });
});
