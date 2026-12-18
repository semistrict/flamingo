import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FlamingoError } from "@flamingo/protocol";
import type { StoredOAuthClientInformation, StoredOAuthTokens } from "@modelcontextprotocol/client";

/** Metadata stored locally for an unclaimed temporary ("burner") workspace created via `flamingo login --temporary`. */
export interface TemporaryAccountMetadata {
  claimUrl: string;
  expiresAt: string;
  bouncerOrgId?: string;
  issuer: string;
  clientId: string;
}

/** What `flamingo login` keeps for one server. */
export interface ServerCredentials {
  /** The CLI's OAuth client registration with the server's authorization server. */
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  /** Present when credentials were created via `flamingo login --temporary` and not yet seen as claimed. */
  temporary?: TemporaryAccountMetadata;
}

interface CredentialsFile {
  version: 1;
  /** Keyed by MCP endpoint URL. */
  servers: Record<string, ServerCredentials>;
}

/** Where the CLI keeps its files: `$FLAMINGO_CONFIG_DIR`, else `$XDG_CONFIG_HOME/flamingo`, else `~/.config/flamingo`. */
export function configDir(env: Record<string, string | undefined>): string {
  if (env.FLAMINGO_CONFIG_DIR) return env.FLAMINGO_CONFIG_DIR;
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "flamingo");
}

const STALE_MS = 30_000;

function ownerExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function reapAbandonedLock(dir: string) {
  try {
    const [owner] = await readdir(dir);
    const info = await stat(owner ? join(dir, owner) : dir);
    if (Date.now() - info.mtimeMs < STALE_MS) return;
    if (owner) {
      const pid = Number(owner.split(".")[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0 || !ownerExited(pid)) return;
      // Remove only the observed owner's marker. A competing waiter may have won already.
      await unlink(join(dir, owner));
    }
    await rmdir(dir);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

async function acquireLock(path: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const dir = path + ".lock";
  const marker = join(dir, process.pid + "." + randomUUID());
  const deadline = Date.now() + STALE_MS + 5_000;
  for (;;) {
    try {
      await mkdir(dir, { mode: 0o700 });
      await writeFile(marker, "", { flag: "wx", mode: 0o600 });
      return async () => {
        await unlink(marker);
        await rmdir(dir);
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      if (Date.now() >= deadline) {
        throw new FlamingoError("UPSTREAM_UNAVAILABLE", "Timed out waiting for another CLI command to finish updating credentials.", {
          hint: "Retry when the other command finishes.",
        });
      }
      await reapAbandonedLock(dir);
      await delay(40);
    }
  }
}

/** OAuth credentials per server in `credentials.json` (owner read/write only). */
export class CredentialStore {
  readonly path: string;
  #locked = false;

  constructor(dir: string) {
    this.path = join(dir, "credentials.json");
  }

  /** Serialize the whole file, including SDK callbacks that write during login or rotation. */
  async withLock<T>(run: (store: CredentialStore) => Promise<T>): Promise<T> {
    if (this.#locked) return run(this);
    const release = await acquireLock(this.path);
    // Only this callback's store can reuse the lock. Concurrent users of the original still wait.
    const scoped = new CredentialStore(dirname(this.path));
    scoped.#locked = true;
    try {
      return await run(scoped);
    } finally {
      scoped.#locked = false;
      await release();
    }
  }

  private async load(): Promise<CredentialsFile> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, servers: {} };
      throw err;
    }
    const file = JSON.parse(text) as Partial<CredentialsFile>;
    return { version: 1, servers: file.servers ?? {} };
  }

  async get(server: string): Promise<ServerCredentials> {
    return (await this.load()).servers[server] ?? {};
  }

  /** Apply `change` to one server's credentials and write the file atomically. */
  async update(server: string, change: (current: ServerCredentials) => ServerCredentials): Promise<void> {
    if (!this.#locked) return this.withLock((store) => store.update(server, change));
    const file = await this.load();
    const next = change(file.servers[server] ?? {});
    if (next.client || next.tokens) file.servers[server] = next;
    else delete file.servers[server];
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, this.path);
  }

  async remove(server: string): Promise<void> {
    await this.update(server, () => ({}));
  }
}
