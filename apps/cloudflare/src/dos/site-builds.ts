import { sha256Hex } from "@flamingo/core";
import type { GitObjectReader } from "@flamingo/core/git";
import {
  decodeSiteBuildFiles,
  FlamingoError,
  KEPT_SITE_BUILDS,
  RESTORE_WINDOW_MS,
  type AuditActor,
  type AuthContext,
  type SiteBuildCreated,
  type SiteBuildCreateSchema,
  type SiteBuildInfo,
  type SiteBuildList,
  type SiteBuildOfCommit,
} from "@flamingo/protocol";
import type { z } from "zod";
import type { AuditLogStore } from "./audit-log.ts";
import type { DbMeta } from "./database-lifecycle.ts";
import type { DatabaseObjects } from "./database-objects.ts";
import { SiteBuildRows, type NewSiteBuild, type SiteBuildRow } from "./site-builds/rows.ts";
import type { SiteCodeAccess } from "./site-code-access.ts";
import type { SiteDeploys } from "./site-deploys.ts";
import { readSiteSettings, siteFileEntries, type SiteIndex } from "./site-serving.ts";
import type { StoredContents } from "./stored-contents.ts";

export { SITE_BUILD_COLUMN_MIGRATIONS, SITE_BUILD_TABLES_SQL } from "./site-builds/rows.ts";

/** How long a build may take from its creation to going live. */
const UNPUBLISHED_BUILD_MS = 24 * 60 * 60_000;
/** Builds a site may have under way. Each takes a list of its files, which counts towards no quota. */
export const MAX_UNPUBLISHED_SITE_BUILDS = 10;
/** Contents stored at a time, which have to be in memory together. */
const STORE_BATCH_BYTES = 8 * 1024 * 1024;
const STORE_BATCH_FILES = 500;
/** Files read at a time to hash them. */
const CONCURRENT_READS = 6;

export type SiteBuildRequest = z.output<typeof SiteBuildCreateSchema>;

/** A file of a build Flamingo itself has at hand. */
export interface SiteBuildSourceFile {
  path: string;
  /** Read once to hash the content, and again to store it if it is new. `null`: the file is left out. */
  read(): Promise<Uint8Array | null>;
}

export interface StoreSiteBuildInput extends Omit<NewSiteBuild, "files" | "force"> {
  files: readonly SiteBuildSourceFile[];
  /** Store it even when the organization's storage quota is used up. */
  ignoreQuota?: boolean;
  /** Keep what was stored when this fails, for the next attempt at the same build to go on from. */
  resumable?: boolean;
}

export interface GoLiveOptions {
  /** Who made it live. */
  by: string | null;
  atIso: string;
  /** Someone picked a kept build: the next deploy may still build on what was live before. */
  chosen?: boolean;
  /** The branch whose push puts the build live, and the commit that branch is at now. */
  branch?: { ref: string; commit: string };
}

export interface SiteBuildsDeps {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  contents: Pick<StoredContents, "storeAll" | "object">;
  objects: Pick<DatabaseObjects, "queueDeletesSync">;
  access: Pick<SiteCodeAccess, "assertRead" | "assertWrite">;
  deploys: SiteDeploys;
  /** The site's repository, to compare a build's source commit with the live one. */
  gitObjects: GitObjectReader;
  audit: Pick<AuditLogStore, "recordSync">;
  actorFromAuth(auth: AuthContext): AuditActor;
  getMetaOrThrow(): DbMeta;
  recordStorageFreedSync(bytes: number): void;
  scheduleCleanUpSync(at: number): void;
  /** Runs before anything is read or changed: a site that has not moved to builds yet does so now. */
  settle(): Promise<void>;
  /** What the site serves has changed. */
  onSiteChanged(): Promise<void>;
}

/**
 * A site's builds: files it serves that are not in its Git repository.
 *
 * Storing a complete build and making one live are separate steps. Storing takes requests to object
 * storage and may fail half way; {@link goLiveSync} is synchronous and belongs in a transaction, so
 * visitors see all of a build or nothing of it.
 */
export class SiteBuilds {
  readonly #deps: SiteBuildsDeps;
  readonly #rows: SiteBuildRows;
  /** Builds a push or deploy under way has stored and is about to put live. */
  readonly #held = new Holds();

