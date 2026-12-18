import { z } from "zod";
import { createServerFn } from "@tanstack/react-start";
import { rollbackDatabase } from "../rollback.ts";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import {
  doNames,
  isReservedPath,
  MAX_BATCH_OPS,
  validateDocumentId,
  parseCollectionPath,
  toFlamingoError,
  type ActiveRulesBundle,
  type AuthContext,
  type AssetTextEdit,
  type DatabaseAgentInfo,
  type DatabaseTemplateInfo,
  type DatabaseTemplateInput,
  type EditRecordAssetResult,
  type FeaturedExtensionEntry,
  type InstalledExtensionRecord,
  type QueryExplain,
  type QueryResponse,
  type ReadRecordAssetResult,
  type RecordEnvelope,
  type RulesDiagnostic,
  type RulesTestInput,
  type RulesTestResult,
  type SecurityAuditReport,
} from "@flamingo/protocol";
import { auditActorFromAuth, resolveAuthFromBouncerSession } from "@/auth.ts";
import type { DatabaseDO, DatabaseInspectorOverview } from "@/dos/database-do.ts";
import {
  installExtensionFromSource,
  listEffectiveExtensions,
  parseFeaturedExtensions,
} from "@/extensions.ts";
import { assertDatabaseOwner, setDatabaseTemplate } from "@/templates.ts";
import { toPublicSessionUser, type PublicSessionUser } from "./console-fns.ts";
import { serverFnEnv } from "./env.server.ts";
import { readServerFnSession } from "./session.server.ts";
import { buildCollectionIndex } from "@/lib/collection-tree.ts";
import { toInspectorRecordItem, type InspectorRecordItem } from "@/lib/inspector-records.ts";

/** How many records of a collection the inspector lists per page. */
const INSPECTOR_PAGE_SIZE = 100;
/** Upper bound on pages scanned per server-side search call so large collections stay responsive. */
const MAX_INSPECTOR_SEARCH_PAGES = 10;

export interface InspectorQueryExplain {
  mode: "indexed" | "scan";
  indexUsed: string;
  rowsScanned: number;
  scanLimit?: number;
}

/** A page of a collection's records; `nextCursor` is non-null when more records exist beyond it. */
export interface InspectorRecordsPage {
  records: InspectorRecordItem[];
  truncated: boolean;
  nextCursor: string | null;
  explain: InspectorQueryExplain | null;
}

export interface InspectorQueryOptions {
  cursor?: string | null;
  search?: string | null;
  limit?: number;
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
  };
  isOwner: boolean;
  currentUserId?: string;
  isOrgAdmin?: boolean;
  sessionId?: string | null;
  /** Current user's workspace flags for this database (star / mute). */
  workspace: {
    starred: boolean;
    muted: boolean;
  };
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
  /** Active rules (owners only): source text, JSON AST, and index settings. */
  rules?: ActiveRulesBundle;
  /** Template settings (owners only); `null` when the database is not a template. */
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
  records: InspectorRecordsPage;
  /** Why the selected collection's documents could not be listed (message and hint). */
  recordsError: string | null;
  error: string | null;
}

const EMPTY_RECORDS_PAGE: InspectorRecordsPage = {
  records: [],
  truncated: false,
  nextCursor: null,
  explain: null,
};

/** Whether `raw` names a collection (top-level or nested), with or without records of its own. */
function isCollectionPath(raw: string): boolean {
  try {
    parseCollectionPath(raw);
    return true;
  } catch {
    return false;
  }
}

function classifyExplainMode(indexUsed: string): "indexed" | "scan" {
  if (indexUsed === "collection_scan" || indexUsed.startsWith("subtree_scan")) {
    return "scan";
  }
  return "indexed";
}

function toInspectorExplain(
  explain: QueryExplain | undefined,
  rowsScannedOverride?: number,
): InspectorQueryExplain | null {
  if (!explain) return null;
  return {
    mode: classifyExplainMode(explain.indexUsed),
    indexUsed: explain.indexUsed,
    rowsScanned: rowsScannedOverride ?? explain.rowsScanned,
    scanLimit: explain.scanLimit,
  };
}

function parseFieldEqualitySearch(raw: string): { field: string; value: unknown } | null {
  const match = /^([a-zA-Z_][a-zA-Z0-9_.]*)\s*==\s*(.+)$/.exec(raw);
  if (!match) return null;
  const field = match[1]!;
  const rawValue = match[2]!.trim();
  if (!rawValue) return null;
  if (
    (rawValue.startsWith('"') && rawValue.endsWith('"')) ||
    (rawValue.startsWith("'") && rawValue.endsWith("'"))
  ) {
    return { field, value: rawValue.slice(1, -1) };
  }
  if (rawValue === "true") return { field, value: true };
  if (rawValue === "false") return { field, value: false };
  if (rawValue === "null") return { field, value: null };
  if (/^-?\d+(?:\.\d+)?$/.test(rawValue)) {
    const num = Number(rawValue);
    if (Number.isFinite(num)) return { field, value: num };
  }
  return { field, value: rawValue };
}

