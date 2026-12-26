import { toFlamingoError, type AuthContext, type SiteChangeArea } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import type { SiteManifest, SiteVersion } from "../site-files/manifest.ts";
import type { DbMeta } from "./database-lifecycle.ts";
import type { GitObjects } from "./git-objects.ts";
import { readCommitSite } from "./git-site-serving.ts";
import type { LegacyDeployRef } from "./legacy-deploy-ref.ts";
import type { SiteBuilds } from "./site-builds.ts";
import { isSameSite, type SiteDeploys } from "./site-deploys.ts";
import { SiteManifests } from "./site-manifests.ts";
import {
  listSitePages,
  resolveSitePage,
  summarizeSite,
  type DatabaseSiteSummary,
  type ResolvedSitePage,
  type ServedSite,
  type SiteIndex,
  type SiteServingDeps,
} from "./site-serving.ts";

export interface DatabaseSiteDeps extends SiteServingDeps {
  env: Pick<Env, "SITE_MANIFESTS" | "SESSION_SECRET">;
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
  readonly #manifests: SiteManifests;
  #loaded: ServedSite | null = null;

  constructor(deps: DatabaseSiteDeps) {
    this.#deps = deps;
    this.#manifests = new SiteManifests({ env: deps.env, loadIndex: (version) => this.#loadVersion(version) });
  }

  async resolvePage(auth: AuthContext, rawRoute: string): Promise<ResolvedSitePage | null> {
    return resolveSitePage(this.#deps, () => this.#served(), auth, rawRoute);
  }

  /** The version visitors get now, if there is one. */
  async liveVersion(): Promise<SiteVersion | null> {
    const site = await this.#served();
    return site && { kind: site.live.kind, id: site.live.id };
  }

  /** Everything the Worker needs to serve a version; `null` when the site does not have it (any more). */
  async manifest(version: SiteVersion): Promise<SiteManifest | null> {
    const dbMeta = this.#deps.getMetaSync();
    return dbMeta && this.#manifests.publish(dbMeta, version);
  }

  async computeSummary(): Promise<DatabaseSiteSummary> {
    return summarizeSite(this.#deps.getMetaSync() ? await this.#served() : null);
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
    return listSitePages((await this.#served())?.index ?? null);
  }

  async syncSummaryToOrg(dbMeta: Pick<DbMeta, "orgId" | "databaseId">): Promise<void> {
    const summary = await this.getSummary();
    try {
      await this.#deps.setOrgDatabaseSiteInfo(dbMeta, summary);
    } catch (err) {
      if (toFlamingoError(err).code !== "NOT_FOUND") throw err;
    }
  }

  /**
   * Something else is live: have its files where visitors get them before anyone asks, and tell the
   * organization. Files that cannot be put there now are when someone opens the site.
   */
  async publishLive(dbMeta: Pick<DbMeta, "orgId" | "databaseId">): Promise<void> {
    const published = this.liveVersion().then((version) => version && this.manifest(version));
    const [synced] = await Promise.all([
      this.syncSummaryToOrg(dbMeta).then(() => null, (error: unknown) => ({ error })),
      published.catch((err: unknown) => console.error(`Publishing the files of site '${dbMeta.databaseId}' failed:`, err)),
    ]);
    if (synced) throw synced.error;
  }

  /** {@link publishLive}, and tell open pages. */
  async announceDeploy(): Promise<void> {
    const dbMeta = this.#deps.getMetaSync();
    if (!dbMeta) return;
    try {
      await this.publishLive(dbMeta);
    } finally {
      this.#deps.broadcastInvalidation(["site", "meta", "git", "audit"]);
    }
  }

  /** The files are read again only when something else is live. */
  async #served(): Promise<ServedSite | null> {
    await this.#deps.legacyDeploys.settle();
    const live = this.#deps.deploys.liveSync();
    if (!live) return null;
    if (!isSameSite(this.#loaded?.live ?? null, live)) {
      const index = await this.#loadIndex(live);
      this.#loaded = index && { live, index };
    }
    return this.#loaded && { live, index: this.#loaded.index };
  }

  async #loadVersion(version: SiteVersion): Promise<SiteIndex | null> {
    return isSameSite(this.#loaded?.live ?? null, version) ? this.#loaded!.index : this.#loadIndex(version);
  }

  async #loadIndex({ kind, id }: SiteVersion): Promise<SiteIndex | null> {
    if (kind === "build") return this.#deps.builds.indexSync(id);
    if (kind === "unmoved-deploy") return this.#deps.legacyDeploys.readSite(id);
    const { gitObjects } = this.#deps;
    const site = await readCommitSite(gitObjects, id);
    return site && { files: site.files, settings: site.settings, object: (oid) => gitObjects.servedBlob(oid) };
  }
}
