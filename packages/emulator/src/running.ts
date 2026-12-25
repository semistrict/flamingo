import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadPersistedState } from "./state.ts";

/** Lets another process on this machine find the emulator running on a data directory. */

const RUNNING_FILENAME = "running.json";
const ANSWER_DEADLINE_MS = 2_000;

export interface RunningEmulator {
  url: string;
  siteId: string;
  /** The frontend dev server it proxies, if any. */
  upstream: string | null;
  /** The built-in owner's OAuth token, for `/mcp`. */
  ownerToken: string;
}

/** Note down where the emulator on `dataDir` listens. Returns what removes the note again. */
export function announceRunning(dataDir: string, url: string): () => void {
  const path = join(dataDir, RUNNING_FILENAME);
  const note = JSON.stringify({ url, pid: process.pid });
  writeFileSync(path, note, "utf8");
  return () => {
    try {
      // Not another emulator's, started on the same directory since.
      if (readFileSync(path, "utf8") === note) rmSync(path);
    } catch {
      // Already gone.
    }
  };
}

/** The emulator running on `dataDir`, or `null`. A note left by one that crashed counts for nothing. */
export async function findRunningEmulator(dataDir: string): Promise<RunningEmulator | null> {
  try {
    const { url } = JSON.parse(readFileSync(join(dataDir, RUNNING_FILENAME), "utf8")) as { url: string };
    const response = await fetch(new URL("/_emulator/status", url), {
      signal: AbortSignal.timeout(ANSWER_DEADLINE_MS),
    });
    if (!response.ok) return null;
    const status = (await response.json()) as { dataDir: string; siteId: string; upstream: string | null };
    const ownerToken = loadPersistedState(dataDir)?.users.owner?.oauthToken;
    if (resolve(status.dataDir) !== resolve(dataDir) || !ownerToken) return null;
    return { url, siteId: status.siteId, upstream: status.upstream, ownerToken };
  } catch {
    return null;
  }
}
