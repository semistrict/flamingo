import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { env as workerEnv } from "cloudflare:workers";
import {
  doNames,
  isReservedPath,
  toFlamingoError,
  type ActiveRulesBundle,
  type AssetTextEdit,
  type DatabaseAgentInfo,
  type DatabaseTemplateInfo,
  type DatabaseTemplateInput,
  type EditRecordAssetResult,
  type FeaturedExtensionEntry,
  type InstalledExtensionRecord,
  type QueryResponse,
  type ReadRecordAssetResult,
  type RecordEnvelope,
  type RulesDiagnostic,
  type RulesTestInput,
  type RulesTestResult,
  type SecurityAuditReport,
} from "@flamingo/protocol";
import type { Env } from "@/env.ts";
import { auditActorFromAuth, resolveAuthFromBouncerSession } from "@/auth.ts";
import type { DatabaseInspectorOverview } from "@/dos/database-do.ts";
import {
  installExtensionFromSource,
  listEffectiveExtensions,
  parseFeaturedExtensions,
} from "@/extensions.ts";
import { assertDatabaseDeveloper, setDatabaseTemplate } from "@/templates.ts";
import { toPublicSessionUser, type PublicSessionUser } from "./console-fns.ts";
import { readServerFnSession } from "./session.server.ts";

