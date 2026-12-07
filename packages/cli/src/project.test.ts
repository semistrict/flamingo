import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lintPageHtml, sha256Hex } from "@flamingo/core";
import {
  FlamingoError,
  parseJsonc,
  parseToolDefinition,
  RESERVED_PAGES_COLLECTION,
  RESERVED_TOOLS_COLLECTION,
  type ActiveRulesBundle,
  type DatabaseTemplateInfo,
  type InstalledExtensionRecord,
  type RecordEnvelope,
  type RulesDiagnostic,
} from "@flamingo/protocol";
import { runCli, type TransportFactory } from "./cli.ts";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";

const AUTH = {
  orgId: "tnt_proj",
  principalType: "user" as const,
  uid: "usr_owner",
  issuer: null,
  member: { id: "mem_1", roles: ["admin"], dbGrants: ["*"] },
  dbRoles: ["owner", "developer"],
  agent: null,
  session: null,
  claims: {},
  scopes: ["*"],
};

interface MockDbState {
  id: string;
  name: string;
  rules: ActiveRulesBundle;
  extensions: Map<string, InstalledExtensionRecord>;
  apis: Map<string, Record<string, unknown>>;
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

  const makeExtensionRecord = (src: string): InstalledExtensionRecord => {
    const id = src.includes("/") ? "custom-ext" : src;
    return {
      id,
      name: id,
      version: "1.0.0",
      description: null,
      sha256: "a".repeat(64),
      namespace: `ext:${id}`,
      scope: "database",
      sourceUrl: src.startsWith("http") ? src : null,
      installedAt: "2026-01-01T00:00:00.000Z",
      installedBy: "usr_owner",
      manifest: {
        id,
        name: id,
        version: "1.0.0",
        permissions: ["db:namespace"],
        surfaces: {},
      },
      rules: null,
      agentGuide: null,
    };
  };

