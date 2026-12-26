import { mkdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveDefaultDataDir, startEmulator, type EmulatorHandle, type StartEmulatorOptions } from "@flamingo/emulator";
import {
  FlamingoError,
  MAX_BATCH_OPS,
  type BatchOperation,
  type ProjectSeedDocument,
  type SiteProjectManifest,
} from "@flamingo/protocol";
import { listSiteErrors, siteDirOf } from "@flamingo/site-build";
import type { CliIo } from "../cli-command.ts";
import { readProjectManifestOnly, runProjectSiteBuild } from "./build.ts";
import { startDevServer } from "./dev-server.ts";
import { findSeedFile, loadSeedDocuments } from "./load.ts";
import { deriveProjectSiteName } from "./site-name.ts";

/** A project served by the local emulator, for `flamingo dev` and `flamingo dev preview`. */

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** The project a command was given the directory of, which is the current one unless it says otherwise. */
export async function existingProjectDir(cwd: string, dir: string | undefined): Promise<string> {
  const projectDir = resolve(cwd, dir ?? ".");
  if (await isDir(projectDir)) return projectDir;
  throw new FlamingoError("NOT_FOUND", `There is no directory '${projectDir}'.`, {
    hint: "Pass the project's directory, or run this in it. To name a page of the site for 'dev preview', use --route.",
  });
}

/** Where `flamingo dev` keeps the local data of the project in `projectDir`, unless told otherwise. */
export async function projectDataDir(projectDir: string, env: CliIo["env"]): Promise<string> {
  const manifest = (await readProjectManifestOnly(projectDir))?.manifest;
  return resolveDefaultDataDir({ projectDir, name: emulatedSiteName(projectDir, manifest), env });
}

function emulatedSiteName(projectDir: string, manifest: SiteProjectManifest | undefined): string {
  return manifest?.name || deriveProjectSiteName(projectDir);
}

/** Compile the site with `site.build`, if it has one. */
export async function buildProjectSite(
  io: CliIo,
  projectDir: string,
  manifest: SiteProjectManifest | undefined,
): Promise<void> {
  const command = manifest?.site?.build;
  if (!command) return;
  io.stderr(`Running site.build: ${command}`);
  await runProjectSiteBuild(projectDir, command, { env: io.env, onOutput: (line) => io.stderr(line) });
}

export interface ProjectEmulatorOptions
  extends Pick<StartEmulatorOptions, "host" | "port" | "dataDir" | "reset" | "upstream" | "userBar"> {
  io: CliIo;
  projectDir: string;
  /** Static files to serve instead of the manifest's `site.dir`. */
  siteDir?: string;
  /** Run `site.build` first. */
  build: boolean;
  /** Whenever files change, reload rules and APIs from them, and the pages that are open. */
  watch: boolean;
}

export interface ProjectEmulator {
  emulator: EmulatorHandle;
  /** Rejects when the server that `dev.command` started ends by itself. */
  failed: Promise<never>;
  /** Stop it, and the server that `dev.command` started. */
  close(): Promise<void>;
  /** The directory whose files are the site, unless a frontend dev server serves it. */
  siteDir?: string;
}

/** Serve the project, from the server that `dev.command` starts if it has one and `upstream` names no other. */
export async function startProjectEmulator(options: ProjectEmulatorOptions): Promise<ProjectEmulator> {
  const { io, projectDir } = options;
  const dev = (await readProjectManifestOnly(projectDir))?.manifest.dev;
  const server =
    dev?.command && dev.upstream && !options.upstream
      ? await startDevServer({ io, projectDir, command: dev.command, upstream: dev.upstream })
      : null;
  try {
    const { emulator, siteDir } = await startEmulatorOf(options);
    return {
      emulator,
      ...(siteDir ? { siteDir } : {}),
      failed: server?.ended ?? new Promise<never>(() => {}),
      async close() {
        await Promise.all([emulator.close(), server?.stop()]);
      },
    };
  } catch (err) {
    await server?.stop();
    throw err;
  }
}

