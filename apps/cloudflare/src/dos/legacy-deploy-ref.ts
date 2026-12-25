import { findSiteAppEntry } from "@flamingo/core";
import {
  handleGitReceivePack,
  isFileMode,
  isTreeMode,
  isValidOid,
  parseTreeObject,
  readCommit,
  readPushedRefNames,
  type GitObject,
  type GitObjectReader,
  type GitRepoStore,
} from "@flamingo/core/git";
import { FlamingoError, toFlamingoError, type AuditActor } from "@flamingo/protocol";
import { InFlight } from "../in-flight.ts";
import type { GitObjects } from "./git-objects.ts";
import type { DbMeta } from "./database-lifecycle.ts";
import type { GitRefs } from "./git-refs.ts";
import type { SiteBuilds, SiteBuildSourceFile } from "./site-builds.ts";
import type { SiteDeploys } from "./site-deploys.ts";
import { readSiteSettings, siteFileEntries, type SiteIndex, type SiteServingSettings } from "./site-serving.ts";

/**
 * Before sites had builds, `flamingo deploy` committed what a site serves to a ref of its Git
 * repository, with its settings in a file. This turns such commits into builds: the one a site
 * still has, and the ones CLI 0.7.0 and older keep pushing.
 */

const DEPLOY_REF = "refs/flamingo/deploy";
const SETTINGS_FILE = ".flamingo-deploy.json";
/** How long a site that could not be moved is served as it is before the next attempt. */
const RETRY_MOVE_MS = 60_000;

interface DeployCommit {
  sourceCommit: string | null;
  force: boolean;
  settings: SiteServingSettings;
  /** The blob of each path. */
  files: Map<string, string>;
}

/** The deploy a site still has in its repository. It is what the site serves, until anything newer is. */
export class UnmovedDeploy {
  readonly #refs: Pick<GitRefs, "getSync" | "deleteSync">;
  readonly #scheduleGitGcSync: () => void;

  constructor(refs: Pick<GitRefs, "getSync" | "deleteSync">, scheduleGitGcSync: () => void) {
    this.#refs = refs;
    this.#scheduleGitGcSync = scheduleGitGcSync;
  }

  currentSync(): { oid: string; updatedAt: string } | null {
    return this.#refs.getSync(DEPLOY_REF);
  }

  /** Let go of it, and of the objects only it has. */
  forgetSync(): void {
    if (!this.currentSync()) return;
    this.#refs.deleteSync(DEPLOY_REF);
    this.#scheduleGitGcSync();
  }
}

export interface LegacyDeployRefDeps {
  transactionSync<T>(fn: () => T): T;
  refs: Pick<GitRefs, "headSync">;
  unmoved: UnmovedDeploy;
  gitObjects: GitObjects;
  deploys: Pick<SiteDeploys, "currentSync" | "clearSync">;
  builds: Pick<SiteBuilds, "assertMayDeploy" | "store" | "goLiveSync" | "deploy" | "discardSync">;
  getMetaSync(): DbMeta | null;
  onSiteChanged(): Promise<void>;
}

export class LegacyDeployRef {
  readonly #deps: LegacyDeployRefDeps;
  readonly #moves = new InFlight<void>();
  #nextMoveAt = 0;

  constructor(deps: LegacyDeployRefDeps) {
    this.#deps = deps;
  }

  /** Whether `refName` may not be pushed along with others. */
  isDeployRef(refName: string): boolean {
    return refName === DEPLOY_REF;
  }

  /** Whether a push is one of an old CLI's deploys. */
  isDeployPush(requestBody: Uint8Array): boolean {
    const refNames = readPushedRefNames(requestBody);
    return refNames.length > 0 && refNames.every((name) => name === DEPLOY_REF);
  }