function matchesInspectorSearch(item: InspectorRecordItem, needle: string): boolean {
  return (
    item.id.toLowerCase().includes(needle) ||
    item.path.toLowerCase().includes(needle) ||
    item.preview.toLowerCase().includes(needle) ||
    item.dataJson.toLowerCase().includes(needle)
  );
}

/**
 * Query a page of authorized records for the Inspector with cursor pagination and optional
 * server-side search (`field==value` uses indexes when declared; free-text scans authorized
 * record pages so unindexed fields and record IDs past the first 100 remain searchable).
 */
export async function queryInspectorRecordsPage(
  auth: AuthContext,
  dbStub: DurableObjectStub<DatabaseDO>,
  collection: string,
  opts?: InspectorQueryOptions,
): Promise<InspectorRecordsPage> {
  const limit = Math.min(
    Math.max(1, Math.floor(opts?.limit ?? INSPECTOR_PAGE_SIZE)),
    INSPECTOR_PAGE_SIZE,
  );
  const cursor = opts?.cursor?.trim() || null;
  const rawSearch = opts?.search?.trim() ?? "";

  if (!rawSearch) {
    const res = (await dbStub.queryRecords(auth, {
      collection,
      collectionGroup: false,
      recursive: false,
      limit,
      ...(cursor ? { cursor } : {}),
      explain: true,
    })) as unknown as QueryResponse;
    return {
      records: res.records.map(toInspectorRecordItem),
      truncated: res.nextCursor !== null,
      nextCursor: res.nextCursor,
      explain: toInspectorExplain(res.explain),
    };
  }

  const equality = parseFieldEqualitySearch(rawSearch);
  if (equality) {
    const res = (await dbStub.queryRecords(auth, {
      collection,
      collectionGroup: false,
      recursive: false,
      where: { [equality.field]: { $eq: equality.value } },
      limit,
      ...(cursor ? { cursor } : {}),
      explain: true,
    })) as unknown as QueryResponse;
    return {
      records: res.records.map(toInspectorRecordItem),
      truncated: res.nextCursor !== null,
      nextCursor: res.nextCursor,
      explain: toInspectorExplain(res.explain),
    };
  }

  const needle = rawSearch.toLowerCase();
  const matched: InspectorRecordItem[] = [];
  let pageCursor: string | null = cursor;
  let pagesRead = 0;
  let lastExplain: QueryExplain | undefined;
  let maxRowsScanned = 0;
  const maxPages = Math.min(20, Math.max(MAX_INSPECTOR_SEARCH_PAGES, Math.ceil(1000 / limit)));

  while (pagesRead < maxPages) {
    const res = (await dbStub.queryRecords(auth, {
      collection,
      collectionGroup: false,
      recursive: false,
      limit,
      ...(pageCursor ? { cursor: pageCursor } : {}),
      explain: true,
    })) as unknown as QueryResponse;
    pagesRead += 1;
    if (res.explain) {
      lastExplain = res.explain;
      maxRowsScanned = Math.max(maxRowsScanned, res.explain.rowsScanned);
    }
    for (const rawRecord of res.records) {
      const item = toInspectorRecordItem(rawRecord);
      if (matchesInspectorSearch(item, needle)) {
        matched.push(item);
      }
    }
    pageCursor = res.nextCursor;
    if (pageCursor === null || matched.length >= limit) {
      break;
    }
  }

  return {
    records: matched,
    truncated: pageCursor !== null,
    nextCursor: pageCursor,
    explain: toInspectorExplain(lastExplain, maxRowsScanned),
  };
}

function formatErr(err: unknown): string {
  const flg = toFlamingoError(err);
  return flg.hint ? `${flg.message} (${flg.hint})` : flg.message;
}