  constructor(deps: SiteBuildsDeps) {
    this.#deps = deps;
    this.#rows = new SiteBuildRows(deps.sql);
  }

  /* ----------------------------- Uploading a build ----------------------------- */

  async create(auth: AuthContext, request: SiteBuildRequest): Promise<SiteBuildCreated> {
    const caller = this.#deps.access.assertWrite(auth, "deploy this site");
    assertConsistentFiles(request.files);
    await this.#deps.settle();
    const { forPush, ...build } = request;
    // Git itself refuses a push that would undo someone's work, and the site does not have the commit yet.
    if (!forPush) await this.assertMayDeploy(build);
    return this.#createSync({ ...build, createdBy: caller.uid ?? null });
  }

  /** Whether whoever is about to push `commit` can do without building it. */
  async ofCommit(auth: AuthContext, commit: string): Promise<SiteBuildOfCommit> {
    this.#deps.access.assertWrite(auth, "deploy this site");
    await this.#deps.settle();
    const buildId = this.ofCommitSync(commit);
    return { buildId: buildId && this.#buildSync(buildId).clean ? buildId : null };
  }

  /** Store contents the build lists. Answers how many the site did not have yet. */
  async upload(auth: AuthContext, buildId: string, body: Uint8Array): Promise<{ stored: number }> {
    this.#deps.access.assertWrite(auth, "deploy this site");
    this.#buildSync(buildId);
    const files = new Map(decodeSiteBuildFiles(body).map((file) => [file.hash, file]));
    const listed = this.#rows.listedSizesSync(buildId, [...files.keys()]);
    for (const { hash, content } of files.values()) {
      if (listed.get(hash) !== content.byteLength) {
        throw new FlamingoError("INVALID_QUERY", `Build '${buildId}' lists no file of ${content.byteLength} bytes with hash '${hash}'.`, {
          hint: "Send only contents of files named when the build was created.",
        });
      }
      if ((await sha256Hex(content)) !== hash) {
        throw new FlamingoError("INVALID_QUERY", `The content sent for hash '${hash}' has another SHA-256.`, {
          hint: "Create a new build: the file may have changed since this one was created.",
        });
      }
    }
    return this.#storeContents(buildId, [...files.values()]);
  }

  /** Make an uploaded build live, unless someone deployed a commit it does not contain. */
  async publish(auth: AuthContext, buildId: string): Promise<SiteBuildInfo> {
    const caller = this.#deps.access.assertWrite(auth, "deploy this site");
    await this.#deps.settle();
    return this.deploy(buildId, { by: caller.uid ?? null, actor: this.#deps.actorFromAuth(caller) });
  }

  /* ----------------------------- Kept builds ----------------------------- */

  async list(auth: AuthContext): Promise<SiteBuildList> {
    this.#deps.access.assertRead(auth);
    await this.#deps.settle();
    return {
      liveBuildId: this.#deps.deploys.liveBuildIdSync(),
      builds: this.#rows.listPublishedSync().map((build) => this.#info(build)),
    };
  }

  /** Go back, or forward, to a build that has been live, whatever is live now. */
  async publishKept(auth: AuthContext, buildId: string): Promise<SiteBuildInfo> {
    const caller = this.#deps.access.assertWrite(auth, "publish a build of this site");
    await this.#deps.settle();
    const by = caller.uid ?? null;
    this.#deps.transactionSync(() => {
      const build = this.#rows.getSync(buildId);
      if (!build?.publishedAt) throw noSuchBuild(buildId);
      if (this.#deps.deploys.liveBuildIdSync() === buildId) return;
      this.goLiveSync(buildId, { by, atIso: new Date().toISOString(), chosen: true });
      this.#auditSync(build, this.#deps.actorFromAuth(caller));
    });
    await this.#deps.onSiteChanged();
    return this.#info(this.#buildSync(buildId));
  }

  /* ----------------------------- Builds Flamingo makes itself ----------------------------- */

  /**
   * Store a complete build and answer its ID. It shows once {@link goLiveSync} or {@link deploy} is
   * called. Call {@link discardSync} when done with it, live or not: it is held until then.
   */
  async store(input: StoreSiteBuildInput): Promise<string> {
    const files: HashedSourceFile[] = [];
    for (let i = 0; i < input.files.length; i += CONCURRENT_READS) {
      const hashed = await Promise.all(input.files.slice(i, i + CONCURRENT_READS).map(hashSourceFile));
      files.push(...hashed.filter((file) => file !== null));
    }
    const build = { ...input, force: false, files: files.map(({ path, hash, size }) => ({ path, hash, size })) };
    const unfinished = input.resumable ? this.#rows.findUnpublishedSync(build) : null;
    const buildId = unfinished ?? this.#createSync(build).buildId;
    this.holdSync(buildId);
    try {
      await this.#storeMissing(buildId, files, input.ignoreQuota);
    } catch (err) {
      if (input.resumable) this.#held.releaseSync(buildId);
      else this.discardSync(buildId);
      throw err;
    }
    return buildId;
  }

  async #storeMissing(buildId: string, files: readonly HashedSourceFile[], ignoreQuota?: boolean): Promise<void> {
    const byHash = new Map(files.map((file) => [file.hash, file]));
    for (const batch of inStoreBatches(this.#rows.missingSync(buildId).map((hash) => byHash.get(hash)!))) {
      const contents = await Promise.all(
        batch.map(async ({ path, hash, read }) => {
          const content = await read();
          if (!content) throw new FlamingoError("INTERNAL_ERROR", `'${path}' went away while its build was being stored.`);
          return { hash, content };
        }),
      );
      await this.#storeContents(buildId, contents, ignoreQuota);
    }
  }

  /** The build made of a commit with all its contents here, the newest if there are several. */
  ofCommitSync(commit: string): string | null {
    return this.#rows.ofCommitSync(commit).find((id) => this.#rows.missingSync(id).length === 0) ?? null;
  }

  /** Keep a build, whatever else is deployed, until {@link releaseSync} or {@link discardSync}. */
  holdSync(buildId: string): void {
    this.#buildSync(buildId);
    this.#held.holdSync(buildId);
  }

  /** Let go of a held build, which stays for as long as others of its age do. */
  releaseSync(buildId: string): void {
    this.#held.releaseSync(buildId);
  }

  /** Let go of a held build, and delete it if it never went live: nobody is going to publish it. */
  discardSync(buildId: string): void {
    this.#held.releaseSync(buildId);
    if (this.#rows.getSync(buildId)?.publishedAt !== null) return;
    this.#deps.transactionSync(() => this.#removeSync([buildId]));
  }

  /**
   * Make a complete build live as a deploy: refused if it would undo someone's work, unless it was
   * created with `force` or is given it here.
   */
  async deploy(
    buildId: string,
    { by, actor, force = false }: { by: string | null; actor: AuditActor; force?: boolean },
  ): Promise<SiteBuildInfo> {
    const { deploys, transactionSync } = this.#deps;
    for (let live = false; !live; ) {
      const revision = deploys.revisionSync();
      const build = this.#buildSync(buildId);
      if (deploys.liveBuildIdSync() === buildId) break;
      this.#assertComplete(buildId);
      await this.assertMayDeploy({ ...build, force: force || build.force });
      live = transactionSync(() => {
        // Someone deployed while the histories were compared: compare with theirs.
        if (deploys.revisionSync() !== revision) return false;
        this.goLiveSync(buildId, { by, atIso: new Date().toISOString() });
        this.#auditSync(build, actor);
        return true;
      });
    }
    await this.#deps.onSiteChanged();
    return this.#info(this.#buildSync(buildId));
  }

  /** Refuse a deploy that would undo someone's work, unless that is what it is for. */
  async assertMayDeploy({ sourceCommit, force }: Pick<NewSiteBuild, "sourceCommit" | "force">): Promise<void> {
    if (force || !sourceCommit) return;
    const reason = await this.#deps.deploys.staleReason(this.#deps.gitObjects, sourceCommit);
    if (!reason) return;
    throw new FlamingoError(
      "VERSION_CONFLICT",
      `Refusing to deploy commit '${sourceCommit.slice(0, 12)}' because ${reason} (run git pull --rebase or force-push).`,
      { hint: "Run `git pull --rebase` and deploy again, or deploy with `--force` to replace what is live." },
    );
  }

  /**
   * Point the site at a complete build, record the deploy, and let go of builds no longer kept.
   * Call it in a transaction, which may do more; the caller has decided that the build may go live,
   * and tells the rest of the world once it is.
   */
  goLiveSync(uploadedId: string, { by, atIso, chosen, branch }: GoLiveOptions): void {
    const { sourceCommit } = this.#buildSync(uploadedId);
    this.#assertComplete(uploadedId);
    // Most commits that leave the site alone build to what is kept already. That goes live again, so
    // that the kept builds are ones worth going back to.
    const same = branch ? this.#rows.publishedLikeSync(uploadedId) : null;
    const buildId = same ?? uploadedId;
    if (branch && same) {
      this.#rows.setSourceCommitSync(same, branch.commit);
      this.#rows.removeSync([uploadedId]);
    }
    const deploy = {
      commit: branch?.commit ?? sourceCommit,
      ref: branch?.ref ?? null,
      buildId,
      deployedAt: atIso,
      deployedBy: by,
    };
    if (chosen) this.#deps.deploys.recordChoiceSync(deploy);
    else this.#deps.deploys.recordSync(deploy);
    this.#rows.markPublishedSync(buildId, atIso);
    this.#removeSync(this.#rows.supersededSync(buildId, KEPT_SITE_BUILDS));
  }

  /* ----------------------------- Serving ----------------------------- */

  /** The files of build `buildId`, as the site serves them; `null` when it is not kept. */
  indexSync(buildId: string): SiteIndex | null {
    const build = this.#rows.getSync(buildId);
    if (!build) return null;
    return {
      settings: readSiteSettings(build.settings),
      files: siteFileEntries(
        this.#rows.filesSync(buildId).map(({ path, hash }) => ({ path, contentId: hash })),
        { app: build.settings.app !== undefined },
      ),
      object: (hash) =>
        this.#deps.contents.object({
          objectName: contentObjectName(hash),
          rowSync: () => this.#rows.contentSync(hash),
          recordObjectSync: (objectKey, keyId) => this.#rows.recordObjectSync(hash, objectKey, keyId),
        }),
    };
  }

  /* ----------------------------- Clean-up ----------------------------- */

  /** Delete builds that were not published in time. */
  cleanUp(now: number): void {
    this.#deps.transactionSync(() => {
      this.#removeSync(this.#rows.unpublishedSync(new Date(now - UNPUBLISHED_BUILD_MS).toISOString()));
      const oldest = this.#rows.oldestUnpublishedAtSync();
      if (oldest) this.#deps.scheduleCleanUpSync(Date.parse(oldest) + UNPUBLISHED_BUILD_MS + 1);
    });
  }

  storedBytesSync(): number {
    return this.#rows.storedBytesSync();
  }

  objectKeysSync(): string[] {
    return this.#rows.objectKeysSync();
  }

  purgeSync(): void {
    this.#rows.purgeSync();
  }

  /* ----------------------------- Internals ----------------------------- */

  #createSync(build: NewSiteBuild): SiteBuildCreated {
    const now = Date.now();
    return this.#deps.transactionSync(() => {
      const buildId = this.#rows.createSync(build, new Date(now).toISOString());
      this.#removeSync(this.#rows.excessUnpublishedSync(MAX_UNPUBLISHED_SITE_BUILDS));
      this.#deps.scheduleCleanUpSync(now + UNPUBLISHED_BUILD_MS + 1);
      return { buildId, missing: this.#rows.missingSync(buildId) };
    });
  }

  /** All of them go to object storage: visitors get them from there, without asking this Durable Object. */
  #storeContents(
    buildId: string,
    contents: ReadonlyArray<{ hash: string; content: Uint8Array }>,
    ignoreQuota = false,
  ): Promise<{ stored: number }> {
    const unknown = contents.filter(({ hash }) => !this.#rows.hasContentSync(hash));
    return this.#deps.contents.storeAll(unknown, {
      ignoreQuota,
      objectName: ({ hash }) => contentObjectName(hash),
      // Contents belong to a build that lists them: without it, nothing would ever delete them.
      assertSync: () => void this.#buildSync(buildId),
      insertSync: ({ hash, content }, stored, now) =>
        this.#rows.insertContentSync(hash, content.byteLength, stored, now),
    });
  }

  /** Delete those of `buildIds` that nobody holds. */
  #removeSync(buildIds: readonly string[]): void {
    const unused = buildIds.filter((id) => !this.#held.hasSync(id));
    if (unused.length === 0) return;
    const { freedBytes, objectKeys } = this.#rows.removeSync(unused);
    this.#deps.objects.queueDeletesSync(objectKeys, Date.now() + RESTORE_WINDOW_MS);
    if (freedBytes > 0) this.#deps.recordStorageFreedSync(freedBytes);
  }

  #buildSync(buildId: string): SiteBuildRow {
    const build = this.#rows.getSync(buildId);
    if (!build) throw noSuchBuild(buildId);
    return build;
  }

  #assertComplete(buildId: string): void {
    const missing = this.#rows.missingSync(buildId).length;
    if (missing === 0) return;
    throw new FlamingoError("ASSET_NOT_UPLOADED", `Build '${buildId}' cannot go live: ${missing} of its contents ${missing === 1 ? "is" : "are"} missing.`, {
      details: { buildId, missing },
      hint: "Send them with POST …/builds/:buildId/files, then publish the build again.",
    });
  }

  #auditSync(build: SiteBuildRow, actor: AuditActor): void {
    const { databaseId, name } = this.#deps.getMetaOrThrow();
    this.#deps.audit.recordSync({
      action: "git.deploy",
      resourceType: "git",
      resourceId: databaseId,
      resourceName: name,
      actor,
      details: { buildId: build.id, ...(build.sourceCommit ? { commit: build.sourceCommit } : {}) },
    });
  }

  #info(build: SiteBuildRow): SiteBuildInfo {
    return {
      id: build.id,
      sourceCommit: build.sourceCommit,
      createdAt: build.createdAt,
      createdBy: build.createdBy,
      publishedAt: build.publishedAt ?? build.createdAt,
      live: this.#deps.deploys.liveBuildIdSync() === build.id,
      fileCount: build.fileCount,
      sizeBytes: build.sizeBytes,
    };
  }
}

