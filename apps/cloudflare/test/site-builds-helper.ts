import { runInDurableObject, SELF } from "cloudflare:test";
import {
  BUILD_FOLLOWS_HEADER,
  encodeSiteBuildFiles,
  type SiteBuildCreate,
  type SiteBuildCreated,
  type SiteBuildInfo,
  type SiteBuildList,
} from "@flamingo/protocol";
import { mintSandboxToken } from "../src/sites/sandbox-token.ts";
import { ORIGIN, setupOrg } from "./encryption-helpers.ts";
import { env } from "./env.ts";
import {
  deployTestSiteDo,
  moveBranchesHttp,
  moveBranchHttp,
  pushNewBranchesHttp,
  pushTestFilesHttp,
  testBuildFile,
  tryPushTestFilesHttp,
  type DeployTestSiteOptions,
  type TestBuild,
  type TestSiteFiles,
} from "./git-site-helper.ts";

export type BuildFile = Awaited<ReturnType<typeof testBuildFile>>;

/** More than SQLite keeps, so that it goes to object storage. */
export const large = (name: string) => `${name} ${"x".repeat(70_000)}`;

export const buildFiles = (files: Record<string, string>): Promise<BuildFile[]> =>
  Promise.all(Object.entries(files).map(([path, body]) => testBuildFile(path, body)));

/** A new site, and what its people see and do. */
export async function openSite(label: string) {
  const org = await setupOrg(label);
  const { databaseId, dbStub } = await org.createDatabase(label);
  const address = { origin: ORIGIN, orgId: org.orgId, databaseId, headers: { Authorization: `Bearer ${org.accessToken}` } };
  const buildsUrl = `${ORIGIN}/v1/orgs/${org.orgId}/sites/${databaseId}/builds`;
  const post = async <T = Record<string, unknown>>(path: string, body?: BodyInit, headers: HeadersInit = address.headers) => {
    const res = await SELF.fetch(`${buildsUrl}${path}`, { method: "POST", headers, body });
    const json = (await res.json()) as T & { error: { code: string; message: string; details?: Record<string, unknown> } };
    return { status: res.status, body: json };
  };

  return {
    org,
    databaseId,
    dbStub,
    buildsUrl,
    post,
    create: (files: readonly BuildFile[], options: Partial<SiteBuildCreate> = {}) =>
      post<SiteBuildCreated>(
        "",
        JSON.stringify({
          sourceCommit: "1".repeat(40),
          ...options,
          files: files.map(({ path, hash, size }) => ({ path, hash, size })),
        }),
      ),
    upload: (buildId: string, files: readonly BuildFile[]) =>
      post<{ stored: number }>(`/${buildId}/files`, encodeSiteBuildFiles(files)),
    publish: (buildId: string) => post<SiteBuildInfo>(`/${buildId}/publish`),
    /** All the steps of a deploy. */
    deploy: (files: TestSiteFiles, options?: DeployTestSiteOptions) => deployTestSiteDo(dbStub, org.owner, files, options),
    push: async (files: TestSiteFiles, ref?: string) =>
      (await pushTestFilesHttp(SELF.fetch.bind(SELF), { ...address, files, ref })).commitOid,
    /** The push of a commit whose build was uploaded before it. */
    pushBuilt: async (files: TestSiteFiles, build: TestBuild, ref?: string) =>
      (await pushTestFilesHttp(SELF.fetch.bind(SELF), { ...address, files, build, ref })).commitOid,
    /** The push of a deploy that goes on to upload a build. */
    pushBeforeBuild: async (files: TestSiteFiles, options: { ref?: string; force?: boolean } = {}) => {
      const headers = { ...address.headers, [BUILD_FOLLOWS_HEADER]: "1" };
      return (await pushTestFilesHttp(SELF.fetch.bind(SELF), { ...address, headers, files, ...options })).commitOid;
    },
    /** A push that may be refused, and what `git push` would show of it. */
    tryPush: (files: TestSiteFiles) => tryPushTestFilesHttp(SELF.fetch.bind(SELF), { ...address, files }),
    /** Push a commit the site has on another branch to `main`. */
    tryPushCommit: (commitOid: string) => moveBranchHttp(SELF.fetch.bind(SELF), { ...address, commitOid }),
    /** Move, or with `null` delete, several branches in one push. */
    tryPushBranches: (branches: Record<string, string | null>) => moveBranchesHttp(SELF.fetch.bind(SELF), { ...address, branches }),
    /** The first push of a repository with several branches. */
    tryPushNewBranches: (branches: Record<string, TestSiteFiles>) => pushNewBranchesHttp(SELF.fetch.bind(SELF), { ...address, branches }),
    builds: async () => (await org.mcp<SiteBuildList>("site_inspect", { siteId: databaseId, section: "builds" })).body,
    goBackTo: (buildId: string) =>
      org.mcp<SiteBuildInfo & { error?: { code: string } }>("site_manage", { action: "publish_build", siteId: databaseId, buildId }),
    gitStatus: async () => await dbStub.getGitStatus(org.owner),
    /** What a visitor's browser gets for a route. */
    open: async (route: string, headers?: HeadersInit): Promise<Response> =>
      SELF.fetch(`${ORIGIN}/sandbox/${await mintSandboxToken(env, org.owner, databaseId)}/${route}`, { headers }),
    /** The status and text visitors get for a route. */
    page: async (route: string): Promise<[number, string]> => {
      const token = await mintSandboxToken(env, org.owner, databaseId);
      const res = await SELF.fetch(`${ORIGIN}/sandbox/${token}/${route}`);
      const text = await res.text();
      return [res.status, res.ok ? text : ""];
    },
    usedBytes: async () => {
      await dbStub.flushUsageOutbox();
      return (await org.orgStub.getUsageReport()).quota.storageBytesUsed;
    },
    /** What the organization has handed out to its sites, less what those have left to use. */
    leasedBytesInUse: async () => {
      await dbStub.flushUsageOutbox();
      const [remaining] = await runInDurableObject(dbStub, (_instance, state) =>
        state.storage.sql.exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'quota_storage_remaining'").toArray(),
      );
      const [leased] = await runInDurableObject(org.orgStub, (_instance, state) =>
        state.storage.sql.exec<{ bytes: number }>("SELECT storage_leased_bytes AS bytes FROM _org_meta").toArray(),
      );
      return leased!.bytes - Number(remaining?.v ?? 0);
    },
    sql: <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) =>
      runInDurableObject(dbStub, (_instance, state) => state.storage.sql.exec<T>(query, ...bindings).toArray()),
  };
}

export type TestSite = Awaited<ReturnType<typeof openSite>>;

/** Use up the organization's storage: nothing more may be stored. */
export async function exhaustStorage({ org, dbStub }: TestSite): Promise<void> {
  await dbStub.flushUsageOutbox();
  await runInDurableObject(dbStub, (_instance, state) => {
    state.storage.sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES ('quota_storage_remaining', '0')");
  });
  await runInDurableObject(org.orgStub, (_instance, state) => {
    state.storage.sql.exec("UPDATE _org_meta SET hard_limit = 1, storage_limit_bytes = storage_used_bytes, storage_leased_bytes = storage_used_bytes");
  });
}
