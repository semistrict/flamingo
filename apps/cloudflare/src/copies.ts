import {
  createId,
  defaultCloneName,
  doNames,
  FlamingoError,
  type AuditSource,
  type AuthContext,
  type CloneDatabaseInput,
  type ClonedDatabase,
  type DatabaseCopyManifest,
  type DatabaseCopyOrigin,
  type DatabaseCopyResult,
  type DatabaseMeta,
} from "@flamingo/protocol";
import type { Env } from "./env.ts";
import { assertDatabaseGrant, auditActorFromAuth } from "./auth.ts";

/**
 * Databases created as a copy of another: a template instantiated from any organization it is
 * shared with, or a clone within the caller's own organization. Both run the same lifecycle: the
 * new database is provisioned closed, its DatabaseDO fills itself from the source, and it opens
 * once the copy completes (or is removed again if the copy fails).
 */

/** A signed-in member (or service principal) of the caller's organization, who will own the copy. */
export function assertCanOwnCopy(caller: AuthContext, action: string): string {
  if (!caller.uid || (!caller.member && caller.principalType !== "service")) {
    throw new FlamingoError("UNAUTHENTICATED", `Sign in to ${action}.`);
  }
  return caller.uid;
}

/** The folder a copy goes in: it must exist in the caller's organization (`null` = Unfiled). */
export async function resolveCopyFolder(env: Env, caller: AuthContext, folderId: string | null | undefined): Promise<string | null> {
  const id = folderId?.trim() || null;
  if (id && !(await env.ORG_DO.getByName(doNames.org(caller.orgId)).getFolder(id))) {
    throw new FlamingoError("NOT_FOUND", `Folder '${id}' not found.`, {
      hint: "List existing folders with org_overview or create one with folders_create.",
    });
  }
  return id;
}

/**
 * Create a database in the caller's organization holding a copy of `manifest`'s source. An `id`
 * that already exists returns that database untouched (`created: false`, nothing copied), so a
 * retry with the same `id` never deletes or overwrites anything.
 */
export async function createDatabaseCopy(
  env: Env,
  caller: AuthContext,
  input: {
    name: string;
    id: string;
    folderId: string | null;
    manifest: DatabaseCopyManifest;
    copiedFrom: DatabaseCopyOrigin;
  },
  source: AuditSource,
): Promise<{ database: DatabaseMeta; copied: DatabaseCopyResult | null }> {
  const ownerId = assertCanOwnCopy(caller, "copy a database");
  const org = env.ORG_DO.getByName(doNames.org(caller.orgId));
  const importToken = createId("key");
  const { database, created } = await org.provisionDatabase({
    name: input.name,
    id: input.id,
    ownerId,
    folderId: input.folderId,
    importToken,
    actorAgent: caller.actorAgent ?? null,
    actor: auditActorFromAuth(caller, source),
    copiedFrom: input.copiedFrom,
  });
  if (!created) return { database, copied: null };
  let copied: DatabaseCopyResult;
  try {
    copied = await env.DATABASE_DO.getByName(doNames.database(caller.orgId, database.id)).importCopy(
      caller,
      input.manifest,
      importToken,
    );
  } catch (err) {
    // Only this unfinished copy is removed, never a database that replaced it.
    await org.abortImport(database.id, importToken);
    throw err;
  }
  await org.finishImport(database.id, importToken);
  return { database: (await org.getDatabaseMeta(database.id)) ?? database, copied };
}

/**
 * Clone one of the caller's organization's databases into a new one they own: its rules, documents
 * and files if they own the source, else its rules and the documents (with their files) that
 * Security Rules let them read. Secrets and `$identity` values are bound to the source and are not
 * copied; nor are its roles, sessions, checkpoints or audit log.
 */
export async function cloneDatabase(
  env: Env,
  caller: AuthContext,
  input: CloneDatabaseInput,
  source: AuditSource = "api",
): Promise<ClonedDatabase> {
  assertCanOwnCopy(caller, "clone a database");
  assertDatabaseGrant(caller, input.databaseId);
  const org = env.ORG_DO.getByName(doNames.org(caller.orgId));
  const sourceMeta = await org.getDatabaseMeta(input.databaseId);
  if (!sourceMeta) {
    throw new FlamingoError("NOT_FOUND", `Database '${input.databaseId}' not found.`, {
      hint: "List your organization's databases with org_overview.",
    });
  }
  const id = input.id ?? createId("database");
  if (id === sourceMeta.id) {
    throw new FlamingoError("INVALID_QUERY", "A clone needs an id of its own; omit 'id' to generate one.");
  }
  const name = input.name?.trim() || defaultCloneName(sourceMeta.name);
  const folderId = await resolveCopyFolder(
    env,
    caller,
    input.folderId === undefined ? (sourceMeta.folderId ?? null) : input.folderId,
  );
  // Decides what the caller may copy (and audits the clone there) before anything is created.
  const manifest = await env.DATABASE_DO.getByName(doNames.database(caller.orgId, sourceMeta.id)).exportCloneManifest(
    caller,
    { databaseId: id, name },
  );
  const { database, copied } = await createDatabaseCopy(
    env,
    caller,
    { name, id, folderId, manifest, copiedFrom: { kind: "clone", databaseId: sourceMeta.id } },
    source,
  );
  const partial = copied
    ? copied.partial
    : await env.DATABASE_DO.getByName(doNames.database(caller.orgId, database.id)).isPartialCopy();
  return { database, copied, partial };
}