  /**
   * Make the deploy a site still has in its repository its live build. Does nothing for any other
   * site. Requests that come meanwhile wait for it. If it fails, the site goes on as it is, with
   * {@link readSite}, and a request some time later tries again.
   */
  async settle(): Promise<void> {
    if (!this.#deps.unmoved.currentSync() || Date.now() < this.#nextMoveAt) return;
    await this.#moves.run(DEPLOY_REF, async () => {
      try {
        await this.#move();
      } catch (err) {
        this.#nextMoveAt = Date.now() + RETRY_MOVE_MS;
        console.error(`Moving site '${this.#deps.getMetaSync()?.databaseId}' to builds failed; it is tried again.`, err);
      }
    });
  }

  /** The files of a deploy that is not a build yet, as the site serves them. */
  async readSite(commitOid: string, updatedAt: string): Promise<SiteIndex | null> {
    const { gitObjects } = this.#deps;
    const commit = await readDeployCommit(gitObjects, commitOid);
    return (
      commit && {
        revision: commitOid,
        updatedAt,
        settings: commit.settings,
        files: siteFileEntries([...commit.files].map(([path, contentId]) => ({ path, contentId })), { app: false }),
        locate: (oid) => gitObjects.locateBlob(oid),
      }
    );
  }

  /** Take an old CLI's deploy: its commit is never stored, only what it makes the site serve. */
  async receiveDeploy(requestBody: Uint8Array, caller: { by: string | null; actor: AuditActor }) {
    const { refs, gitObjects } = this.#deps;
    const pushed = new Map<string, GitObject>();
    const store: GitRepoStore = {
      getHead: async () => refs.headSync(),
      listRefs: async () => [],
      objectType: async (oid) => pushed.get(oid)?.type ?? gitObjects.typeSync(oid),
      readObject: async (oid) => pushed.get(oid) ?? gitObjects.readObject(oid),
      putObjects: async (objects) => {
        for (const object of objects) pushed.set(object.oid, object);
      },
      applyRefUpdates: (commands) =>
        Promise.all(
          commands.map(async ({ refName, newOid }) => {
            try {
              await this.#deploy(store, newOid, caller);
              return { refName, ok: true };
            } catch (err) {
              return { refName, ok: false, error: toFlamingoError(err).message };
            }
          }),
        ),
    };
    return handleGitReceivePack(store, requestBody);
  }

  async #deploy(objects: GitObjectReader, commitOid: string, caller: { by: string | null; actor: AuditActor }): Promise<void> {
    const commit = await readDeployCommit(objects, commitOid);
    if (!commit) throw new FlamingoError("INVALID_QUERY", `Ref '${DEPLOY_REF}' must point to a commit object.`);
    if (findSiteAppEntry(commit.files.keys())) return this.#assertAppLive(commit);
    await this.#deps.builds.assertMayDeploy(commit);
    const buildId = await this.#deps.builds.store({ ...commit, files: sourceFiles(objects, commit), createdBy: caller.by });
    try {
      await this.#deps.builds.deploy(buildId, { ...caller, force: commit.force });
    } finally {
      this.#deps.builds.discardSync(buildId);
    }
  }

  /**
   * An app comes here as its source, which cannot be served. Usually there is nothing left to do: old
   * CLIs push `main` first, and that has put the compiled app live.
   */
  #assertAppLive({ sourceCommit }: DeployCommit): void {
    const live = this.#deps.deploys.currentSync();
    if (sourceCommit && live?.commit === sourceCommit && live.ref !== null && live.buildId !== null) return;
    throw new FlamingoError("INVALID_QUERY", "This CLI is too old to deploy a site with an app.jsx or app.tsx. Use @semistrict/flamingo@latest.", {
      hint: "Run 'npx @semistrict/flamingo@latest deploy', or push the commit to the site's main branch.",
    });
  }

  async #move(): Promise<void> {
    const { unmoved, gitObjects, deploys, builds } = this.#deps;
    const ref = unmoved.currentSync();
    if (!ref) return;
    const recorded = deploys.currentSync();
    const by = recorded?.ref === DEPLOY_REF ? recorded.deployedBy : null;
    const commit = await readDeployCommit(gitObjects, ref.oid);
    // The site was moved, not deployed: its files are stored already, so a full quota is no reason to stop.
    const attempt = { createdBy: by, ignoreQuota: true, resumable: true };
    const buildId = commit && (await builds.store({ ...commit, files: sourceFiles(gitObjects, commit), ...attempt }));
    this.#deps.transactionSync(() => {
      // Someone deployed meanwhile.
      if (unmoved.currentSync()?.oid !== ref.oid) return;
      if (buildId) builds.goLiveSync(buildId, { by, atIso: ref.updatedAt });
      else if (recorded?.ref === DEPLOY_REF) deploys.clearSync();
      unmoved.forgetSync();
    });
    if (buildId) builds.discardSync(buildId);
    await this.#deps.onSiteChanged().catch((err: unknown) => {
      console.error("Announcing a site's move to builds failed:", err);
    });
  }
}

function sourceFiles(objects: GitObjectReader, { files }: DeployCommit): SiteBuildSourceFile[] {
  return [...files].map(([path, oid]) => ({ path, read: async () => (await objects.readObject(oid))?.content ?? null }));
}

/** `null` when there is no such commit. */
async function readDeployCommit(objects: GitObjectReader, commitOid: string): Promise<DeployCommit | null> {
  const commit = await readCommit(objects, commitOid);
  if (!commit?.tree) return null;
  const files = new Map<string, string>();
  const settingsOid = await listFiles(objects, commit.tree, "", files);
  const settings = settingsOid ? await readSettings(objects, settingsOid) : {};
  return {
    sourceCommit:
      typeof settings.sourceCommit === "string" && isValidOid(settings.sourceCommit) ? settings.sourceCommit : null,
    force: settings.force === true,
    settings: readSiteSettings(settings),
    files,
  };
}

/** Collects the tree's files, and answers the ID of the settings file, which is not one of them. */
async function listFiles(
  objects: GitObjectReader,
  treeOid: string,
  prefix: string,
  files: Map<string, string>,
): Promise<string | null> {
  const tree = await objects.readObject(treeOid);
  if (tree?.type !== "tree") return null;
  let settingsOid: string | null = null;
  for (const { name, mode, oid } of parseTreeObject(tree.content)) {
    const path = `${prefix}${name}`;
    if (isTreeMode(mode)) {
      await listFiles(objects, oid, `${path}/`, files);
    } else if (path === SETTINGS_FILE) {
      settingsOid = oid;
    } else if (isFileMode(mode)) {
      files.set(path, oid);
    }
  }
  return settingsOid;
}

async function readSettings(objects: GitObjectReader, oid: string): Promise<Record<string, unknown>> {
  try {
    const settings: unknown = JSON.parse(new TextDecoder().decode((await objects.readObject(oid))?.content));
    return settings && typeof settings === "object" ? (settings as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