  const createMockDb = (id: string, name: string, extensions?: string[]): MockDbState => {
    const extMap = new Map<string, InstalledExtensionRecord>();
    for (const src of extensions ?? []) {
      const rec = makeExtensionRecord(src);
      extMap.set(rec.id, rec);
    }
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
      extensions: extMap,
      apis: new Map(),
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
      const db = createMockDb(id, input.name ?? "unnamed", input.extensions);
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
    extensionsList: async (_auth, input) => {
      const db = getDb(input.databaseId!);
      return { extensions: [...db.extensions.values()], featured: [], agents: [] };
    },
    extensionsInstall: async (_auth, input) => {
      const db = getDb(input.databaseId!);
      db.calls.push("extensions_install");
      const rec = makeExtensionRecord(input.source);
      db.extensions.set(rec.id, rec);
      return rec;
    },
    extensionsRemove: async (_auth, input) => {
      const db = getDb(input.databaseId!);
      db.calls.push("extensions_remove");
      return { removed: db.extensions.delete(input.extensionId), extensionId: input.extensionId };
    },
    rulesGet: async (_auth, input) => {
      const db = getDb(input.databaseId);
      return db.rules;
    },
    rulesPlan: async (_auth, input) => {
      const db = getDb(input.databaseId);
      db.calls.push("rules_plan");
      if (db.planDiagnostics) return { valid: false, diagnostics: db.planDiagnostics, indexCount: 0, indexedFieldCount: 0 };
      return {
        valid: true,
        diagnostics: [],
        indexCount: input.bundle.indexes?.length ?? 0,
        indexedFieldCount: input.bundle.indexedFields?.length ?? 0,
      };
    },
    rulesApply: async (_auth, input) => {
      const db = getDb(input.databaseId);
      db.calls.push("rules_apply");
      db.rules = {
        ...db.rules,
        version: db.rules.version + 1,
        rules: typeof input.bundle.rules === "string" ? input.bundle.rules : db.rules.rules,
        indexes: (input.bundle.indexes ?? []).map((idx) => ({
          ...idx,
          collectionGroup: Boolean(idx.collectionGroup),
          fields: idx.fields.map((f) => ({ field: f.field, dir: f.dir ?? "asc" })),
        })),
        indexedFields: input.bundle.indexedFields ?? [],
        fullTextFields: input.bundle.fullTextFields ?? [],
        vectorFields: (input.bundle.vectorFields ?? []).map((v) => ({
          match: v.match,
          fields: Object.fromEntries(
            Object.entries(v.fields).map(([k, spec]) => [k, { dimensions: spec.dimensions, metric: spec.metric ?? "cosine" }]),
          ),
        })),
      };
      return { version: db.rules.version };
    },
    apisList: async (_auth, input) => {
      const db = getDb(input.databaseId);
      return {
        callbackUrl: "https://flamingo.test/v1/apis/oauth/callback",
        apis: [...db.apis.entries()].map(([id, data]) => ({ id, ...data })),
      };
    },
    apisInstall: async (_auth, input) => {
      const db = getDb(input.databaseId);
      db.calls.push(`apis_install:${input.id}`);
      const existing = db.apis.get(input.id);
      const transformSecrets = (val: unknown, prev: unknown): unknown => {
        if (val && typeof val === "object" && !Array.isArray(val)) {
          const obj = val as Record<string, unknown>;
          if ("$secret" in obj && typeof obj.$secret === "string") {
            return { $secret: true, hint: `…${obj.$secret.slice(-4)}`, setAt: "2026-01-01T00:00:00.000Z" };
          }
          if ("$secret" in obj && obj.$secret === true) {
            if (!prev || typeof prev !== "object" || (prev as Record<string, unknown>).$secret !== true) {
              throw new FlamingoError("INVALID_QUERY", "Tried to keep missing secret");
            }
            return prev;
          }
          const prevObj = prev && typeof prev === "object" ? (prev as Record<string, unknown>) : {};
          return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, transformSecrets(v, prevObj[k])]));
        }
        return val;
      };
      const stored = transformSecrets(input.api, existing) as Record<string, unknown>;
      db.apis.set(input.id, stored);
      return { id: input.id, path: `flamingo:apis/${input.id}`, api: stored, unsetSecrets: [] };
    },
    apisRemove: async (_auth, input) => {
      const db = getDb(input.databaseId);
      db.calls.push(`apis_remove:${input.id}`);
      db.apis.delete(input.id);
      return { deleted: true, path: `flamingo:apis/${input.id}` };
    },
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
    toolsInstall: async (_auth, input) => {
      const db = getDb(input.databaseId);
      db.calls.push(`tools_install:${input.name}`);
      const path = `${RESERVED_TOOLS_COLLECTION}/${input.name}`;
      const prev = db.records.get(path);
      db.records.set(path, {
        id: input.name,
        path,
        collection: RESERVED_TOOLS_COLLECTION,
        version: (prev?.version ?? 0) + 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ownerId: "usr_owner",
        sessionId: null,
        createdBy: null,
        updatedBy: null,
        data: parseToolDefinition(input.name, input.tool),
      });
      return { name: input.name, path };
    },
    toolsCall: async (_auth, input) => {
      getDb(input.databaseId).calls.push(`tools_call:${input.name}:${JSON.stringify(input.input)}`);
      return { result: 2 };
    },
    toolsRemove: async (_auth, input) => {
      const db = getDb(input.databaseId);
      db.calls.push(`tools_remove:${input.name}`);
      db.records.delete(`${RESERVED_TOOLS_COLLECTION}/${input.name}`);
      return { deleted: true, path: `${RESERVED_TOOLS_COLLECTION}/${input.name}` };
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
    } = {},
  ) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, {
      io: {
        stdout: (m) => out.push(m),
        stderr: (m) => err.push(m),
        env: { FLAMINGO_CONFIG_DIR: join(tmpDir, ".cfg"), ...opts.env },
        cwd: opts.cwd ?? tmpDir,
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
    const initRes = await run(["init", projectDir, "--comments"]);
    expect(initRes.code).toBe(0);
    const initJson = JSON.parse(initRes.stdout) as { files: string[] };
    expect(initJson.files).toContain("flamingo.jsonc");
    expect(initJson.files).toContain("flamingo.rules");
    expect(initJson.files).toContain("pages/index.html");

    const rawManifest = await readFile(join(projectDir, "flamingo.jsonc"), "utf8");
    expect(rawManifest).toContain("// Flamingo database project manifest");
    expect(parseJsonc<{ schemaVersion: number; extensions: string[] }>(rawManifest)).toMatchObject({
      schemaVersion: 1,
      extensions: ["comments"],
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
  "extensions": ["comments"],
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

    // 3. `flamingo sync` takes an automatic safety checkpoint and applies all sections
    const sync1 = await run(["sync", projectDir, "--db", "db_live"], {
      transport: mock.transport,
      fetch: mock.mockFetch,
      env: { GH_SECRET: "super-secret-value-9999" },
    });
    expect(sync1.code).toBe(0);
    const sync1Json = JSON.parse(sync1.stdout) as {
      hasChanges: boolean;
      checkpointId?: string;
      rules: { applied: boolean; version: number };
      extensions: { applied: boolean; installed: string[] };
      apis: { installed: string[] };
      pages: { uploaded: number };
    };
    expect(sync1Json.hasChanges).toBe(true);
    expect(sync1Json.checkpointId).toBe("cp_1");
    expect(sync1Json.rules.applied).toBe(true);
    expect(sync1Json.extensions.applied).toBe(true);
    expect(sync1Json.extensions.installed).toEqual(["comments"]);
    expect(sync1Json.apis.installed).toEqual(["github"]);
    expect(sync1Json.pages.uploaded).toBe(4);

    // Verify per-route override reached flamingo:pages
    const liveDb = mock.dbs.get("db_live")!;
    const embedRec = [...liveDb.records.values()].find((r) => r.collection === RESERVED_PAGES_COLLECTION && r.data.route === "/embed.html");
    expect(embedRec?.data.hideChrome).toBe(true);
    expect(embedRec?.data.theme).toBe("none");

    // 4. Switch local API secret to `null` (Git-safe) and re-sync: live secret is preserved & no-op!
    await writeFile(
      join(projectDir, "apis", "github.jsonc"),
      `{
  "name": "GitHub",
  "hosts": ["api.github.com"],
  "auth": {
    "type": "oauth2",
    "preset": "github",
    "clientId": "Iv1.abc",
    "clientSecret": null,
  },
}
`,
    );

    const sync2 = await run(["sync", projectDir, "--db", "db_live"], {
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(sync2.code).toBe(0);
    const sync2Json = JSON.parse(sync2.stdout) as {
      hasChanges: boolean;
      checkpointId?: string;
      apis: { installed: string[]; unchanged: string[]; preservedSecrets: string[] };
      pages: { uploaded: number; unchanged: number };
    };
    expect(sync2Json.hasChanges).toBe(false);
    expect(sync2Json.checkpointId).toBeUndefined();
    expect(sync2Json.apis.installed).toEqual([]);
    expect(sync2Json.apis.unchanged).toEqual(["github"]);
    expect(sync2Json.apis.preservedSecrets).toContain("github.auth.clientSecret");
    expect(sync2Json.pages.uploaded).toBe(0);
    expect(sync2Json.pages.unchanged).toBe(4);

    // Live secret is still intact with hint `…9999`
    const storedAuth = (liveDb.apis.get("github")!.auth as { clientSecret: { $secret: true; hint: string } }).clientSecret;
    expect(storedAuth.$secret).toBe(true);
    expect(storedAuth.hint).toBe("…9999");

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

  it("supports `flamingo sync --create --seed` and `--prune`", async () => {
    const mock = makeMockBackend();
    const projectDir = join(tmpDir, "seeded-app");
    await mkdir(join(projectDir, "pages"), { recursive: true });
    await writeFile(
      join(projectDir, "flamingo.jsonc"),
      `{
  "schemaVersion": 1,
  "name": "seeded-app",
  "pages": { "dir": "pages", "spa": true },
  "apis": {
    "weather": {
      "name": "Weather",
      "hosts": ["api.open-meteo.com"],
      "auth": { "type": "none" },
    },
  },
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
    expect(createSync.code).toBe(0);
    const createdJson = JSON.parse(createSync.stdout) as {
      databaseId: string;
      createdDatabase: boolean;
      seed: { created: number; skipped: number };
      apis: { installed: string[] };
    };
    expect(createdJson.createdDatabase).toBe(true);
    expect(createdJson.databaseId).toBe("db_created_1");
    expect(createdJson.seed).toEqual({ created: 1, skipped: 0, total: 1 });
    expect(createdJson.apis.installed).toEqual(["weather"]);

    // .flamingo.json was bound automatically; re-running --seed skips existing doc
    const reseed = await run(["sync", "--seed"], {
      cwd: projectDir,
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(reseed.code).toBe(0);
    expect(JSON.parse(reseed.stdout).seed).toEqual({ created: 0, skipped: 1, total: 1 });

    // Removing API from manifest and running `sync --prune` deletes it from live DB
    await writeFile(
      join(projectDir, "flamingo.jsonc"),
      `{
  "schemaVersion": 1,
  "name": "seeded-app",
  "pages": { "dir": "pages", "spa": true },
  "apis": {},
}
`,
    );
    const pruned = await run(["sync", "--prune"], {
      cwd: projectDir,
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(pruned.code).toBe(0);
    expect(JSON.parse(pruned.stdout).apis.removed).toEqual(["weather"]);
    expect(mock.dbs.get("db_created_1")!.apis.size).toBe(0);
  });

  it("syncs tools/<name>.js + <name>.jsonc pairs, installing only what changed, pruning, and pulling them back", async () => {
    const mock = makeMockBackend();
    const projectDir = join(tmpDir, "tools-app");
    await mkdir(join(projectDir, "tools"), { recursive: true });
    await writeFile(join(projectDir, "flamingo.jsonc"), `{ "schemaVersion": 1, "name": "tools-app" }\n`);
    const source = "export default async (input, ctx) => (await ctx.db.query({ collection: 'tasks' })).records.length;\n";
    await writeFile(join(projectDir, "tools", "count.js"), source);
    await writeFile(
      join(projectDir, "tools", "count.jsonc"),
      `// Counts tasks.\n{ "description": "Count tasks.", "kind": "query", }\n`,
    );

    const dry = await run(["sync", projectDir, "--create", "--dry-run"], { transport: mock.transport, fetch: mock.mockFetch });
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout).tools).toEqual({ count: 1, names: ["count"] });

    const created = await run(["sync", projectDir, "--create"], { transport: mock.transport, fetch: mock.mockFetch });
    expect(created.code).toBe(0);
    const databaseId = JSON.parse(created.stdout).databaseId as string;
    expect(JSON.parse(created.stdout).tools).toEqual({ installed: ["count"], unchanged: [], removed: [] });
    const db = mock.dbs.get(databaseId)!;
    expect(db.records.get("flamingo:tools/count")!.data).toEqual({
      description: "Count tasks.",
      kind: "query",
      input: { type: "object" },
      visibility: "public",
      source,
    });

    const again = await run(["sync"], { cwd: projectDir, transport: mock.transport, fetch: mock.mockFetch });
    expect(JSON.parse(again.stdout).tools).toEqual({ installed: [], unchanged: ["count"], removed: [] });

    await writeFile(join(projectDir, "tools", "count.js"), source.replace("tasks", "todos"));
    for (const name of ["stale", "constructor"]) {
      db.records.set(`flamingo:tools/${name}`, { ...db.records.get("flamingo:tools/count")!, id: name, path: `flamingo:tools/${name}` });
    }
    const pruned = await run(["sync", "--prune"], { cwd: projectDir, transport: mock.transport, fetch: mock.mockFetch });
    expect(JSON.parse(pruned.stdout).tools).toEqual({ installed: ["count"], unchanged: [], removed: ["constructor", "stale"] });
    expect(db.records.has("flamingo:tools/stale") || db.records.has("flamingo:tools/constructor")).toBe(false);

    const pulledDir = join(tmpDir, "tools-pulled");
    const pulled = await run(["pull", pulledDir, "--db", databaseId, "--no-link"], { transport: mock.transport, fetch: mock.mockFetch });
    expect(pulled.code).toBe(0);
    expect(JSON.parse(pulled.stdout).toolsPulled).toEqual(["count"]);
    expect(await readFile(join(pulledDir, "tools", "count.js"), "utf8")).toBe(source.replace("tasks", "todos"));
    expect(parseJsonc(await readFile(join(pulledDir, "tools", "count.jsonc"), "utf8"), "count.jsonc")).toEqual({
      description: "Count tasks.",
      kind: "query",
      input: { type: "object" },
      visibility: "public",
    });
    expect((parseJsonc(await readFile(join(pulledDir, "flamingo.jsonc"), "utf8"), "flamingo.jsonc") as { tools?: string }).tools).toBe("tools");

    const called = await run(["tools", "call", "--db", databaseId, "--name", "count", "--args", '{"status":"open"}'], {
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(called.code).toBe(0);
    expect(JSON.parse(called.stdout)).toEqual({ result: 2 });
    expect(db.calls).toContain('tools_call:count:{"status":"open"}');

    // A tool needs both files.
    await rm(join(projectDir, "tools", "count.jsonc"));
    const broken = await run(["sync", "--dry-run"], { cwd: projectDir, transport: mock.transport, fetch: mock.mockFetch });
    expect(broken.code).not.toBe(0);
    expect(broken.stderr).toContain("Tool 'count' in 'tools/' has no count.jsonc");
  });

  it("rejects invalid HTML on `sync` and `pages push` by default, and allows `--no-lint` / `pages.lint: false` override", async () => {
    const mock = makeMockBackend();
    const projectDir = join(tmpDir, "bad-html-app");
    await mkdir(join(projectDir, "pages"), { recursive: true });
    await writeFile(
      join(projectDir, "flamingo.jsonc"),
      `{
  "schemaVersion": 1,
  "name": "bad-html-app",
  "pages": { "dir": "pages", "spa": true },
}
`,
    );
    await writeFile(
      join(projectDir, "pages", "index.html"),
      '<!doctype html><div><span></div><script src="https://cdn.example.com/x.js"></script>\n',
    );

    // Default `sync` rejects with clear HTML diagnostics and does not create a checkpoint or mutate
    const blocked = await run(["sync", projectDir, "--db", "db_live"], {
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain("html.mismatched-closing-tag");
    expect(blocked.stderr).toContain("html.external-script-blocked");
    expect(blocked.stderr).toContain("--no-lint");
    expect(mock.dbs.get("db_live")!.checkpoints.length).toBe(0);

    // Override with `--no-lint` succeeds
    const forced = await run(["sync", projectDir, "--db", "db_live", "--no-lint"], {
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(forced.code).toBe(0);
    expect(JSON.parse(forced.stdout).pages.uploaded).toBe(1);

    // Or override via `pages.lint: false` in flamingo.jsonc
    await writeFile(
      join(projectDir, "flamingo.jsonc"),
      `{
  "schemaVersion": 1,
  "name": "bad-html-app",
  "pages": { "dir": "pages", "spa": true, "lint": false },
}
`,
    );
    const viaManifest = await run(["diff", projectDir, "--db", "db_live"], {
      transport: mock.transport,
      fetch: mock.mockFetch,
    });
    expect(viaManifest.code).toBe(0);
    expect(JSON.parse(viaManifest.stdout).hasChanges).toBe(false);
  });

  it("refuses a full-text entry without `unencrypted: true` on sync and rules push, saying what to add, and rewrites no file", async () => {
    const mock = makeMockBackend();
    const projectDir = join(tmpDir, "search-app");
    await mkdir(projectDir, { recursive: true });
    const manifest = `{
  "schemaVersion": 1,
  "name": "search-app",
  "fullTextFields": [
    { "match": "notes/{noteId}", "fields": ["title"], "unencrypted": true },
    { "match": "notes/{noteId}", "fields": ["body"] },
  ],
}
`;
    await writeFile(join(projectDir, "flamingo.jsonc"), manifest);

    const blocked = await run(["sync", projectDir, "--db", "db_live"], { transport: mock.transport, fetch: mock.mockFetch });
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain("INVALID_RULES");
    expect(blocked.stderr).toContain("flamingo.jsonc fullTextFields.1 ('notes/{noteId}')");
    expect(blocked.stderr).toContain('Add "unencrypted": true to this entry');
    // Refused before anything reached the database, and the file is left as it was.
    expect(mock.dbs.get("db_live")!.calls).toEqual([]);
    expect(mock.dbs.get("db_live")!.checkpoints).toEqual([]);
    expect(await readFile(join(projectDir, "flamingo.jsonc"), "utf8")).toBe(manifest);

    // `rules push` with an indexes file says the same, naming that file.
    await writeFile(join(projectDir, "flamingo.rules"), "match /notes/{noteId} {\n  allow read: if true;\n}\n");
    await writeFile(
      join(projectDir, "flamingo.indexes.json"),
      JSON.stringify({ fullTextFields: [{ match: "notes/{noteId}", fields: ["body"] }] }),
    );
    const pushed = await run(
      ["rules", "push", join(projectDir, "flamingo.rules"), "--indexes", join(projectDir, "flamingo.indexes.json"), "--db", "db_live"],
      { transport: mock.transport, fetch: mock.mockFetch },
    );
    expect(pushed.code).toBe(1);
    expect(pushed.stderr).toContain("flamingo.indexes.json fullTextFields.0 ('notes/{noteId}')");
    expect(mock.dbs.get("db_live")!.calls).toEqual([]);

    // With the marker, it applies.
    await writeFile(join(projectDir, "flamingo.jsonc"), manifest.replace('"fields": ["body"] }', '"fields": ["body"], "unencrypted": true }'));
    const synced = await run(["sync", projectDir, "--db", "db_live"], { transport: mock.transport, fetch: mock.mockFetch });
    expect(synced.code).toBe(0);
    expect(mock.dbs.get("db_live")!.calls).toEqual(expect.arrayContaining(["rules_plan", "rules_apply"]));
  });

  it("stops a sync whose rules `rules_plan` finds invalid, before any checkpoint or change", async () => {
    const mock = makeMockBackend();
    const projectDir = join(tmpDir, "invalid-rules-app");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "flamingo.jsonc"), `{ "schemaVersion": 1, "name": "invalid-rules-app", "rules": "flamingo.rules" }\n`);
    await writeFile(join(projectDir, "flamingo.rules"), "match /notes/{noteId} {\n  allow read: if true;\n}\n");
    const live = mock.dbs.get("db_live")!;
    live.planDiagnostics = [{ message: "Unknown function 'nope'.", line: 2, column: 22 }];

    const blocked = await run(["sync", projectDir, "--db", "db_live"], { transport: mock.transport, fetch: mock.mockFetch });
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain("Unknown function 'nope'. (line 2, column 22)");
    expect(live.calls).toEqual(["rules_plan"]);
    expect(live.checkpoints).toEqual([]);
  });

  it("validates existing repo example HTML pages with zero errors", async () => {
    for (const rel of ["../../../examples/agent-board/site/index.html", "../../../examples/github-desk/index.html"]) {
      const html = await readFile(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
      const res = lintPageHtml(html);
      expect(res.errors, `${rel} had unexpected HTML lint errors`).toEqual([]);
      expect(res.valid).toBe(true);
    }
  });
});
