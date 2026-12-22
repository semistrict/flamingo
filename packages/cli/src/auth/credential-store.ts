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

/** A `flamingo login --device` that waits for the user's approval. */
export interface PendingDeviceLogin {
  deviceCode: string;
  userCode: string;
  /** The page to enter the user code on. */
  verificationUrl: string;
  /** The same page with the user code already entered. */
  verificationUrlComplete: string;
  expiresAt: string;
  intervalSeconds: number;
}

/** What `flamingo login` keeps for one server. */
export interface ServerCredentials {
  /** The CLI's OAuth client registration with the server's authorization server. */
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  /** Present when credentials were created via `flamingo login --temporary` and not yet seen as claimed. */
  temporary?: TemporaryAccountMetadata;
  /** The tokens came from `flamingo login --device`: the Flamingo server itself refreshes and revokes them. */
  deviceLogin?: true;
  pendingDeviceLogin?: PendingDeviceLogin;
}

function isEmpty(credentials: ServerCredentials): boolean {
  return !credentials.client && !credentials.tokens && !credentials.pendingDeviceLogin;
}

export const DEFAULT_PROFILE = "default";
const PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function validateProfileName(raw: string): string {
  const name = raw.trim();
  if (!PROFILE_NAME_RE.test(name)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid profile name '${raw}'. Profile names must start with a letter or digit and use only letters, digits, '.', '_' or '-'.`,
      { hint: "Example: --profile staging or --profile default" },
    );
  }
  return name;
}

interface CredentialsFile {
  version: 1;
  /** Keyed by MCP endpoint URL (used for the `"default"` profile; backwards-compatible). */
  servers: Record<string, ServerCredentials>;
  /** Named profiles other than `"default"`: profileName -> mcpUrl -> ServerCredentials. */
  profiles?: Record<string, Record<string, ServerCredentials>>;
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
      if (Number.isSafeInteger(pid) && pid > 0 && !ownerExited(pid)) return;
      // Remove only the observed owner's marker. A competing waiter may have won already.
      await unlink(join(dir, owner));
    }
    await rmdir(dir);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

function jitteredDelayMs(): number {
  return 25 + Math.floor(Math.random() * 35);
}

async function acquireLock(path: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const dir = path + ".lock";
  const marker = join(dir, process.pid + "." + randomUUID());
  const deadline = Date.now() + STALE_MS + 5_000;
  for (;;) {
    try {
      await mkdir(dir, { mode: 0o700 });
      try {
        await writeFile(marker, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), {
          flag: "wx",
          mode: 0o600,
        });
      } catch (err) {
        await rmdir(dir).catch(() => {});
        throw err;
      }
      return async () => {
        await unlink(marker).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") throw err;
        });
        await rmdir(dir).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT" && err.code !== "ENOTEMPTY") throw err;
        });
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
      await delay(jitteredDelayMs());
    }
  }
}

/** OAuth credentials per server (and optional named profile) in `credentials.json` (owner read/write only). */
export class CredentialStore {
  readonly path: string;
  readonly profile: string;
  #locked = false;

  constructor(dir: string, profile = DEFAULT_PROFILE) {
    this.path = join(dir, "credentials.json");
    this.profile = validateProfileName(profile);
  }

  /** Serialize the whole file, including SDK callbacks that write during login or rotation. */
  async withLock<T>(run: (store: CredentialStore) => Promise<T>): Promise<T> {
    if (this.#locked) return run(this);
    const release = await acquireLock(this.path);
    // Only this callback's store can reuse the lock. Concurrent users of the original still wait.
    const scoped = new CredentialStore(dirname(this.path), this.profile);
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
    const profiles =
      file.profiles && typeof file.profiles === "object" && !Array.isArray(file.profiles)
        ? file.profiles
        : undefined;
    return { version: 1, servers: file.servers ?? {}, ...(profiles ? { profiles } : {}) };
  }

  private bucketFor(file: CredentialsFile): Record<string, ServerCredentials> {
    if (this.profile === DEFAULT_PROFILE) return file.servers;
    return file.profiles?.[this.profile] ?? {};
  }

  async get(server: string): Promise<ServerCredentials> {
    return this.bucketFor(await this.load())[server] ?? {};
  }

  /** List all profile names currently stored in `credentials.json`. */
  async listProfiles(): Promise<string[]> {
    const file = await this.load();
    const names: string[] = [];
    if (Object.keys(file.servers).length > 0) names.push(DEFAULT_PROFILE);
    if (file.profiles) {
      for (const [name, servers] of Object.entries(file.profiles)) {
        if (name !== DEFAULT_PROFILE && servers && Object.keys(servers).length > 0) names.push(name);
      }
    }
    return names.sort();
  }

  /** Apply `change` to one server's credentials (for this profile) and write the file atomically. */
  async update(server: string, change: (current: ServerCredentials) => ServerCredentials): Promise<void> {
    if (!this.#locked) return this.withLock((store) => store.update(server, change));
    const file = await this.load();
    const current = this.bucketFor(file)[server] ?? {};
    const next = change(current);
    if (this.profile === DEFAULT_PROFILE) {
      if (isEmpty(next)) delete file.servers[server];
      else file.servers[server] = next;
    } else {
      const profiles = file.profiles ?? {};
      const bucket = { ...(profiles[this.profile] ?? {}) };
      if (isEmpty(next)) delete bucket[server];
      else bucket[server] = next;
      if (Object.keys(bucket).length > 0) {
        profiles[this.profile] = bucket;
      } else {
        delete profiles[this.profile];
      }
      if (Object.keys(profiles).length > 0) file.profiles = profiles;
      else delete file.profiles;
    }
    const tmp = `${this.path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
      await rename(tmp, this.path);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  async remove(server: string): Promise<void> {
    await this.update(server, () => ({}));
  }
}
