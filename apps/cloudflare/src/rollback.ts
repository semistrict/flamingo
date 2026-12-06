import { doNames, FlamingoError, type AuthContext } from "@flamingo/protocol";
import type { Env } from "./env.ts";

/**
 * Roll back a database to a checkpoint bookmark and ensure the restore takes effect before
 * returning. Native SQLite PITR queues the restore for the next Durable Object session, so we
 * immediately abort the running DO instance and wake the restored session to record the audit entry.
 */
export async function rollbackDatabaseCheckpoint(
  env: Env,
  auth: AuthContext,
  databaseId: string,
  checkpointId: string,
): Promise<{ restored: true; checkpointId: string; bookmark: string }> {
  const dbName = doNames.database(auth.orgId, databaseId);
  const res = await env.DATABASE_DO.getByName(dbName).rollbackToCheckpoint(auth, checkpointId);
  if (res.needsRestart) {
    try {
      await env.DATABASE_DO.getByName(dbName).abortForRestore(auth);
    } catch (err) {
      if (err instanceof FlamingoError) throw err;
      // Expected: `ctx.abort()` terminates the running DO instance and rejects the in-flight RPC.
    }
    await env.DATABASE_DO.getByName(dbName).finishRollback(auth, {
      checkpointId: res.checkpointId,
      bookmark: res.bookmark,
      label: res.label ?? null,
    });
  }
  return {
    restored: true,
    checkpointId: res.checkpointId,
    bookmark: res.bookmark,
  };
}