async function requireInspectorContext(databaseId: string) {
  const env = serverFnEnv();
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
          records: EMPTY_RECORDS_PAGE,
          recordsError: null,
          error: null,
        };
      }

      const memberStub = env.MEMBER_DO.getByName(doNames.member(session.orgId, session.userId));
      const overview = Promise.resolve(dbStub.inspectOverview(auth) as unknown as Promise<DatabaseInspectorOverview>);
      const collections = overview.then(({ collections }) =>
        [...collections].sort((a, b) => {
          const aIsSys = isReservedPath(a.path);
          const bIsSys = isReservedPath(b.path);
          if (aIsSys !== bIsSys) return aIsSys ? 1 : -1;
          return a.path.localeCompare(b.path);
        }),
      );
      // A valid URL path can be queried immediately. Only the default needs the collection index.
      const loadRecords = async () => {
        let selectedCollection = data.collection;
        if (!selectedCollection || !isCollectionPath(selectedCollection)) {
          const sorted = await collections;
          selectedCollection = buildCollectionIndex(sorted).roots.find((c) => !isReservedPath(c.path))?.path ?? sorted[0]?.path;
        }
        if (!selectedCollection) return { selectedCollection: null, records: EMPTY_RECORDS_PAGE, recordsError: null };
        try {
          const records = await queryInspectorRecordsPage(auth, dbStub, selectedCollection);
          return { selectedCollection, records, recordsError: null };
        } catch (err) {
          return { selectedCollection, records: EMPTY_RECORDS_PAGE, recordsError: formatErr(err) };
        }
      };
      const loadTemplate = async () => {
        if (!(await overview).isOwner) return undefined;
        const org = env.ORG_DO.getByName(doNames.org(auth.orgId));
        return (await org.getDatabaseTemplate(data.databaseId)) as DatabaseTemplateInfo | null;
      };
      const [rawOverview, sortedCollections, memberDbState, extensions, template, recordPage] = await Promise.all([
        overview,
        collections,
        session.impersonating
          ? memberStub.getDatabaseWorkspaceState(data.databaseId).catch(() => null)
          : memberStub.recordDatabaseOpen({ databaseId: data.databaseId, surface: "inspector" }).catch(() => null),
        listEffectiveExtensions(env, session.orgId, data.databaseId).catch(() => []),
        loadTemplate(),
        loadRecords(),
      ]);
      const { selectedCollection, records, recordsError } = recordPage;
      const featuredExtensions = parseFeaturedExtensions(env);

      return {
        authenticated: true,
        origin: url.origin,
        session: toPublicSessionUser(session),
        overview: {
          database: rawOverview.database,
          isOwner: rawOverview.isOwner,
          currentUserId: session.userId,
          isOrgAdmin: Boolean(!auth.isGuest && auth.member?.roles.includes("admin")),
          sessionId: session.sessionId,
          workspace: {
            starred: Boolean(memberDbState?.starred),
            muted: Boolean(memberDbState?.muted),
          },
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
        records: EMPTY_RECORDS_PAGE,
        recordsError: null,
        error: formatErr(err),
      };
    }
  });

export const listCollectionRecords = createServerFn({ method: "GET" })
  .validator(
    (input: {
      databaseId: string;
      collection: string;
      cursor?: string | null;
      search?: string | null;
      limit?: number;
    }) => input,
  )
  .handler(
    async ({
      data,
    }): Promise<({ ok: true } & InspectorRecordsPage) | { ok: false; error: string }> => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to query records." };
        }
        return {
          ok: true,
          ...(await queryInspectorRecordsPage(auth, dbStub, data.collection, {
            cursor: data.cursor,
            search: data.search,
            limit: data.limit,
          })),
        };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

const csvBatch = z.object({
  databaseId: z.string().min(1),
  collection: z.string().min(1),
  key: z.string().min(1).max(128),
  rows: z.array(z.object({
    id: z.string().optional(),
    data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  })).min(1).max(MAX_BATCH_OPS),
});

export const importInspectorRows = createServerFn({ method: "POST" })
  .validator((input: z.input<typeof csvBatch>) => csvBatch.parse(input))
  .handler(async ({ data }): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      const { auth, dbStub } = await requireInspectorContext(data.databaseId);
      if (!auth || !dbStub) return { ok: false, error: "Sign in to import records." };
      const { collectionPath: collection } = parseCollectionPath(data.collection);
      if (isReservedPath(collection)) return { ok: false, error: "Choose a user collection." };
      const operations = data.rows.map((row) => {
        if (row.id !== undefined) validateDocumentId(row.id);
        return { op: "create" as const, collection, ...row };
      });
      await dbStub.batch(auth, operations, { idempotencyKey: data.key });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: formatErr(err) };
    }
  });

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
        return { ok: true, record: toInspectorRecordItem(created) };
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
        return { ok: true, record: toInspectorRecordItem(updated) };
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
        await assertDatabaseOwner(env, auth, data.databaseId);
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
      const { env, auth } = await requireInspectorContext(data.databaseId);
      if (!auth) {
        return { ok: false, error: "Sign in with Bouncer to restore a checkpoint." };
      }
      const res = await rollbackDatabase(env, auth, data.databaseId, data.checkpointId);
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
          record: toInspectorRecordItem(res.record),
          previousAssetId: res.previousAssetId,
          assetId: res.assetId,
          filename: res.filename,
          mimeType: res.mimeType,
          sizeBytes: res.sizeBytes,
          replacements: res.replacements,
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
