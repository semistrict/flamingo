import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { FlamingoError, parseJsonc } from "@flamingo/protocol";
import { DEFAULT_PROFILE, validateProfileName } from "./auth/credential-store.ts";

export const PROJECT_CONFIG_FILENAME = ".flamingo.json";
export const PROJECT_CONFIG_FILENAMES = [".flamingo.jsonc", ".flamingo.json"] as const;

export interface CliConfigValues {
  server?: string;
  site?: string;
  org?: string;
  profile?: string;
}

export type ConfigSource = "flag" | "env" | "project" | "git" | "user" | "default";

export interface ResolvedCliConfig {
  server: { value: string | undefined; source: ConfigSource | undefined };
  site: { value: string | undefined; source: ConfigSource | undefined };
  org: { value: string | undefined; source: ConfigSource | undefined };
  profile: { value: string; source: ConfigSource };
  projectConfigPath: string | undefined;
  userConfigPath: string;
}

const FLAMINGO_GIT_REMOTE_PATH_RE =
  /^\/v1\/orgs\/([^/]+)\/sites\/(site_[A-Za-z0-9_-]{1,80})\/git(?:\.git)?\/?$/;

/** Parse a Flamingo site Git remote URL (`https://<host>/v1/orgs/<orgId>/sites/<siteId>/git[.git]`). */
export function parseFlamingoGitRemoteUrl(
  rawUrl: string,
): { server: string; org: string; site: string } | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const match = FLAMINGO_GIT_REMOTE_PATH_RE.exec(parsed.pathname);
  if (!match) return undefined;
  let org: string;
  try {
    org = decodeURIComponent(match[1]!);
  } catch {
    return undefined;
  }
  const site = match[2]!;
  return {
    server: `${parsed.protocol}//${parsed.host}`,
    org,
    site,
  };
}

/** Inspect `git remote get-url origin` in `dir` to auto-infer `{ server, org, site }`. */
export function inferConfigFromGitRemote(
  dir: string,
): Promise<{ server: string; org: string; site: string } | undefined> {
  return new Promise((resolvePromise) => {
    execFile(
      "git",
      ["remote", "get-url", "origin"],
      {
        cwd: dir,
        timeout: 1_500,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
      (err, stdout) => {
        if (err || !stdout) {
          resolvePromise(undefined);
          return;
        }
        resolvePromise(parseFlamingoGitRemoteUrl(stdout));
      },
    );
  });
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
  if (typeof obj.site === "string" && obj.site.trim()) out.site = obj.site.trim();
  if (typeof obj.org === "string" && obj.org.trim()) out.org = obj.org.trim();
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
  if (values.site) clean.site = values.site;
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
  for (const key of ["server", "site", "org", "profile"] as const) {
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
  /** Optional target directory (e.g. `deploy examples/foo`) checked for `.flamingo.json` before `cwd`. */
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

  const hasExplicitSite = Boolean(
    options.flags.site?.trim() ||
    options.env.FLAMINGO_SITE_ID?.trim() ||
    project?.values.site,
  );
  let gitInferred: { server: string; org: string; site: string } | undefined;
  if (!hasExplicitSite) {
    if (options.projectDir && resolve(options.projectDir) !== resolve(options.cwd)) {
      gitInferred = await inferConfigFromGitRemote(options.projectDir);
    }
    if (!gitInferred) {
      gitInferred = await inferConfigFromGitRemote(options.cwd);
    }
  }

  const pick = (
    flagVal: string | undefined,
    envVal: string | undefined,
    projVal: string | undefined,
    gitVal: string | undefined,
    userVal: string | undefined,
  ): { value: string | undefined; source: ConfigSource | undefined } => {
    if (flagVal) return { value: flagVal, source: "flag" };
    if (envVal) return { value: envVal, source: "env" };
    if (projVal) return { value: projVal, source: "project" };
    if (gitVal) return { value: gitVal, source: "git" };
    if (userVal) return { value: userVal, source: "user" };
    return { value: undefined, source: undefined };
  };

  const serverPicked = pick(
    options.flags.server?.trim() || undefined,
    options.env.FLAMINGO_URL?.trim() || undefined,
    project?.values.server,
    gitInferred?.server,
    user.server,
  );
  const sitePicked = pick(
    options.flags.site?.trim() || undefined,
    options.env.FLAMINGO_SITE_ID?.trim() || undefined,
    project?.values.site,
    gitInferred?.site,
    user.site,
  );
  const orgPicked = pick(
    options.flags.org?.trim() || undefined,
    options.env.FLAMINGO_ORG_ID?.trim() || undefined,
    project?.values.org,
    gitInferred?.org,
    user.org,
  );
  const profilePicked = pick(
    options.flags.profile?.trim() || undefined,
    options.env.FLAMINGO_PROFILE?.trim() || undefined,
    project?.values.profile,
    undefined,
    user.profile,
  );
  const profileValue = profilePicked.value ? validateProfileName(profilePicked.value) : DEFAULT_PROFILE;

  return {
    server: serverPicked,
    site: sitePicked,
    org: orgPicked,
    profile: profilePicked.value
      ? { value: profileValue, source: profilePicked.source! }
      : { value: DEFAULT_PROFILE, source: "default" },
    projectConfigPath: project?.path,
    userConfigPath,
  };
}
