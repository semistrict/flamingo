import { doNames, FlamingoError, isValidApiId, type QueryResponse, type RecordEnvelope } from "@flamingo/protocol";
import { CodeRunner, type ApiGrantSnapshot, type CodeEnvGrant, type StoredBinding } from "@flamingo/core";
import type { Env } from "../env.ts";
import { absolutizeAssetUrls } from "../asset-urls.ts";
import type { ConnectionConsumerInspection, Consumer } from "../dos/connections.ts";
import { SiteDatabaseCapability } from "../rpc-gateway.ts";
import { callInstalledApi } from "../sites/apis.ts";
import { watchDatabase } from "./watch.ts";
import { WorkerLoaderCodeRuntime } from "./worker-loader-runtime.ts";

/**
 * The code runner of one database: code and stored bindings run in Worker Loader isolates.
 * `code_execute` code's `env.DB` is a page's (`SiteDatabaseCapability`, as the caller, Security
 * Rules enforced). Bindings reach the database through its `DatabaseDO` (with their `bindingId` on
 * the caller's auth: trusted server access, no Security Rules) and outside APIs through
 * `flamingo:apis`.
 */
export function databaseCodeRunner(env: Env, origin: string | undefined, scope: { orgId: string; databaseId: string }): CodeRunner {
  const db = env.DATABASE_DO.getByName(doNames.database(scope.orgId, scope.databaseId));
  return new CodeRunner({
    runtime: databaseCodeRuntime(env, scope),
    listBindings: (auth) => plainResult<StoredBinding[]>(db.listCodeBindings(auth)),
    prepareExecution: (auth) => plainResult<CodeEnvGrant>(db.prepareCodeExecution(auth)),
    prepareConnection: (auth) => plainResult<CodeEnvGrant>(db.prepareCodeConnection(auth)),
    prepareBinding: (auth, name) => plainResult<StoredBinding>(db.prepareBinding(auth, name)),
    database: (auth) => ({
      get: async (path) => absolutizeAssetUrls(await plainResult<RecordEnvelope | null>(db.getRecord(auth, path)), origin),
      query: async (request) => absolutizeAssetUrls(await plainResult<QueryResponse>(db.queryRecords(auth, request)), origin),
      batch: async (operations) =>
        absolutizeAssetUrls(await plainResult<{ results: unknown[]; commitSeq?: number }>(db.batch(auth, operations)), origin),
      // The live query engine expands asset URLs itself, for the origin the socket is opened on.
      watch: (query, onChange) => watchDatabase(db, origin ?? INTERNAL_ORIGIN, auth, query, onChange),
    }),
    callerDatabase: (current) => new SiteDatabaseCapability(env, current(), scope.databaseId, origin, current),
    fetch: (auth, request) => callInstalledApi(env, auth, scope, request, request.headers.get("X-Flamingo-Api") ?? undefined),
    apiGrants: async (auth, apiId): Promise<ApiGrantSnapshot> => {
      if (!isValidApiId(apiId)) {
        throw new FlamingoError("INVALID_QUERY", `Invalid API id '${apiId}'.`);
      }
      // Inspect the installed API with the binding's trusted auth (matching fetch()),
      // while evaluating org/viewer grants and canResolve strictly for the underlying caller.
      const inspected = await plainResult<{ consumer: Consumer | null }>(db.inspectPageApi(auth, apiId));
      if (!inspected.consumer) {
        return { state: "not_connection", resources: [], orgResources: [] };
      }
      const org = env.ORG_DO.getByName(doNames.org(scope.orgId));
      const [info] = await plainResult<ConnectionConsumerInspection[]>(
        org.inspectConnectionsForConsumers([inspected.consumer], { ...auth, bindingId: null }),
      );
      if (!info || !info.exists || info.suspended) {
        return { state: "suspended", resources: [], orgResources: [] };
      }
      if (!info.hasGrant) {
        return { state: "needs_grant", resources: [], orgResources: [] };
      }
      if (!info.canResolve) {
        return { state: "cannot_resolve", resources: [], orgResources: info.orgResources ?? [] };
      }
      return {
        state: "ready",
        resources: info.resources,
        orgResources: info.orgResources ?? info.resources,
      };
    },
    record: (auth, run) => db.recordCodeRun(auth, run),
  });
}

/** The origin a watch's socket names when the caller's is unknown (asset URLs are relative to it). */
const INTERNAL_ORIGIN = "https://flamingo.internal";

/**
 * A Workers RPC result as plain data, the result itself disposed. These results go on to code
 * isolates over RPC; passing an RPC result object itself along keeps its call open (the Durable
 * Object's request never finishes). Also the way to type one: Workers RPC stub types cannot
 * express `Record<string, unknown>` document data.
 */
async function plainResult<T>(call: Promise<unknown>): Promise<T> {
  const result = await call;
  try {
    return structuredClone(result) as T;
  } finally {
    (result as Partial<Disposable> | null)?.[Symbol.dispose]?.();
  }
}

/** The runtime one database's code and stored bindings run in (isolates it reuses are its own). */
export function databaseCodeRuntime(env: Env, scope: { orgId: string; databaseId: string }): WorkerLoaderCodeRuntime {
  return new WorkerLoaderCodeRuntime(env.LOADER, `${scope.orgId}/${scope.databaseId}`);
}
