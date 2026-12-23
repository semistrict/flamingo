import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

/**
 * Persistent local emulator state stored under the user's home directory
 * (default: `~/.flamingo/emulator/<project-slug>-<hash>/`).
 */

export interface PersistedOrgRecord {
  orgKey: string;
  orgId: string;
  name: string;
  slug: string;
}

export interface PersistedEmulatedUser {
  handle: string;
  userId: string;
  orgKey: string;
  orgId: string;
  name: string;
  email: string;
  orgRoles: string[];
  dbRoles: string[];
  apiKey: string;
  oauthToken: string;
  /** True for the built-in primary owner user (cannot be deleted). */
  builtin?: boolean;
}

export interface EmulatorPersistedState {
  version: 1;
  secrets: {
    sessionSecret: string;
    secretsKey: string;
    platformAdminSecret: string;
  };
  defaultOrgKey: string;
  orgs: Record<string, PersistedOrgRecord>;
  defaultDatabaseId: string | null;
  defaultDatabaseName: string;
  users: Record<string, PersistedEmulatedUser>;
}

const STATE_FILENAME = "emulator-state.json";

function slugifySegment(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "project";
}

/**
 * Resolve the default local data directory under the user's home directory:
 * - For a project directory: `~/.flamingo/emulator/<dir-name>-<hash8>/`
 * - Without a project directory: `~/.flamingo/emulator/<name || "default">/`
 *
 * Override root via `FLAMINGO_EMULATOR_HOME` if desired.
 */
export function resolveDefaultDataDir(options?: {
  projectDir?: string;
  name?: string;
  env?: Record<string, string | undefined>;
}): string {
  const env = options?.env ?? process.env;
  const root =
    env.FLAMINGO_EMULATOR_HOME?.trim() ||
    join(env.HOME?.trim() || homedir(), ".flamingo", "emulator");

  if (options?.projectDir) {
    const abs = resolve(options.projectDir);
    const hash = createHash("sha256").update(abs).digest("hex").slice(0, 8);
    const label = slugifySegment(options.name ?? basename(abs));
    return join(root, `${label}-${hash}`);
  }

  return join(root, slugifySegment(options?.name ?? "default"));
}

export function resetDataDir(dataDir: string): void {
  if (existsSync(dataDir)) {
    rmSync(dataDir, { recursive: true, force: true });
  }
  mkdirSync(dataDir, { recursive: true });
}

export function loadPersistedState(dataDir: string): EmulatorPersistedState | null {
  const path = join(dataDir, STATE_FILENAME);
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as EmulatorPersistedState;
  if (parsed?.version !== 1 || !parsed.secrets?.sessionSecret || !parsed.secrets?.secretsKey) {
    return null;
  }
  return parsed;
}

export function createInitialPersistedState(defaultDatabaseName: string): EmulatorPersistedState {
  return {
    version: 1,
    secrets: {
      sessionSecret: randomBytes(32).toString("hex"),
      secretsKey: randomBytes(32).toString("hex"),
      platformAdminSecret: randomBytes(32).toString("hex"),
    },
    defaultOrgKey: "main",
    orgs: {},
    defaultDatabaseId: null,
    defaultDatabaseName,
    users: {},
  };
}

export function savePersistedState(dataDir: string, state: EmulatorPersistedState): void {
  mkdirSync(dataDir, { recursive: true });
  const target = join(dataDir, STATE_FILENAME);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(tmp, target);
}
