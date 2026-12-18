import { randomUUID } from "node:crypto";
import { mkdir, readdir, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { auth, extractWWWAuthenticateParams, type AuthOptions, type AuthProvider } from "@modelcontextprotocol/client";
import { FlamingoError } from "@flamingo/protocol";
import { resolveBearerToken as readBearer } from "./auth/credentials.ts";
import { CliOAuthProvider } from "./auth/oauth-provider.ts";
import type { CredentialStore } from "./auth/credential-store.ts";

interface Target {
  store: CredentialStore;
  mcpUrl: string;
  token: string | undefined;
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

/** Serialize the whole file's read/rotate/rename, including refreshes for different servers. */
async function acquireLock(store: CredentialStore) {
  const dir = store.path + ".lock";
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
        throw new FlamingoError("UPSTREAM_UNAVAILABLE", "Timed out waiting for another CLI sign-in refresh.", {
          hint: "Retry when the other command finishes.",
        });
      }
      await reapAbandonedLock(dir);
      await delay(40);
    }
  }
}

async function refresh(target: Target, rejected: string, options: Partial<AuthOptions> = {}): Promise<string> {
  const release = await acquireLock(target.store);
  try {
    const provider = await CliOAuthProvider.load(target.store, target.mcpUrl);
    const current = provider.tokens()?.access_token;
    if (!current) return await readBearer(target);
    if (current !== rejected) return current;
    // The SDK saves the rotated pair through CredentialStore's atomic rename before returning.
    await auth(provider, { ...options, serverUrl: target.mcpUrl });
    return await readBearer(target);
  } finally {
    await release();
  }
}

/** Remember the token actually rejected, even if a peer refreshes before the 401 arrives. */
export async function resolveCredential(target: Target): Promise<AuthProvider> {
  if (target.token) return { token: async () => target.token };
  let access = await readBearer(target);
  return {
    token: async () => access,
    async onUnauthorized({ response, fetchFn }) {
      const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
      access = await refresh(target, access, { resourceMetadataUrl, scope, fetchFn });
    },
  };
}

/** Native endpoints retry their own requests after a rejected handshake or upload. */
export function nativeTokenResolver(target: Target) {
  let last: string | undefined;
  return async (options?: { refresh?: boolean }) => {
    if (options?.refresh && !target.token) {
      last = await refresh(target, last ?? await readBearer(target));
    } else {
      last = await readBearer(target);
    }
    return last;
  };
}
