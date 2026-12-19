import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { FlamingoError, parseJsonc } from "@flamingo/protocol";
import { DEFAULT_PROFILE, validateProfileName } from "./auth/credential-store.ts";

export const PROJECT_CONFIG_FILENAME = ".flamingo.json";
export const PROJECT_CONFIG_FILENAMES = [".flamingo.jsonc", ".flamingo.json"] as const;

export interface CliConfigValues {
  server?: string;
  db?: string;
  org?: string;
  profile?: string;
}

export type ConfigSource = "flag" | "env" | "project" | "user" | "default";

export interface ResolvedCliConfig {
  server: { value: string | undefined; source: ConfigSource | undefined };
  db: { value: string | undefined; source: ConfigSource | undefined };
  org: { value: string | undefined; source: ConfigSource | undefined };
  profile: { value: string; source: ConfigSource };
  projectConfigPath: string | undefined;
  userConfigPath: string;
}

/** Validate and normalize a Flamingo server base URL (must be http:// or https://). */
export function parseServerUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new FlamingoError("INVALID_QUERY", `Invalid server URL '${trimmed}'. Expected an http:// or https:// URL.`, {
      details: { server: trimmed },
      hint: "Pass a valid base URL, for example: --server https://flamingo.semistrict.com",
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new FlamingoError("INVALID_QUERY", `Invalid server URL '${trimmed}'. Expected an http:// or https:// URL.`, {
      details: { server: trimmed },
      hint: "Pass a valid base URL, for example: --server https://flamingo.semistrict.com",
    });
  }
  return trimmed.replace(/\/+$/, "");
}

export function missingServerUrlError(): FlamingoError {
  return new FlamingoError("INVALID_QUERY", "Missing server URL: no Flamingo server is configured.", {
    details: { flag: "server" },
    hint: "Run 'npx @semistrict/flamingo login --server https://flamingo.semistrict.com' to sign in and save your server, or pass --server <url> / set FLAMINGO_URL.",
  });
}

function normalizeConfig(raw: unknown): CliConfigValues {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: CliConfigValues = {};
  if (typeof obj.server === "string" && obj.server.trim()) out.server = obj.server.trim();
  if (typeof obj.db === "string" && obj.db.trim()) out.db = obj.db.trim();
  else if (typeof obj.databaseId === "string" && obj.databaseId.trim()) out.db = obj.databaseId.trim();
  if (typeof obj.org === "string" && obj.org.trim()) out.org = obj.org.trim();
  else if (typeof obj.orgId === "string" && obj.orgId.trim()) out.org = obj.orgId.trim();
  if (typeof obj.profile === "string" && obj.profile.trim()) out.profile = obj.profile.trim();
  return out;
}

async function readConfigFile(filePath: string): Promise<CliConfigValues | undefined> {
  try {
    const text = await readFile(filePath, "utf8");
    return normalizeConfig(parseJsonc(text, filePath));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Invalid config file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Walk upward from `cwd` looking for `.flamingo.jsonc` or `.flamingo.json`. */
export async function findProjectConfig(cwd: string): Promise<{ path: string; values: CliConfigValues } | undefined> {
  let dir = resolve(cwd);
  while (true) {
    for (const filename of PROJECT_CONFIG_FILENAMES) {
      const candidate = join(dir, filename);
      const values = await readConfigFile(candidate);
      if (values !== undefined) return { path: candidate, values };
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export async function readUserConfig(userConfigDir: string): Promise<CliConfigValues> {
  return (await readConfigFile(join(userConfigDir, "config.json"))) ?? {};
}

export async function writeConfigFile(filePath: string, values: CliConfigValues): Promise<void> {
  const clean: CliConfigValues = {};
  if (values.server) clean.server = values.server;
  if (values.db) clean.db = values.db;
  if (values.org) clean.org = values.org;
  if (values.profile) clean.profile = validateProfileName(values.profile);
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(clean, null, 2)}\n`, "utf8");
  await rename(tmp, filePath);
}

export async function updateConfigFile(
  filePath: string,
  patch: Partial<Record<keyof CliConfigValues, string | null>>,
): Promise<CliConfigValues> {
  const current = (await readConfigFile(filePath)) ?? {};
  const next: CliConfigValues = { ...current };
  for (const key of ["server", "db", "org", "profile"] as const) {
    const value = patch[key];
    if (value === null) delete next[key];
    else if (typeof value === "string") next[key] = key === "profile" ? validateProfileName(value) : value;
  }
  await writeConfigFile(filePath, next);
  return next;
}

export async function resolveCliConfig(options: {
  flags: CliConfigValues;
  env: Record<string, string | undefined>;
  cwd: string;
  /** Optional target directory (e.g. `sync examples/foo`) checked for `.flamingo.json` before `cwd`. */
  projectDir?: string;
  userConfigDir: string;
}): Promise<ResolvedCliConfig> {
  const userConfigPath = join(options.userConfigDir, "config.json");
  const findProject = async () => {
    if (options.projectDir && resolve(options.projectDir) !== resolve(options.cwd)) {
      const fromTarget = await findProjectConfig(options.projectDir);
      if (fromTarget) return fromTarget;
    }
    return findProjectConfig(options.cwd);
  };
  const [project, user] = await Promise.all([
    findProject(),
    readUserConfig(options.userConfigDir),
  ]);

  const pick = (
    flagVal: string | undefined,
    envVal: string | undefined,
    projVal: string | undefined,
    userVal: string | undefined,
  ): { value: string | undefined; source: ConfigSource | undefined } => {
    if (flagVal) return { value: flagVal, source: "flag" };
    if (envVal) return { value: envVal, source: "env" };
    if (projVal) return { value: projVal, source: "project" };
    if (userVal) return { value: userVal, source: "user" };
    return { value: undefined, source: undefined };
  };

  const serverPicked = pick(
    options.flags.server?.trim() || undefined,
    options.env.FLAMINGO_URL?.trim() || undefined,
    project?.values.server,
    user.server,
  );
  const dbPicked = pick(options.flags.db, options.env.FLAMINGO_DATABASE_ID, project?.values.db, user.db);
  const orgPicked = pick(
    options.flags.org,
    options.env.FLAMINGO_ORG_ID,
    project?.values.org,
    user.org,
  );
  const profilePicked = pick(
    options.flags.profile?.trim() || undefined,
    options.env.FLAMINGO_PROFILE?.trim() || undefined,
    project?.values.profile,
    user.profile,
  );
  const profileValue = profilePicked.value ? validateProfileName(profilePicked.value) : DEFAULT_PROFILE;

  return {
    server: serverPicked,
    db: dbPicked,
    org: orgPicked,
    profile: profilePicked.value
      ? { value: profileValue, source: profilePicked.source! }
      : { value: DEFAULT_PROFILE, source: "default" },
    projectConfigPath: project?.path,
    userConfigPath,
  };
}
