import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { doNames, isReservedPath } from "@flamingo/protocol";
import type { DatabaseInspectorOverview } from "@/dos/database-do.ts";
import { buildCollectionIndex } from "@/lib/collection-tree.ts";
import { normalizeSubdomainBase, resolveDatabaseSiteUrl } from "@/lib/site-url.ts";
import { toPublicSessionUser } from "../console-fns.ts";
import {
  EMPTY_RECORDS_PAGE,
  queryInspectorRecordsPage,
  type InspectorRecordsPage,
} from "../inspector-query.ts";
import { formatErr, isCollectionPath, requireInspectorContext } from "./context.ts";
import type { InspectorPageData } from "./types.ts";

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

      const orgStub = env.ORG_DO.getByName(doNames.org(auth.orgId));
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
      const [rawOverview, sortedCollections, memberDbState, slugContext, recordPage] = await Promise.all([
        overview,
        collections,
        session.impersonating
          ? memberStub.getDatabaseWorkspaceState(data.databaseId).catch(() => null)
          : memberStub.recordDatabaseOpen({ databaseId: data.databaseId, surface: "inspector" }).catch(() => null),
        orgStub
          .getDatabaseSlugContext(data.databaseId)
          .catch(() => ({ orgSlug: null, databaseSlug: null, template: null })),
        loadRecords(),
      ]);
      const template = rawOverview.isOwner ? slugContext.template : undefined;
      const orgSlug = slugContext.orgSlug;
      const dbSlug = slugContext.databaseSlug;
      const siteSubdomainBase = normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE);
      const siteUrl = resolveDatabaseSiteUrl({
        origin: url.origin,
        subdomainBase: siteSubdomainBase,
        orgId: session.orgId,
        orgSlug,
        databaseId: data.databaseId,
        databaseSlug: dbSlug,
        siteRoute: rawOverview.database.siteRoute,
        hasSite: true,
      });
      const { selectedCollection, records, recordsError } = recordPage;

      return {
        authenticated: true,
        origin: url.origin,
        session: toPublicSessionUser(session),
        overview: {
          database: {
            ...rawOverview.database,
            slug: dbSlug,
            siteUrl,
          },
          orgSlug,
          siteSubdomainBase,
          origin: url.origin,
          isOwner: rawOverview.isOwner,
          currentUserId: session.userId,
          isOrgAdmin: Boolean(!auth.isGuest && auth.member?.roles.includes("admin")),
          sessionId: session.sessionId,
          workspace: {
            starred: Boolean(memberDbState?.starred),
            muted: Boolean(memberDbState?.muted),
          },
          agents: rawOverview.agents ?? [],
          totalRecords: rawOverview.totalRecords,
          openCommentCount: rawOverview.openCommentCount ?? 0,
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
