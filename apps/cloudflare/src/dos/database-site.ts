import { toFlamingoError, type AuthContext, type SiteChangeArea } from "@flamingo/protocol";
import type { DbMeta } from "./database-lifecycle.ts";
import type { GitObjects } from "./git-objects.ts";
import { readCommitSite } from "./git-site-serving.ts";
import type { LegacyDeployRef } from "./legacy-deploy-ref.ts";
import type { SiteBuilds } from "./site-builds.ts";
import type { LiveSite, SiteDeploys } from "./site-deploys.ts";
import {
  listSitePages,
  resolveSitePage,
  summarizeSite,
  type DatabaseSiteSummary,
  type ResolvedSitePage,
  type SiteIndex,
  type SiteServingDeps,
} from "./site-serving.ts";

export interface DatabaseSiteDeps extends SiteServingDeps {
  gitObjects: GitObjects;
  deploys: Pick<SiteDeploys, "liveSync">;
  builds: Pick<SiteBuilds, "indexSync">;
  legacyDeploys: Pick<LegacyDeployRef, "settle" | "readSite">;
  getMetaSync(): DbMeta | null;
  setOrgDatabaseSiteInfo(
    dbMeta: Pick<DbMeta, "orgId" | "databaseId">,
    summary: DatabaseSiteSummary,
  ): Promise<void>;
  broadcastInvalidation(areas: readonly SiteChangeArea[]): void;
}

/** What the site serves: its live build, or the files of a commit while there is none. */
export class DatabaseSiteStore {
  readonly #deps: DatabaseSiteDeps;
  #loaded: { key: string; index: SiteIndex | null } | null = null;

  constructor(deps: DatabaseSiteDeps) {
    this.#deps = deps;
  }

  async resolvePage(auth: AuthContext, rawRoute: string): Promise<ResolvedSitePage | null> {
    return resolveSitePage(this.#deps, () => this.#index(), auth, rawRoute);
  }

  async computeSummary(): Promise<DatabaseSiteSummary> {
    return summarizeSite(this.#deps.getMetaSync() ? await this.#index() : null);
  }

  /** The summary the organization stores, which names no route but the root. */
  async getSummary(): Promise<DatabaseSiteSummary> {
    const summary = await this.computeSummary();
    return summary.siteRoute === "/" ? summary : { ...summary, siteRoute: null };
  }

  async entryRoute(): Promise<string | null> {
    return (await this.computeSummary()).siteRoute;
  }

  async listPages(): Promise<Array<{ route: string; contentType: string }>> {
    return listSitePages(await this.#index());
  }

  async syncSummaryToOrg(dbMeta: Pick<DbMeta, "orgId" | "databaseId">): Promise<void> {
    const summary = await this.getSummary();
    try {
      await this.#deps.setOrgDatabaseSiteInfo(dbMeta, summary);
    } catch (err) {
      if (toFlamingoError(err).code !== "NOT_FOUND") throw err;
    }
  }

  /** Tell the organization and open pages that something else is live. */
  async announceDeploy(): Promise<void> {
    const dbMeta = this.#deps.getMetaSync();
    if (!dbMeta) return;
    try {
      await this.syncSummaryToOrg(dbMeta);
    } finally {
      this.#deps.broadcastInvalidation(["site", "meta", "git", "audit"]);
    }
  }

  /** The files are read again only when something else is live. */
  async #index(): Promise<SiteIndex | null> {
    await this.#deps.legacyDeploys.settle();
    const live = this.#deps.deploys.liveSync();
    if (!live) return null;
    const key = `${live.kind} ${live.id} ${live.since}`;
    if (this.#loaded?.key !== key) this.#loaded = { key, index: await this.#load(live) };
    return this.#loaded.index;
  }

  async #load({ kind, id, since }: LiveSite): Promise<SiteIndex | null> {
    if (kind === "build") return this.#deps.builds.indexSync(id, since);
    if (kind === "unmoved-deploy") return this.#deps.legacyDeploys.readSite(id, since);
    return this.#readCommit(id, since);
  }

  async #readCommit(oid: string, updatedAt: string): Promise<SiteIndex | null> {
    const { gitObjects } = this.#deps;
    const site = await readCommitSite(gitObjects, oid);
    return (
      site && {
        revision: oid,
        updatedAt,
        files: site.files,
        settings: site.settings,
        locate: (blobOid) => gitObjects.locateBlob(blobOid),
      }
    );
  }
}
