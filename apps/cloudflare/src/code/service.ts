import { doNames, type CodeCaller, type QueryResponse, type RecordEnvelope } from "@flamingo/protocol";
import { CodeRunner, type StoredBinding } from "@flamingo/core";
import type { Env } from "../env.ts";
import { absolutizeAssetUrls } from "../asset-urls.ts";
import { callInstalledApi } from "../sites/apis.ts";
import { WorkerLoaderCodeRuntime } from "./worker-loader-runtime.ts";

/**
 * The code runner of one database: code and stored bindings run in Worker Loader isolates and
 * reach the database through its `DatabaseDO` (every read and write checked by Security Rules as
 * the caller, with the running binding stamped on its auth), and outside APIs through
 * `flamingo:apis`.
 */
export function databaseCodeRunner(env: Env, origin: string | undefined, scope: { orgId: string; databaseId: string }): CodeRunner {
  const db = env.DATABASE_DO.getByName(doNames.database(scope.orgId, scope.databaseId));
  return new CodeRunner({
    runtime: new WorkerLoaderCodeRuntime(env.LOADER, `${scope.orgId}/${scope.databaseId}`),
    // Workers RPC stub types cannot express `Record<string, unknown>` document data.
    listBindings: (auth) => db.listCodeBindings(auth) as Promise<StoredBinding[]>,
    prepareExecution: (auth) => db.prepareCodeExecution(auth) as Promise<{ bindings: StoredBinding[]; caller: CodeCaller }>,
    prepareBindingCall: (auth, name) => db.prepareBindingCall(auth, name) as Promise<StoredBinding>,
    database: (auth) => ({
      get: async (path) => absolutizeAssetUrls(await plainResult<RecordEnvelope | null>(db.getRecord(auth, path)), origin),
      query: async (request) => absolutizeAssetUrls(await plainResult<QueryResponse>(db.queryRecords(auth, request)), origin),
      batch: async (operations) =>
        absolutizeAssetUrls(await plainResult<{ results: unknown[]; commitSeq?: number }>(db.batch(auth, operations)), origin),
    }),
    fetch: (auth, request) => callInstalledApi(env, auth, scope, request),
    record: (auth, run) => db.recordCodeRun(auth, run),
  });
}

/**
 * A Workers RPC result as plain data, the result itself disposed. These results go on to code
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