export interface InspectorRecordItem {
  id: string;
  path: string;
  collection: string;
  version: number;
  dataJson: string;
  preview: string;
  route: string | null;
  ownerId: string | null;
  sessionId: string | null;
  createdByLabel: string | null;
  updatedByLabel: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InspectorOverviewDto {
  database: {
    id: string;
    orgId: string;
    name: string;
    seq: number;
    rulesVersion: number;
    quotaOpsRemaining: number;
    hasSite: boolean;
    siteRoute: string | null;
    encryptsData: boolean;
  };
  isDeveloper: boolean;
  extensions: InstalledExtensionRecord[];
  featuredExtensions: FeaturedExtensionEntry[];
  agents: DatabaseAgentInfo[];
  totalRecords: number;
  collections: Array<{
    path: string;
    count: number;
    lastUpdatedAt: string;
  }>;
  activePresence: Array<{
    id: string;
    uid: string | null;
    name: string;
    initials: string;
    page: string;
    tabs: number;
    joinedAt: number;
  }>;
  /** Active rules (developers only): source text, JSON AST, and index settings. */
  rules?: ActiveRulesBundle;
  /** Template settings (developers only); `null` when the database is not a template. */
  template?: DatabaseTemplateInfo | null;
  roles?: Array<{
    principalId: string;
    roles: string[];
    updatedAt: string;
  }>;
  checkpoints?: Array<{
    checkpointId: string;
    bookmark: string;
    label: string | null;
    createdAt: string;
  }>;
  assets?: Array<{
    id: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    status: string;
    refCount: number;
    createdAt: number;
  }>;
  sessions?: Array<{
    id: string;
    agentId: string;
    status: string;
    participants: string[];
    createdAt: string;
  }>;
  indexes?: Array<{
    collectionPath: string;
    field: string;
    entries: number;
  }>;
}

export interface InspectorPageData {
  authenticated: boolean;
  origin: string;
  session: PublicSessionUser | null;
  overview: InspectorOverviewDto | null;
  selectedCollection: string | null;
  records: InspectorRecordItem[];
  /** Why the selected collection's documents could not be listed (message and hint). */
  recordsError: string | null;
  error: string | null;
}

function summarizeRecordData(data: Record<string, unknown>): {
  preview: string;
  route: string | null;
} {
  const route = typeof data.route === "string" ? data.route : null;
  const preferredKeys = ["title", "name", "route", "status", "summary", "text", "contentType"];
  const parts: string[] = [];
  for (const key of preferredKeys) {
    const val = data[key];
    if (typeof val === "string" && val.trim()) {
      parts.push(`${key}: ${val.trim().slice(0, 60)}`);
    } else if (typeof val === "number" || typeof val === "boolean") {
      parts.push(`${key}: ${String(val)}`);
    }
    if (parts.length >= 3) break;
  }
  if (parts.length === 0) {
    const keys = Object.keys(data).slice(0, 4);
    if (keys.length === 0) return { preview: "{}", route };
    for (const k of keys) {
      const v = data[k];
      const rendered =
        typeof v === "string"
          ? v.slice(0, 40)
          : typeof v === "number" || typeof v === "boolean"
            ? String(v)
            : v === null
              ? "null"
              : Array.isArray(v)
                ? `[${v.length}]`
                : "{…}";
      parts.push(`${k}: ${rendered}`);
    }
  }
  return { preview: parts.join(" · "), route };
}

function toRecordItem(rec: RecordEnvelope): InspectorRecordItem {
  const { preview, route } = summarizeRecordData(rec.data);
  return {
    id: rec.id,
    path: rec.path,
    collection: rec.collection,
    version: rec.version,
    dataJson: JSON.stringify(rec.data, null, 2),
    preview,
    route,
    ownerId: rec.ownerId ?? null,
    sessionId: rec.sessionId ?? null,
    createdByLabel: rec.createdBy
      ? `${rec.createdBy.actorType}:${rec.createdBy.actorId}`
      : null,
    updatedByLabel: rec.updatedBy
      ? `${rec.updatedBy.actorType}:${rec.updatedBy.actorId}`
      : null,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

function formatErr(err: unknown): string {
  const flg = toFlamingoError(err);
  return flg.hint ? `${flg.message} (${flg.hint})` : flg.message;
}

async function requireInspectorContext(databaseId: string) {
  const env = workerEnv as unknown as Env;
  const request = getRequest();
  const url = new URL(request.url);
  setResponseHeader("Cache-Control", "no-store");

  const session = await readServerFnSession(request, env);
  if (!session) {
    return { env, url, session: null, auth: null, dbStub: null };
  }

  const orgId = session.orgId;
  const auth = await resolveAuthFromBouncerSession(env, session, {
    orgId,
    databaseId,
  });
  const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, databaseId));
  return { env, url, session, auth, dbStub };
}

export const getInspectorState = createServerFn({ method: "GET" })
  .validator((input: { databaseId: string; collection?: string }) => input)
  .handler(async ({ data }): Promise<InspectorPageData> => {
    try {
      const { env, url, session, auth, dbStub } = await requireInspectorContext(data.databaseId);
      if (!session || !auth || !dbStub) {
        return {
          authenticated: false,
          origin: url.origin,
          session: null,
          overview: null,
          selectedCollection: null,
          records: [],
          recordsError: null,
          error: null,
        };
      }

      const rawOverview = (await dbStub.inspectOverview(
        auth,
      )) as unknown as DatabaseInspectorOverview;
      const template = rawOverview.isDeveloper
        ? ((await env.ORG_DO.getByName(doNames.org(auth.orgId)).getDatabaseTemplate(
            data.databaseId,
          )) as DatabaseTemplateInfo | null)
        : undefined;

      const sortedCollections = [...rawOverview.collections].sort((a, b) => {
        const aIsSys = isReservedPath(a.path);
        const bIsSys = isReservedPath(b.path);
        if (aIsSys !== bIsSys) return aIsSys ? 1 : -1;
        return a.path.localeCompare(b.path);
      });

      const selectedCollection =
        data.collection && sortedCollections.some((c) => c.path === data.collection)
          ? data.collection
          : (sortedCollections[0]?.path ?? null);

      let records: InspectorRecordItem[] = [];
      let recordsError: string | null = null;
      if (selectedCollection) {
        try {
          const queryRes = (await dbStub.queryRecords(auth, {
            collection: selectedCollection,
            collectionGroup: false,
            recursive: false,
            limit: 100,
            explain: false,
          })) as unknown as QueryResponse;
          records = queryRes.records.map(toRecordItem);
        } catch (err) {
          recordsError = formatErr(err);
        }
      }

      const extensions = await listEffectiveExtensions(env, session.orgId, data.databaseId).catch(() => []);
      const featuredExtensions = parseFeaturedExtensions(env);

      return {
        authenticated: true,
        origin: url.origin,
        session: toPublicSessionUser(session),
        overview: {
          database: rawOverview.database,
          isDeveloper: rawOverview.isDeveloper,
          extensions,
          featuredExtensions,
          agents: rawOverview.agents ?? [],
          totalRecords: rawOverview.totalRecords,
          collections: sortedCollections,
          activePresence: rawOverview.activePresence,
          rules: rawOverview.rules,
          template,
          roles: rawOverview.roles,
          checkpoints: rawOverview.checkpoints,
          assets: rawOverview.assets,
          sessions: rawOverview.sessions,
          indexes: rawOverview.indexes,
        },
        selectedCollection,
        records,
        recordsError,
        error: null,
      };
    } catch (err) {
      return {
        authenticated: true,
        origin: new URL(getRequest().url).origin,
        session: null,
        overview: null,
        selectedCollection: null,
        records: [],
        recordsError: null,
        error: formatErr(err),
      };
    }
  });

export const listCollectionRecords = createServerFn({ method: "GET" })
  .validator((input: { databaseId: string; collection: string; limit?: number }) => input)
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; records: InspectorRecordItem[] } | { ok: false; error: string }> => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to query records." };
        }
        const queryRes = (await dbStub.queryRecords(auth, {
          collection: data.collection,
          collectionGroup: false,
          recursive: false,
          limit: data.limit ?? 100,
          explain: false,
        })) as unknown as QueryResponse;
        return { ok: true, records: queryRes.records.map(toRecordItem) };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const createInspectorRecord = createServerFn({ method: "POST" })
  .validator(
    (input: { databaseId: string; collection: string; id?: string; dataJson: string }) => input,
  )
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; record: InspectorRecordItem } | { ok: false; error: string }> => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to create records." };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.dataJson);
        } catch (parseErr) {
          return {
            ok: false,
            error: `Invalid JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
          };
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { ok: false, error: "Record data must be a JSON object." };
        }
        const created = (await dbStub.createRecord(
          auth,
          data.collection.trim(),
          parsed as Record<string, unknown>,
          data.id?.trim() ? { id: data.id.trim() } : undefined,
        )) as unknown as RecordEnvelope;
        return { ok: true, record: toRecordItem(created) };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const updateInspectorRecord = createServerFn({ method: "POST" })
  .validator(
    (input: { databaseId: string; path: string; dataJson: string; ifVersion?: number }) => input,
  )
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; record: InspectorRecordItem } | { ok: false; error: string }> => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to update records." };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.dataJson);
        } catch (parseErr) {
          return {
            ok: false,
            error: `Invalid JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
          };
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { ok: false, error: "Record data must be a JSON object." };
        }
        const updated = (await dbStub.updateRecord(
          auth,
          data.path,
          parsed as Record<string, unknown>,
          data.ifVersion ? { ifVersion: data.ifVersion } : undefined,
        )) as unknown as RecordEnvelope;
        return { ok: true, record: toRecordItem(updated) };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const deleteInspectorRecord = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; path: string }) => input)
  .handler(async ({ data }): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      const { auth, dbStub } = await requireInspectorContext(data.databaseId);
      if (!auth || !dbStub) {
        return { ok: false, error: "Sign in with Bouncer to delete records." };
      }
      await dbStub.deleteRecord(auth, data.path);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: formatErr(err) };
    }
  });

