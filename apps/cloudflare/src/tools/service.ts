import { doNames, type QueryResponse, type RecordEnvelope } from "@flamingo/protocol";
import { ToolRunner, type ToolPlan } from "@flamingo/core";
import type { Env } from "../env.ts";
import { absolutizeAssetUrls } from "../asset-urls.ts";
import { callInstalledApi } from "../sites/apis.ts";
import { WorkerLoaderToolRuntime } from "./worker-loader-runtime.ts";

/**
 * The tool runner of one database: tools run in Worker Loader isolates and reach the database
 * through its `DatabaseDO` (every read and write checked by Security Rules as the caller, with the
 * running tool stamped on its auth), and outside APIs through `flamingo:apis`.
 */
export function databaseToolRunner(env: Env, origin: string | undefined, scope: { orgId: string; databaseId: string }): ToolRunner {
  const db = env.DATABASE_DO.getByName(doNames.database(scope.orgId, scope.databaseId));
  return new ToolRunner({
    runtime: new WorkerLoaderToolRuntime(env.LOADER, `${scope.orgId}/${scope.databaseId}`),
    // Workers RPC stub types cannot express `Record<string, unknown>` document data.
    prepareCall: (auth, name) => db.prepareToolCall(auth, name) as Promise<ToolPlan>,
    prepareRun: (auth) => db.prepareToolRun(auth) as Promise<Omit<ToolPlan, "definition">>,
    database: (auth) => ({
      get: async (path) => absolutizeAssetUrls(await plainResult<RecordEnvelope | null>(db.getRecord(auth, path)), origin),
      query: async (request) => absolutizeAssetUrls(await plainResult<QueryResponse>(db.queryRecords(auth, request)), origin),
      batch: async (operations, options) =>
        absolutizeAssetUrls(
          await plainResult<{ results: unknown[]; commitSeq?: number }>(
            db.batch(auth, operations, options?.actingTools ? { actingTools: [...options.actingTools] } : undefined),
          ),
          origin,
        ),
    }),
    fetch: (auth, request) => callInstalledApi(env, auth, scope, request),
    record: (auth, run) => db.recordToolRun(auth, run),
  });
}

/**
 * A Workers RPC result as plain data, the result itself disposed. These results go on to tool
 * isolates over RPC; passing an RPC result object itself along keeps its call open (the Durable
 * Object's request never finishes).
 */
async function plainResult<T>(call: Promise<unknown>): Promise<T> {
  const result = await call;
  try {
    return structuredClone(result) as T;
  } finally {
    (result as Partial<Disposable> | null)?.[Symbol.dispose]?.();
  }
}
