import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { installPushHook } from "@flamingo/cli/push-hook";
import { createClient, type FlamingoClient } from "@flamingo/client";
import { startEmulator, type EmulatorHandle } from "@flamingo/emulator";
import { openSite, type OpenSite, type Screen } from "./browser.ts";
import { packagesImportedBy } from "./site-imports.ts";
import type { EvalTask } from "./task.ts";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(import.meta.resolve("@flamingo/cli/bin"));
const BATCH = 100;

export interface SeedDocument {
  id: string;
  data: Record<string, unknown>;
}

/** Flamingo as one trial sees it: an emulator of its own, with the task's site and members. */
export class World {
  readonly emulator: EmulatorHandle;
  readonly #dataDir: string;
  readonly #openSites: OpenSite[] = [];

  private constructor(emulator: EmulatorHandle, dataDir: string) {
    this.emulator = emulator;
    this.#dataDir = dataDir;
  }

  /** A world with the task's site, members and starting data in it. */
  static async for(task: EvalTask): Promise<World> {
    const dataDir = await mkdtemp(join(tmpdir(), "flamingo-eval-data-"));
    const emulator = await startEmulator({ dataDir, port: 0, siteName: task.id, users: task.members ?? [] });
    const world = new World(emulator, dataDir);
    try {
      await task.setup?.(world);
    } catch (err) {
      await world.close();
      throw err;
    }
    return world;
  }

  /** The site's database, as the member with this handle (`owner` is whom the agent acts for). */
  as(handle: string): FlamingoClient {
    return this.emulator.asUser(handle).client();
  }

  /** The site's database, as a coding agent acting on behalf of the member with this handle. */
  asAgent(handle: string, agentName: string): FlamingoClient {
    const user = this.emulator.asUser(handle);
    return createClient({
      url: this.emulator.url,
      orgId: this.emulator.orgId,
      siteId: this.emulator.siteId,
      getToken: () => user.apiKey,
      agentName,
      cache: false,
    });
  }

  /** Register an autonomous runtime agent (no human controller) and return its SDK client. */
  async createRuntimeAgent(name: string): Promise<FlamingoClient> {
    const agent = await this.emulator.createAgent({ name, kind: "runtime", scopes: ["*"] });
    return agent.client();
  }

  /** Names of non-empty collections currently stored in the site's database. */
  async collections(): Promise<string[]> {
    const summary = await this.emulator
      .asUser("owner")
      .mcpCall<{ collections?: Array<{ name?: string; path?: string; count?: number; documentCount?: number }> }>(
        "site_inspect",
        {
          siteId: this.emulator.siteId,
          section: "summary",
        },
      );
    return (summary.collections ?? [])
      .filter((col) => (col.count ?? col.documentCount ?? 1) > 0)
      .map((col) => col.name ?? col.path ?? "unknown");
  }

  /** Create documents as the owner. */
  async seed(collection: string, documents: readonly SeedDocument[]): Promise<void> {
    const db = this.as("owner");
    const target = db.collection(collection);
    for (let i = 0; i < documents.length; i += BATCH) {
      await db.batch(documents.slice(i, i + BATCH).map(({ id, data }) => target.opCreate(data, { id })));
    }
  }

  /** Every document of a collection, by ID, as the owner reads them. */
  async readAll(collection: string): Promise<Map<string, Record<string, unknown>>> {
    const documents = new Map<string, Record<string, unknown>>();
    let cursor: string | null = null;
    do {
      const page: { records: Array<{ id: string; data: Record<string, unknown> }>; nextCursor: string | null } =
        await this.as("owner").collection(collection).query({ limit: BATCH, cursor });
      for (const record of page.records) documents.set(record.id, record.data);
      cursor = page.nextCursor;
    } while (cursor);
    return documents;
  }

  /** Commit `files` on top of the site's `main` and push, as the owner, with the CLI's hook that builds an app. */
  async deploy(message: string, files: Record<string, string>): Promise<void> {
    await this.#inClone(async (dir, git) => {
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(dir, path)), { recursive: true });
        await writeFile(join(dir, path), content);
      }
      await git("add", "-A");
      await git("commit", "-m", message);
      await installPushHook({ cwd: dir }, `"${process.execPath}" "${CLI}" git pre-push "$@"`);
      await git("push", "origin", "HEAD:refs/heads/main");
    });
  }

  /** The messages of the commits on the site's `main`, newest first. */
  async history(): Promise<string[]> {
    return this.#inClone(async (_dir, git) => (await git("log", "--format=%s", "HEAD")).split("\n"));
  }

  /** The paths of the files on the site's `main`. */
  async paths(): Promise<string[]> {
    return this.#inClone(async (_dir, git) => (await git("ls-files")).split("\n"));
  }

  /** The packages that the files on the site's `main` import, such as `flamingo/charts`. */
  async packages(): Promise<Set<string>> {
    return this.#inClone(async (dir, git) => {
      const paths = (await git("ls-files")).split("\n").filter((path) => /\.(?:html|mdx|[cm]?jsx?|tsx?)$/.test(path));
      return packagesImportedBy(await Promise.all(paths.map((path) => readFile(join(dir, path), "utf8"))));
    });
  }

  /** Open the site's home page in Chromium, signed in as this member. */
  async open(handle: string, screen?: Screen): Promise<OpenSite> {
    const site = await openSite(this.emulator, handle, screen);
    this.#openSites.push(site);
    return site;
  }

  async close(): Promise<void> {
    await Promise.all(this.#openSites.map((site) => site.close()));
    await this.emulator.close();
    await rm(this.#dataDir, { recursive: true, force: true });
  }

  async #inClone<T>(use: (dir: string, git: (...args: string[]) => Promise<string>) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "flamingo-eval-clone-"));
    const { gitUrl } = this.emulator;
    const auth = `http.extraHeader=Authorization: Bearer ${this.emulator.asUser("owner").oauthToken}`;
    const identity = ["-c", "user.name=Local Owner", "-c", "user.email=owner@local.flamingo"];
    const git = async (...args: string[]): Promise<string> => {
      const { stdout } = await execFileAsync("git", ["-c", auth, ...identity, ...args], {
        cwd: dir,
        // Nothing of the machine's own Git setup (hooks, signing) applies.
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", FLAMINGO_TOKEN: this.emulator.asUser("owner").oauthToken },
      });
      return stdout.trim();
    };
    try {
      await git("clone", "--quiet", gitUrl, ".");
      return await use(dir, git);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