/** Publish new rules source, keeping the database's current index and search field settings. */
export const applyInspectorRules = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; rules: string }) => input)
  .handler(
    async ({
      data,
    }): Promise<
      | { ok: true; rules: ActiveRulesBundle }
      | { ok: false; error: string; diagnostics: RulesDiagnostic[] }
    > => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to update rules.", diagnostics: [] };
        }
        const current = (await dbStub.rulesGet(auth)) as unknown as ActiveRulesBundle;
        await dbStub.rulesApply(auth, {
          rules: data.rules,
          indexes: current.indexes,
          indexedFields: current.indexedFields,
          fullTextFields: current.fullTextFields,
          vectorFields: current.vectorFields,
        });
        return { ok: true, rules: (await dbStub.rulesGet(auth)) as unknown as ActiveRulesBundle };
      } catch (err) {
        const { details } = toFlamingoError(err);
        const diagnostics = Array.isArray(details.diagnostics) ? (details.diagnostics as RulesDiagnostic[]) : [];
        return { ok: false, error: formatErr(err), diagnostics };
      }
    },
  );

/** Share this database as an organization template, edit its title/description, or stop sharing (`null`). */
export const saveInspectorTemplate = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; template: DatabaseTemplateInput | null }) => input)
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; template: DatabaseTemplateInfo | null } | { ok: false; error: string }> => {
      try {
        const { env, auth } = await requireInspectorContext(data.databaseId);
        if (!auth) {
          return { ok: false, error: "Sign in with Bouncer to share this database as a template." };
        }
        await assertDatabaseDeveloper(env, auth, data.databaseId);
        const template = await setDatabaseTemplate(
          env,
          auth.orgId,
          data.databaseId,
          data.template,
          undefined,
          auditActorFromAuth(auth, "console"),
        );
        return { ok: true, template };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

/** Simulate a request against the active rules or a draft source (Rules Playground). */
export const testInspectorRules = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; test: RulesTestInput }) => input)
  .handler(
    async ({ data }): Promise<{ ok: true; result: RulesTestResult } | { ok: false; error: string }> => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to test rules." };
        }
        const result = (await dbStub.rulesTest(auth, data.test)) as unknown as RulesTestResult;
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const runInspectorAudit = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string }) => input)
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; report: SecurityAuditReport } | { ok: false; error: string }> => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to run security audit." };
        }
        const report = (await dbStub.securityAudit(auth)) as unknown as SecurityAuditReport;
        return { ok: true, report };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const createInspectorCheckpoint = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; label?: string }) => input)
  .handler(
    async ({
      data,
    }): Promise<
      | {
          ok: true;
          checkpoint: {
            checkpointId: string;
            bookmark: string;
            label: string | null;
            createdAt: string;
          };
        }
      | { ok: false; error: string }
    > => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to create a checkpoint." };
        }
        const chk = (await dbStub.createCheckpoint(auth, data.label?.trim() || undefined)) as unknown as {
          checkpointId: string;
          bookmark: string;
          label: string | null;
          createdAt: string;
        };
        return { ok: true, checkpoint: chk };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const rollbackInspectorCheckpoint = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; checkpointId: string }) => input)
  .handler(async ({ data }): Promise<{ ok: true; bookmark: string } | { ok: false; error: string }> => {
    try {
      const { auth, dbStub } = await requireInspectorContext(data.databaseId);
      if (!auth || !dbStub) {
        return { ok: false, error: "Sign in with Bouncer to restore a checkpoint." };
      }
      const res = (await dbStub.rollbackToCheckpoint(auth, data.checkpointId)) as unknown as {
        restored: boolean;
        bookmark: string;
      };
      return { ok: true, bookmark: res.bookmark };
    } catch (err) {
      return { ok: false, error: formatErr(err) };
    }
  });

