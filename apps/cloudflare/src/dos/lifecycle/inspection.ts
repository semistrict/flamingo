import {
  isReservedPath,
  parseCollectionPath,
  RESERVED_APIS_COLLECTION,
  RESERVED_COMMENTS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  toFlamingoError,
  validateQueryLimit,
  type AuthContext,
  type DatabaseSummary,
} from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";
import { buildCollectionIndex } from "../../lib/collection-tree.ts";
import type {
  DatabaseInspectorOverview,
  DatabaseLifecycleDependencies,
  DatabaseSummarizeCatalog,
  InspectOverviewOptions,
} from "./types.ts";

export async function inspectOverview(
  deps: DatabaseLifecycleDependencies,
  auth: AuthContext,
  opts?: InspectOverviewOptions,
): Promise<DatabaseInspectorOverview> {
  const meta = deps.assertOrg(auth);
  const hydrated = deps.hydrateAuth(auth);
  const isOwner = isDatabaseOwner(hydrated);

  const collectionRows = deps.sql
    .exec<{ collection_path: string; cnt: number; last_updated: string }>(
      `SELECT collection_path, COUNT(*) AS cnt, MAX(updated_at) AS last_updated
       FROM _records
       GROUP BY collection_path
       ORDER BY collection_path ASC`,
    )
    .toArray();

  const collections = collectionRows.map((r) => ({
    path: r.collection_path,
    count: Number(r.cnt),
    lastUpdatedAt: r.last_updated,
  }));
  const totalRecords = collections.reduce((acc, c) => acc + c.count, 0);
  const hasComments = collections.some((c) => c.path === RESERVED_COMMENTS_COLLECTION);
  const openCommentCount = hasComments
    ? Number(
        deps.sql
          .exec<{ cnt: number }>(
            `SELECT COUNT(*) AS cnt
             FROM _records
             WHERE collection_path = ?
               AND json_valid(data_json)
               AND COALESCE(json_extract(data_json, '$.status'), 'open') != 'resolved'`,
            RESERVED_COMMENTS_COLLECTION,
          )
          .toArray()[0]?.cnt ?? 0,
      )
    : 0;

  const activePresence = await deps.liveQuery.listPresence();

  const siteSummary = deps.sitesStore.computeSiteSummarySync();
  let initialRecords: DatabaseInspectorOverview["initialRecords"];
  if (opts?.includeInitialRecords) {
    const sorted = [...collections].sort((a, b) => {
      const aIsSys = isReservedPath(a.path);
      const bIsSys = isReservedPath(b.path);
      if (aIsSys !== bIsSys) return aIsSys ? 1 : -1;
      return a.path.localeCompare(b.path);
    });
    let selectedCollection: string | null = opts.initialCollection?.trim() || null;
    if (selectedCollection) {
      try {
        parseCollectionPath(selectedCollection);
      } catch {
        selectedCollection = null;
      }
    }
    if (!selectedCollection) {
      selectedCollection =
        buildCollectionIndex(sorted).roots.find((c) => !isReservedPath(c.path))?.path ??
        sorted[0]?.path ??
        null;
    }
    if (!selectedCollection) {
      initialRecords = { selectedCollection: null, response: null, error: null };
    } else {
      try {
        const response = await deps.queryRunner.queryRecords(auth, {
          collection: selectedCollection,
          collectionGroup: false,
          recursive: false,
          limit: validateQueryLimit(opts.recordLimit, 100),
          explain: true,
        });
        initialRecords = { selectedCollection, response, error: null };
      } catch (err) {
        const flg = toFlamingoError(err);
        initialRecords = {
          selectedCollection,
          response: null,
          error: flg.hint ? `${flg.message} (${flg.hint})` : flg.message,
        };
      }
    }
  }

  const base: DatabaseInspectorOverview = {
    database: {
      id: meta.databaseId,
      orgId: meta.orgId,
      name: meta.name,
      seq: meta.seq,
      rulesVersion: meta.rulesVersion,
      quotaOpsRemaining: meta.quotaOpsRemaining,
      hasSite: siteSummary.hasSite,
      siteRoute: siteSummary.siteRoute,
    },
    isOwner,
    agents: deps.sessions.listAgentsSync(),
    totalRecords,
    openCommentCount,
    collections,
    activePresence,
    ...(initialRecords ? { initialRecords } : {}),
  };

  if (!isOwner) {
    return base;
  }

  const roles = deps.rolesStore.listRolesWithUpdatedAtSync();

  const checkpoints = deps.checkpoints.listRecentCheckpointsSync(25);
  const assets = deps.assetsStore.listRecentAssetsSync(50);
  const sessions = deps.sessions.listRecentSessionsSync(30);
  const indexes = deps.indexes.summarySync();

  return {
    ...base,
    rules: deps.rulesStore.activeRulesBundle(),
    roles,
    checkpoints,
    assets,
    sessions,
    indexes,
  };
}

export async function summarizeDatabase(
  deps: DatabaseLifecycleDependencies,
  auth: AuthContext,
  catalog: DatabaseSummarizeCatalog,
): Promise<DatabaseSummary> {
  const meta = deps.assertOrg(auth);
  deps.hydrateAuth(auth);

  const totalRow = deps.sql
    .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM _records")
    .toArray()[0];

  const collectionRows = deps.sql
    .exec<{ collection_path: string; cnt: number; last_updated: string }>(
      `SELECT collection_path, COUNT(*) AS cnt, MAX(updated_at) AS last_updated
       FROM _records
       GROUP BY collection_path
       ORDER BY cnt DESC, collection_path ASC
       LIMIT 100`,
    )
    .toArray();

  const pages: Array<{ route: string; contentType: string }> = [];
  for (const { data } of deps.records.whereSync("collection_path = ?", [RESERVED_PAGES_COLLECTION], { orderBy: "id ASC", limit: 100 })) {
    if (typeof data.route === "string") {
      pages.push({ route: data.route, contentType: typeof data.contentType === "string" ? data.contentType : "text/html" });
    }
  }
  pages.sort((a, b) => a.route.localeCompare(b.route));

  const apis = deps.sql
    .exec<{ id: string }>(
      "SELECT id FROM _records WHERE collection_path = ? ORDER BY id ASC LIMIT 50",
      RESERVED_APIS_COLLECTION,
    )
    .toArray()
    .map((r) => r.id);

  return {
    database: {
      id: meta.databaseId,
      orgId: meta.orgId,
      name: meta.name,
      ownerId: catalog.ownerId,
      folderId: catalog.folderId,
      folderName: catalog.folderName,
      createdAt: catalog.createdAt,
      rulesVersion: meta.rulesVersion,
      isTemplate: catalog.isTemplate,
    },
    totalRecords: Number(totalRow?.cnt ?? 0),
    collections: collectionRows.map((r) => ({
      path: r.collection_path,
      count: Number(r.cnt),
      lastUpdatedAt: r.last_updated,
    })),
    pages,
    apis,
    assets: deps.assetsStore.summarizeAssetsSync(),
  };
}