const contentObjectName = (hash: string) => `builds/${hash}`;

type HashedSourceFile = SiteBuildSourceFile & { hash: string; size: number };

async function hashSourceFile(file: SiteBuildSourceFile): Promise<HashedSourceFile | null> {
  const content = await file.read();
  return content && { ...file, hash: await sha256Hex(content), size: content.byteLength };
}

function inStoreBatches(files: readonly HashedSourceFile[]): HashedSourceFile[][] {
  const batches: HashedSourceFile[][] = [];
  let bytes = Number.POSITIVE_INFINITY;
  for (const file of files) {
    if (bytes + file.size > STORE_BATCH_BYTES || batches.at(-1)!.length === STORE_BATCH_FILES) {
      batches.push([]);
      bytes = 0;
    }
    batches.at(-1)!.push(file);
    bytes += file.size;
  }
  return batches;
}

/** One file per path, and one size per content. */
function assertConsistentFiles(files: SiteBuildRequest["files"]): void {
  const paths = new Set<string>();
  const sizes = new Map<string, number>();
  for (const { path, hash, size } of files) {
    if (paths.has(path)) throw new FlamingoError("INVALID_QUERY", `The build lists '${path}' more than once.`);
    if ((sizes.get(hash) ?? size) !== size) {
      throw new FlamingoError("INVALID_QUERY", `The build lists hash '${hash}' with different sizes.`);
    }
    paths.add(path);
    sizes.set(hash, size);
  }
}

function noSuchBuild(buildId: string): FlamingoError {
  return new FlamingoError("NOT_FOUND", `This site has no build '${buildId}'.`, {
    details: { buildId },
    hint: `List the site's builds with site_inspect({ section: "builds" }). A site keeps its live build and the ${KEPT_SITE_BUILDS} others that were live last; an upload is deleted when it was not published within a day, or ${MAX_UNPUBLISHED_SITE_BUILDS} newer ones wait to be.`,
  });
}

/** IDs in use, each until released as often as it was held. */
class Holds {
  readonly #counts = new Map<string, number>();

  hasSync(id: string): boolean {
    return this.#counts.has(id);
  }

  holdSync(id: string): void {
    this.#counts.set(id, (this.#counts.get(id) ?? 0) + 1);
  }

  releaseSync(id: string): void {
    const left = (this.#counts.get(id) ?? 0) - 1;
    if (left > 0) this.#counts.set(id, left);
    else this.#counts.delete(id);
  }
}
