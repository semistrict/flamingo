import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { AuthContext } from "@flamingo/protocol";
import type { DatabaseDO } from "../../dos/database-do.ts";
import type { GitLogPage, GitTreeListing } from "../../dos/git-browse.ts";
import {
  readInspectorGitCommit,
  readInspectorGitLog,
  readInspectorGitPath,
  readInspectorGitRepo,
  readInspectorGitTree,
  type InspectorGitCommit,
  type InspectorGitPath,
  type InspectorGitRepo,
} from "../inspector-git.ts";
import { formatErr, requireInspectorContext } from "./context.ts";

/** Reading a site's Git repository for the Inspector: whoever may clone it may browse it. */

export type GitReadResult<T> = { ok: true; value: T } | { ok: false; error: string };

const databaseId = z.string().min(1);
/** A full ref name (`refs/heads/main`) or a commit id. */
const revision = z.string().min(1).max(256);
const repoInput = z.object({ databaseId });
const pathInput = z.object({ databaseId, revision: revision.optional(), path: z.string().max(4096) });
const treeInput = z.object({ databaseId, revision: revision.optional() });
const logInput = z.object({ databaseId, revision: revision.optional(), cursor: z.string().max(128).optional() });
const commitInput = z.object({ databaseId, revision });

async function readGit<T>(
  siteId: string,
  read: (auth: AuthContext, db: DurableObjectStub<DatabaseDO>) => Promise<T>,
): Promise<GitReadResult<T>> {
  try {
    const { auth, dbStub } = await requireInspectorContext(siteId);
    if (!auth || !dbStub) return { ok: false, error: "Sign in to browse this site's Git repository." };
    return { ok: true, value: await read(auth, dbStub) };
  } catch (err) {
    return { ok: false, error: formatErr(err) };
  }
}

export const getInspectorGitRepo = createServerFn({ method: "GET" })
  .validator((input: z.input<typeof repoInput>) => repoInput.parse(input))
  .handler(({ data }): Promise<GitReadResult<InspectorGitRepo>> => readGit(data.databaseId, readInspectorGitRepo));

export const getInspectorGitPath = createServerFn({ method: "GET" })
  .validator((input: z.input<typeof pathInput>) => pathInput.parse(input))
  .handler(({ data: { databaseId: siteId, ...input } }): Promise<GitReadResult<InspectorGitPath>> =>
    readGit(siteId, (auth, db) => readInspectorGitPath(auth, db, input)),
  );

export const getInspectorGitTree = createServerFn({ method: "GET" })
  .validator((input: z.input<typeof treeInput>) => treeInput.parse(input))
  .handler(({ data: { databaseId: siteId, ...input } }): Promise<GitReadResult<GitTreeListing>> =>
    readGit(siteId, (auth, db) => readInspectorGitTree(auth, db, input)),
  );

export const getInspectorGitLog = createServerFn({ method: "GET" })
  .validator((input: z.input<typeof logInput>) => logInput.parse(input))
  .handler(({ data: { databaseId: siteId, ...input } }): Promise<GitReadResult<GitLogPage>> =>
    readGit(siteId, (auth, db) => readInspectorGitLog(auth, db, input)),
  );

export const getInspectorGitCommit = createServerFn({ method: "GET" })
  .validator((input: z.input<typeof commitInput>) => commitInput.parse(input))
  .handler(({ data }): Promise<GitReadResult<InspectorGitCommit>> =>
    readGit(data.databaseId, (auth, db) => readInspectorGitCommit(auth, db, data.revision)),
  );
