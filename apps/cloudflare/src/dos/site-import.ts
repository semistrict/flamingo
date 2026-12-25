import {
  DEFAULT_SEED_FILENAMES,
  FlamingoError,
  MAX_BATCH_OPS,
  parseJsonc,
  PROJECT_MANIFEST_FILENAMES,
  ProjectSeedFileSchema,
  type AuditActor,
  type BatchOperation,
} from "@flamingo/protocol";
import type { DatabaseGitStore, GitImportOutcome } from "./database-git.ts";
import type { DatabaseWritesStore } from "./database-writes.ts";
import type { RecordStore } from "./record-store.ts";
import { serviceAuth } from "./service-auth.ts";

export interface SiteImportInput {
  /** The commit to bring `refs/heads/main` to, and a Git pack holding its whole history. */
  commit: string;
  pack: Uint8Array;
  /** The commit the last import left the branch at: still there, nobody has edited the site's code. */
  replaces: string | null;
  /** Also create the records of the project's seed file that do not exist. */
  seed: boolean;
  actor: AuditActor;
}

export interface SiteImportDependencies {
  gitStore: Pick<DatabaseGitStore, "importCommit" | "readMainFile">;
  writes: Pick<DatabaseWritesStore, "batch">;
  records: Pick<RecordStore, "getSync">;
  getOrgId(): string;
}

/**
 * Import a project's Git history into this site, and its seed records. Running it again after it
 * failed part way finishes the job: a commit already there stays, and so does every existing record.
 */
export async function importSite(deps: SiteImportDependencies, input: SiteImportInput): Promise<GitImportOutcome> {
  const outcome = await deps.gitStore.importCommit(input);
  if (input.seed && outcome !== "diverged") await createSeedRecords(deps, input.actor);
  return outcome;
}

async function createSeedRecords(deps: SiteImportDependencies, actor: AuditActor): Promise<void> {
  const missing = (await readSeed(deps.gitStore)).filter((op) => !deps.records.getSync(`${op.collection}/${op.id}`));
  const auth = serviceAuth({
    orgId: deps.getOrgId(),
    uid: "sys_import",
    name: actor.name ?? "Flamingo",
    scopes: ["data:read", "data:write"],
  });
  for (let i = 0; i < missing.length; i += MAX_BATCH_OPS) {
    await deps.writes.batch(auth, missing.slice(i, i + MAX_BATCH_OPS));
  }
}

async function readSeed(
  gitStore: SiteImportDependencies["gitStore"],
): Promise<Array<Extract<BatchOperation, { op: "create" }> & { id: string }>> {
  const declared = await declaredSeedPath(gitStore);
  for (const path of declared ? [declared] : DEFAULT_SEED_FILENAMES) {
    const source = await gitStore.readMainFile(path);
    if (source === null) continue;
    const parsed = ProjectSeedFileSchema.safeParse(parseJsonc(source, path));
    if (!parsed.success) {
      throw new FlamingoError("INVALID_QUERY", `${path} is not a valid seed file: ${parsed.error.issues[0]?.message}`);
    }
    const documents = Array.isArray(parsed.data) ? parsed.data : parsed.data.documents;
    // A record without an ID gets one by its place in the file, so a second run finds it.
    return documents.map((doc, i) => ({
      op: "create" as const,
      collection: doc.collection,
      id: doc.id ?? `seed-${i}`,
      data: doc.data,
    }));
  }
  return [];
}

async function declaredSeedPath(gitStore: SiteImportDependencies["gitStore"]): Promise<string | undefined> {
  for (const filename of PROJECT_MANIFEST_FILENAMES) {
    const source = await gitStore.readMainFile(filename);
    if (source !== null) return parseJsonc<{ seed?: string }>(source, filename).seed;
  }
  return undefined;
}