async function startEmulatorOf(options: ProjectEmulatorOptions): Promise<Pick<ProjectEmulator, "emulator" | "siteDir">> {
  const { io, projectDir } = options;
  const project = await readProjectManifestOnly(projectDir);
  const manifest = project?.manifest;
  const upstream = options.upstream ?? manifest?.dev?.upstream;
  if (options.build && !upstream) await buildProjectSite(io, projectDir, manifest);

  const candidate = options.siteDir ?? resolve(projectDir, await siteDirOf(projectDir, manifest?.site));
  const siteDir = !upstream && (await isDir(candidate)) ? candidate : undefined;

  const emulator: EmulatorHandle = await startEmulator({
    projectDir,
    siteDir,
    loadProjectConfig: project !== null,
    watchConfig: project !== null && options.watch,
    watchSite: options.watch,
    onSiteCompile: (event) => {
      if (event.ok) {
        io.stderr("The site's app builds again.");
      } else {
        io.stderr(`The site's app cannot be built:\n${listSiteErrors(event.errors)}`);
      }
    },
    onConfigReload: (event) => {
      if (event.ok) {
        io.stderr(`Reloaded local config (${event.files.join(", ")}) into ${emulator.siteId}.`);
      } else {
        io.stderr(`Local config reload error: ${event.error.message}`);
      }
    },
    siteName: emulatedSiteName(projectDir, manifest),
    host: options.host,
    port: options.port,
    dataDir: options.dataDir,
    reset: options.reset,
    upstream,
    userBar: options.userBar,
    users: manifest?.dev?.users,
    env: io.env,
  });
  // Even when the data is kept elsewhere: `deploy --create` takes the directory as the sign that the
  // project has been served here.
  await mkdir(await projectDataDir(projectDir, io.env), { recursive: true });
  return { emulator, siteDir };
}

/** Create the records of the project's seed file that are not there yet. */
export async function seedEmulatorProject(
  emulator: EmulatorHandle,
  projectDir: string,
): Promise<{ created: number; skipped: number; total: number }> {
  const seedPath = await findSeedFile(projectDir);
  if (!seedPath) {
    throw new FlamingoError(
      "NOT_FOUND",
      `--seed was passed but no seed file (seed.jsonc / seed.json) was found in '${projectDir}'.`,
    );
  }
  const docs = await loadSeedDocuments(seedPath);
  const owner = emulator.asUser("owner");
  const existingByPath = new Set<string>();
  const collectionsWithIds = [...new Set(docs.filter((d) => d.id).map((d) => d.collection))];
  for (const col of collectionsWithIds) {
    let cursor: string | null = null;
    do {
      const res: { records: Array<{ path: string }>; nextCursor: string | null } =
        await owner.mcpCall("records_query", {
          siteId: emulator.siteId,
          collection: col,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
      for (const r of res.records) existingByPath.add(r.path);
      cursor = res.nextCursor;
    } while (cursor);
  }
  const docsToCreate: ProjectSeedDocument[] = [];
  let skipped = 0;
  for (const doc of docs) {
    if (doc.id && existingByPath.has(`${doc.collection}/${doc.id}`)) {
      skipped += 1;
    } else {
      docsToCreate.push(doc);
    }
  }
  if (docsToCreate.length > 0) {
    const ops: BatchOperation[] = docsToCreate.map((doc) => ({
      op: "create",
      collection: doc.collection,
      ...(doc.id ? { id: doc.id } : {}),
      data: doc.data,
    }));
    for (let i = 0; i < ops.length; i += MAX_BATCH_OPS) {
      await owner.mcpCall("records_mutate", {
        siteId: emulator.siteId,
        operations: ops.slice(i, i + MAX_BATCH_OPS),
      });
    }
  }
  return { created: docsToCreate.length, skipped, total: docs.length };
}