export const readInspectorAssetText = createServerFn({ method: "GET" })
  .validator(
    (input: {
      databaseId: string;
      path: string;
      field: string;
      startLine?: number;
      endLine?: number;
      query?: string;
      caseSensitive?: boolean;
    }) => input,
  )
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; asset: ReadRecordAssetResult } | { ok: false; error: string }> => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to inspect text assets." };
        }
        const asset = (await dbStub.readRecordAssetText(auth, {
          path: data.path,
          field: data.field,
          startLine: data.startLine,
          endLine: data.endLine,
          query: data.query,
          caseSensitive: data.caseSensitive,
        })) as unknown as ReadRecordAssetResult;
        return { ok: true, asset };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const editInspectorAsset = createServerFn({ method: "POST" })
  .validator(
    (input: {
      databaseId: string;
      path: string;
      field: string;
      edits: AssetTextEdit[];
      ifVersion?: number;
    }) => input,
  )
  .handler(
    async ({
      data,
    }): Promise<
      | {
          ok: true;
          record: InspectorRecordItem;
          previousAssetId: string;
          assetId: string;
          filename: string;
          mimeType: string;
          sizeBytes: number;
          replacements: number;
          deduplicated: boolean;
        }
      | { ok: false; error: string }
    > => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to edit assets." };
        }
        const res = (await dbStub.editRecordAsset(auth, {
          path: data.path,
          field: data.field,
          edits: data.edits,
          ifVersion: data.ifVersion,
        })) as unknown as EditRecordAssetResult;
        return {
          ok: true,
          record: toRecordItem(res.record),
          previousAssetId: res.previousAssetId,
          assetId: res.assetId,
          filename: res.filename,
          mimeType: res.mimeType,
          sizeBytes: res.sizeBytes,
          replacements: res.replacements,
          deduplicated: res.deduplicated,
        };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const installInspectorExtension = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; source: string; sha256?: string }) => input)
  .handler(
    async ({
      data,
    }): Promise<
      { ok: true; extension: InstalledExtensionRecord } | { ok: false; error: string }
    > => {
      try {
        const { env, auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to install extensions." };
        }
        const extension = await installExtensionFromSource(env, auth, {
          scope: "database",
          databaseId: data.databaseId,
          source: data.source,
          expectedSha256: data.sha256,
        });
        return { ok: true, extension };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const removeInspectorExtension = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; extensionId: string }) => input)
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; removed: boolean; extensionId: string } | { ok: false; error: string }> => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to remove extensions." };
        }
        const res = await dbStub.removeExtension(auth, data.extensionId);
        return { ok: true, removed: res.removed, extensionId: res.extensionId };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );
