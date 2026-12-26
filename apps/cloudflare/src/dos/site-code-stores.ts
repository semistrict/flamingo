import { siteCompiler } from "../code/site-compiler.ts";
import type { Env } from "../env.ts";
import { BranchSites } from "./branch-sites.ts";
import { DatabaseGitStore, type DatabaseGitDependencies } from "./database-git.ts";
import type { DatabaseObjects } from "./database-objects.ts";
import { DatabaseSiteStore, type DatabaseSiteDeps } from "./database-site.ts";
import { GitObjects } from "./git-objects.ts";
import { GitRefs } from "./git-refs.ts";
import { LegacyDeployRef, UnmovedDeploy } from "./legacy-deploy-ref.ts";
import { SiteBuilds } from "./site-builds.ts";
import { SiteCodeAccess } from "./site-code-access.ts";
import { SiteDeploys } from "./site-deploys.ts";
import { StoredContents, type StoredContentsDeps } from "./stored-contents.ts";

/** Scheduled clean-ups that were given way to, or follow a change, need not run at once. */
const GIT_GC_DELAY_MS = 15_000;

export interface SiteCodeStoreDeps
  extends Omit<DatabaseGitDependencies, "refs" | "objects" | "deploys" | "branchSites" | "access" | "legacyDeploys" | "scheduleGcSync" | "publishLiveSite">,
    Omit<DatabaseSiteDeps, "gitObjects" | "deploys" | "builds" | "legacyDeploys" | "assertOrg" | "broadcastInvalidation">,
    Omit<StoredContentsDeps, "objects"> {
  sql: SqlStorage;
  env: Pick<Env, "LOADER" | "EMULATOR" | "SITE_MANIFESTS" | "SESSION_SECRET">;
  objects: DatabaseObjects;
  assertOrg: ConstructorParameters<typeof SiteCodeAccess>[0]["assertOrg"];
  recordStorageFreedSync(bytes: number): void;
  scheduleGitGcSync(at: number): void;
  scheduleBuildCleanUpSync(at: number): void;
}

export interface SiteCodeStores {
  gitStore: DatabaseGitStore;
  siteBuilds: SiteBuilds;
  siteStore: DatabaseSiteStore;
  siteCodeStorage: SiteCodeStorage;
}

/** Assemble the stores of a site's code: its Git repository, its builds, and what it serves of them. */
export function createSiteCodeStores(deps: SiteCodeStoreDeps): SiteCodeStores {
  const { sql } = deps;
  const refs = new GitRefs(sql);
  const access = new SiteCodeAccess(deps);
  const contents = new StoredContents(deps);
  const gitObjects = new GitObjects({ ...deps, contents });
  const scheduleGcSync = () => deps.scheduleGitGcSync(Date.now() + GIT_GC_DELAY_MS);
  const unmoved = new UnmovedDeploy(refs, scheduleGcSync);
  const deploys = new SiteDeploys({ sql, refs, unmoved });

  // Moving a site to builds takes the stores that wait for it, which are bound late.
  let siteStore!: DatabaseSiteStore;
  let legacyDeploys!: LegacyDeployRef;
  const settle = () => legacyDeploys.settle();
  const onSiteChanged = () => siteStore.announceDeploy();

  const siteBuilds = new SiteBuilds({
    ...deps,
    contents,
    access,
    deploys,
    gitObjects,
    scheduleCleanUpSync: deps.scheduleBuildCleanUpSync,
    settle,
    onSiteChanged,
  });
  legacyDeploys = new LegacyDeployRef({
    transactionSync: deps.transactionSync,
    getMetaSync: deps.getMetaSync,
    refs,
    unmoved,
    gitObjects,
    deploys,
    builds: siteBuilds,
    onSiteChanged,
  });
  siteStore = new DatabaseSiteStore({ ...deps, gitObjects, deploys, builds: siteBuilds, legacyDeploys });
  const gitStore = new DatabaseGitStore({
    ...deps,
    refs,
    objects: gitObjects,
    deploys,
    branchSites: new BranchSites({
      objects: gitObjects,
      compiler: deps.env.EMULATOR?.siteCompiler ?? siteCompiler(deps.env.LOADER),
      builds: siteBuilds,
      deploys,
    }),
    access,
    legacyDeploys,
    scheduleGcSync,
    publishLiveSite: (dbMeta) => siteStore.publishLive(dbMeta),
  });
  return { gitStore, siteBuilds, siteStore, siteCodeStorage: new SiteCodeStorage(sql, gitObjects, siteBuilds, contents) };
}

/** What a site's code takes in storage, for deleting the site. */
export class SiteCodeStorage {
  readonly #sql: SqlStorage;
  readonly #gitObjects: GitObjects;
  readonly #siteBuilds: SiteBuilds;
  readonly #contents: StoredContents;

  constructor(sql: SqlStorage, gitObjects: GitObjects, siteBuilds: SiteBuilds, contents: StoredContents) {
    this.#sql = sql;
    this.#gitObjects = gitObjects;
    this.#siteBuilds = siteBuilds;
    this.#contents = contents;
  }

  /** Bytes counted towards the organization's storage. */
  storedBytesSync(): number {
    return this.#gitObjects.storedBytesSync() + this.#siteBuilds.storedBytesSync();
  }

  /** Delete what is in object storage; the rows go in the transaction that follows ({@link purgeSync}). */
  async purgeObjects(): Promise<void> {
    await this.#contents.deleteObjects([...this.#gitObjects.objectKeysSync(), ...this.#siteBuilds.objectKeysSync()]);
  }

  purgeSync(): void {
    this.#sql.exec(`
      DELETE FROM _git_refs;
      DELETE FROM _git_objects;
      DELETE FROM _git_meta;
    `);
    this.#siteBuilds.purgeSync();
  }
}
