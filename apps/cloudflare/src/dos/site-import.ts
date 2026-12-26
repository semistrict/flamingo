import {
  DEFAULT_SEED_FILENAMES,
  FlamingoError,
  MAX_BATCH_OPS,
  parseJsonc,
  parseSeedFile,
  PROJECT_MANIFEST_FILENAMES,
  type AuditActor,
  type BatchOperation,
} from "@flamingo/protocol";
import type { DatabaseGitStore, GitImportOutcome, ImportedBuild } from "./database-git.ts";
import type { DatabaseWritesStore } from "./database-writes.ts";
import type { RecordStore } from "./record-store.ts";
import { serviceAuth } from "./service-auth.ts";

export interface SiteImportInput {
  /** The commit to bring `refs/heads/main` to, and a Git pack holding its whole history. */
  commit: string;
  pack: Uint8Array;
  /** What the commit builds to; null when its files are served as they are. */
  build: { settings: ImportedBuild["settings"]; files: ReadonlyArray<{ path: string; content: Uint8Array }> } | null;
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
  const { build } = input;
  const outcome = await deps.gitStore.importCommit({
    ...input,
    // Functions do not go from one object to another, and this comes from the organization's.
    build: build && { settings: build.settings, files: build.files.map(({ path, content }) => ({ path, read: async () => content })) },
  });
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
    // A record without an ID gets one by its place in the file, so a second run finds it.
    return parseSeedFile(source, path).map((doc, i) => ({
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
