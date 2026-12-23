import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { getPublicSignInInfo } from "@/sign-in/index.ts";
import { serverFnEnv } from "../env.server.ts";
import {
  EMPTY_RECORDS_PAGE,
  queryInspectorRecordsPage,
  type InspectorRecordsPage,
} from "../inspector-query.ts";
import { readServerFnSession } from "../session.server.ts";
import { formatErr, requireInspectorContext } from "./context.ts";
import { loadInspectorState } from "./load-state.ts";
import type { InspectorPageData } from "./types.ts";

export const getInspectorState = createServerFn({ method: "GET" })
  .validator((input: { siteId: string; collection?: string }) => input)
  .handler(async ({ data }): Promise<InspectorPageData> => {
    const request = getRequest();
    const url = new URL(request.url);
    setResponseHeader("Cache-Control", "no-store");
    const env = serverFnEnv();
    const signIn = getPublicSignInInfo(env);
    try {
      const session = await readServerFnSession(request, env);
      if (!session) {
        return {
          authenticated: false,
          origin: url.origin,
          signIn,
          session: null,
          overview: null,
          selectedCollection: null,
          records: EMPTY_RECORDS_PAGE,
          recordsError: null,
          error: null,
        };
      }
      return loadInspectorState({
        env,
        url,
        session,
        databaseId: data.siteId,
        collection: data.collection,
      });
    } catch (err) {
      return {
        authenticated: true,
        origin: url.origin,
        signIn,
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
          return { ok: false, error: "Sign in to query records." };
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
