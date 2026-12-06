import { doNames, FlamingoError, toFlamingoError, type AuthContext } from "@flamingo/protocol";
import type { Env } from "./env.ts";

/** How many times the restored session is called to record the rollback (the first call may restart the object). */
const RECORD_ATTEMPTS = 3;

/**
 * Roll a database back to a checkpoint: the one way every entrypoint does it.
 *
 * Where the platform keeps point-in-time history, the database arms a restore of its storage for
 * its next session and answers. The next entry into the session that armed it restarts the object
 * (`ctx.abort()`, as the platform documents after arming a restore), so nothing is served or
 * written by a session whose storage is about to be replaced. The rollback is then recorded in the
 * restored session: an audit entry written before the restart would be restored away. That call is
 * the entry that restarts the object if nothing else did first, so it is retried with a fresh stub
 * (a stub that saw its object reset is not reused).
 */
export async function rollbackDatabase(
  env: Env,
  auth: AuthContext,
  databaseId: string,
  checkpointId: string,
): Promise<{ restored: true; checkpointId: string; bookmark: string }> {
  const stub = () => env.DATABASE_DO.getByName(doNames.database(auth.orgId, databaseId));
  const { restart, ...rollback } = await stub().rollbackToCheckpoint(auth, checkpointId);
  if (restart) await recordInRestoredSession(() => stub().recordRestoredRollback(auth, rollback));
  return { restored: true, checkpointId: rollback.checkpointId, bookmark: rollback.bookmark };
}

async function recordInRestoredSession(record: () => Promise<void>): Promise<void> {
  let restarting: unknown;
  for (let attempt = 0; attempt < RECORD_ATTEMPTS; attempt++) {
    try {
      await record();
      return;
    } catch (err) {
      // A Flamingo error comes from the restored session itself: no point in calling it again.
      if (toFlamingoError(err).code !== "INTERNAL_ERROR") throw err;
      restarting = err;
    }
  }
  throw new FlamingoError(
    "INTERNAL_ERROR",
    "The database was rolled back to the checkpoint, but it did not answer after restarting, so the rollback is missing from its audit log.",
    {
      cause: restarting,
      hint: "The rollback itself is done: check the database's records. Do not roll back again unless they are not as at the checkpoint.",
    },
  );
}
