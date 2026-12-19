import { resolve } from "node:path";
import { FLAMINGO_MCP_SCOPES, FlamingoError } from "@flamingo/protocol";
import type { ServerCredentials } from "../../auth/credential-store.ts";
import { printJson, type CliCommand, type CliContext } from "../../cli-command.ts";
import { findManifestPath, validateProjectOffline } from "../../project.ts";
import { extractStoredScopes } from "./setup.ts";

const SERVER_PROBE_TIMEOUT_MS = 8_000;

export type DoctorCheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheckResult {
  id: "config" | "auth" | "project" | "server" | "database";
  status: DoctorCheckStatus;
  message: string;
  details?: Record<string, unknown>;
  hint?: string;
}

export interface DoctorReport {
  ok: boolean;
  summary: { pass: number; warn: number; fail: number };
  checks: DoctorCheckResult[];
}

function decodeJwtExpiryMs(token: string): number | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
  } catch {
    // Ignore malformed JWT payloads.
  }
  return undefined;
}

function parseExpiresAtMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function resolveTokenExpiryMs(stored: ServerCredentials, explicitToken?: string): number | undefined {
  if (explicitToken) {
    return decodeJwtExpiryMs(explicitToken);
  }
  const fromTemp = parseExpiresAtMs(stored.temporary?.expiresAt);
  if (fromTemp !== undefined) return fromTemp;

  const rawTokens = stored.tokens as (Record<string, unknown> | undefined);
  const fromStoredField = parseExpiresAtMs(rawTokens?.expiresAt);
  if (fromStoredField !== undefined) return fromStoredField;

  const accessToken = typeof stored.tokens?.access_token === "string" ? stored.tokens.access_token : undefined;
  return accessToken ? decodeJwtExpiryMs(accessToken) : undefined;
}

function checkConfig(ctx: CliContext): { check: DoctorCheckResult; serverUrlValid: boolean } {
  const { server, profile, db, org, projectConfigPath, userConfigPath } = ctx.resolvedConfig;
  let serverUrlValid = false;
  try {
    const parsed = new URL(ctx.serverUrl);
    serverUrlValid = parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    serverUrlValid = false;
  }

  const details: Record<string, unknown> = {
    server: server,
    profile: profile,
    db: db.value ? db : null,
    org: org.value ? org : null,
    projectConfigPath: projectConfigPath ?? null,
    userConfigPath,
  };

  if (!serverUrlValid) {
    return {
      serverUrlValid: false,
      check: {
        id: "config",
        status: "fail",
        message: `Invalid server URL '${ctx.serverUrl}'. Expected an http:// or https:// URL.`,
        details,
        hint: "Set a valid URL via --server, FLAMINGO_URL, or 'npx @semistrict/flamingo use --server https://...'.",
      },
    };
  }

  return {
    serverUrlValid: true,
    check: {
      id: "config",
      status: "pass",
      message: `Config resolved (server: ${server.value} [${server.source}], profile: ${profile.value} [${profile.source}]${db.value ? `, db: ${db.value} [${db.source}]` : ""}${org.value ? `, org: ${org.value} [${org.source}]` : ""}).`,
      details,
    },
  };
}

async function checkAuth(ctx: CliContext): Promise<{ check: DoctorCheckResult; signedIn: boolean }> {
  const stored = await ctx.store.get(ctx.mcpUrl);
  const source: "flag" | "env" | "credentials.json" | "none" = ctx.token
    ? ctx.io.env.FLAMINGO_TOKEN === ctx.token
      ? "env"
      : "flag"
    : stored.tokens
      ? "credentials.json"
      : "none";

  if (source === "none") {
    return {
      signedIn: false,
      check: {
        id: "auth",
        status: "warn",
        message: `Not signed in for profile '${ctx.profile}' on ${ctx.serverUrl}.`,
        details: {
          source,
          signedIn: false,
          profile: ctx.profile,
          credentialsPath: ctx.store.path,
        },
        hint: "Run 'npx @semistrict/flamingo login' to sign in.",
      },
    };
  }

  const extracted = extractStoredScopes(stored, ctx.token);
  const expiresAtMs = resolveTokenExpiryMs(stored, ctx.token);
  const expiresAt = expiresAtMs !== undefined ? new Date(expiresAtMs).toISOString() : null;
  const expired = expiresAtMs !== undefined && expiresAtMs <= Date.now();
  const hasWildcard = extracted.scopes?.includes("*") ?? false;
  const missingScopes =
    extracted.scopes !== null && !hasWildcard
      ? FLAMINGO_MCP_SCOPES.filter((scope) => !extracted.scopes!.includes(scope))
      : [];

  const details: Record<string, unknown> = {
    source,
    signedIn: true,
    profile: ctx.profile,
    scopeSource: extracted.source,
    scopes: extracted.scopes,
    ...(expiresAt ? { expiresAt, expired } : { expired: false }),
    ...(missingScopes.length > 0 ? { missingScopes } : {}),
    ...(stored.temporary && !ctx.token ? { temporary: true } : {}),
  };

  if (expired) {
    return {
      signedIn: true,
      check: {
        id: "auth",
        status: "warn",
        message: `Credentials from ${source} for profile '${ctx.profile}' expired at ${expiresAt}.`,
        details,
        hint: "Run 'npx @semistrict/flamingo login' to sign in again.",
      },
    };
  }

  if (extracted.scopes === null) {
    return {
      signedIn: true,
      check: {
        id: "auth",
        status: "pass",
        message: `Authenticated via opaque bearer token from ${source} (scopes cannot be inspected offline).`,
        details,
      },
    };
  }

  if (extracted.scopes.length === 0) {
    return {
      signedIn: true,
      check: {
        id: "auth",
        status: "warn",
        message: `Authenticated via ${source} (profile '${ctx.profile}'), but no OAuth scopes are recorded locally.`,
        details,
        hint: "Run 'npx @semistrict/flamingo login' to refresh credentials and record granted scopes.",
      },
    };
  }

  if (missingScopes.length > 0) {
    return {
      signedIn: true,
      check: {
        id: "auth",
        status: "warn",
        message: `Authenticated via ${source} (profile '${ctx.profile}'), missing scopes: ${missingScopes.join(", ")}.`,
        details,
        hint: "Run 'npx @semistrict/flamingo login' to grant full Flamingo scopes.",
      },
    };
  }

  return {
    signedIn: true,
    check: {
      id: "auth",
      status: "pass",
      message: `Authenticated via ${source} (profile '${ctx.profile}') with ${extracted.scopes.length} scope${extracted.scopes.length === 1 ? "" : "s"}.`,
      details,
    },
  };
}

async function checkProject(ctx: CliContext, explicitDir: string | undefined): Promise<DoctorCheckResult> {
  const targetDir = explicitDir ? resolve(ctx.cwd, explicitDir) : ctx.cwd;
  const manifestPath = await findManifestPath(targetDir);

  if (!manifestPath) {
    if (explicitDir) {
      return {
        id: "project",
        status: "fail",
        message: `No flamingo.jsonc (or flamingo.json) found in '${targetDir}'.`,
        details: { dir: targetDir, manifestPath: null },
        hint: "Run 'npx @semistrict/flamingo init' to scaffold a project, or check --dir.",
      };
    }
    return {
      id: "project",
      status: "pass",
      message: "No flamingo.jsonc in current directory (skipped).",
      details: { dir: targetDir, manifestPath: null, skipped: true },
    };
  }

  try {
    const validation = await validateProjectOffline(targetDir, { env: ctx.io.env });
    return {
      id: "project",
      status: "pass",
      message: `Project valid (${validation.manifestPath}).`,
      details: {
        dir: validation.projectDir,
        manifestPath: validation.manifestPath,
        ...(validation.rules ? { rules: validation.rules } : {}),
        ...(validation.apis ? { apis: validation.apis } : {}),
        ...(validation.bindings ? { bindings: validation.bindings } : {}),
        ...(validation.pages ? { pages: validation.pages } : {}),
        ...(validation.seed ? { seed: validation.seed } : {}),
      },
    };
  } catch (err) {
    const issues = err instanceof FlamingoError ? err.details : undefined;
    return {
      id: "project",
      status: "fail",
      message: `Invalid project at '${manifestPath}': ${err instanceof Error ? err.message : String(err)}`,
      details: {
        dir: targetDir,
        manifestPath,
        ...(err instanceof FlamingoError ? { code: err.code } : {}),
        ...(issues !== undefined ? { issues } : {}),
      },
      hint:
        (err instanceof FlamingoError && err.hint) ||
        "Fix the validation errors above and re-run 'npx @semistrict/flamingo doctor'.",
    };
  }
}

async function checkServer(
  ctx: CliContext,
  offline: boolean,
  serverUrlValid: boolean,
): Promise<{ check: DoctorCheckResult; reachable: boolean }> {
  if (offline) {
    return {
      reachable: false,
      check: {
        id: "server",
        status: "pass",
        message: "Skipped (--offline).",
        details: { skipped: true, reason: "offline" },
      },
    };
  }

  if (!serverUrlValid) {
    return {
      reachable: false,
      check: {
        id: "server",
        status: "warn",
        message: "Skipped due to invalid server URL.",
        details: { skipped: true, reason: "invalid_config" },
      },
    };
  }

  const target = new URL("/llms.txt", ctx.serverUrl).toString();
  const fetchFn = ctx.fetch ?? globalThis.fetch;
  const timeoutSignal = AbortSignal.timeout(SERVER_PROBE_TIMEOUT_MS);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeoutSignal]) : timeoutSignal;
  const startedAt = performance.now();

  try {
    const res = await fetchFn(target, { method: "GET", signal });
    const latencyMs = Math.round(performance.now() - startedAt);
    if (!res.ok) {
      return {
        reachable: false,
        check: {
          id: "server",
          status: "fail",
          message: `Server returned HTTP ${res.status} for ${target} (${latencyMs}ms).`,
          details: { url: target, httpStatus: res.status, latencyMs },
          hint: "Verify --server / FLAMINGO_URL points to a healthy Flamingo server.",
        },
      };
    }
    return {
      reachable: true,
      check: {
        id: "server",
        status: "pass",
        message: `Server reachable at ${ctx.serverUrl} (${latencyMs}ms).`,
        details: { url: target, httpStatus: res.status, latencyMs },
      },
    };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - startedAt);
    return {
      reachable: false,
      check: {
        id: "server",
        status: "fail",
        message: `Unable to reach ${target}: ${err instanceof Error ? err.message : String(err)}`,
        details: { url: target, latencyMs },
        hint: "Check your network connection and --server URL, or pass --offline for local checks only.",
      },
    };
  }
}

interface DatabaseSummaryLike {
  database?: { id?: string; name?: string; slug?: string | null; siteUrl?: string | null };
  id?: string;
  name?: string;
  slug?: string | null;
  siteUrl?: string | null;
}

async function checkDatabase(
  ctx: CliContext,
  opts: { offline: boolean; signedIn: boolean; serverReachable: boolean },
): Promise<DoctorCheckResult> {
  if (opts.offline) {
    return {
      id: "database",
      status: "pass",
      message: "Skipped (--offline).",
      details: { skipped: true, reason: "offline" },
    };
  }
  if (!opts.signedIn) {
    return {
      id: "database",
      status: "pass",
      message: "Skipped (not signed in).",
      details: { skipped: true, reason: "unauthenticated" },
    };
  }
  if (!ctx.defaultDatabaseId) {
    return {
      id: "database",
      status: "pass",
      message: "Skipped (no default database configured).",
      details: { skipped: true, reason: "no_database" },
    };
  }
  if (!opts.serverReachable) {
    return {
      id: "database",
      status: "pass",
      message: "Skipped (server unreachable).",
      details: { skipped: true, reason: "server_unreachable" },
    };
  }

  try {
    const databaseId = await ctx.resolveDatabaseId(ctx.defaultDatabaseId);
    const raw = (await (await ctx.connect()).call("database_inspect", {
      databaseId,
      section: "summary",
    })) as DatabaseSummaryLike;
    const name = raw.database?.name ?? raw.name ?? null;
    const slug = raw.database?.slug ?? raw.slug ?? null;
    const siteUrl = raw.siteUrl ?? raw.database?.siteUrl ?? null;

    return {
      id: "database",
      status: "pass",
      message: `Default database '${name ?? databaseId}' is accessible${siteUrl ? ` (${siteUrl})` : ""}.`,
      details: {
        databaseId,
        name,
        slug,
        siteUrl,
      },
    };
  } catch (err) {
    return {
      id: "database",
      status: "fail",
      message: `Default database '${ctx.defaultDatabaseId}' check failed: ${err instanceof Error ? err.message : String(err)}`,
      details: {
        database: ctx.defaultDatabaseId,
        ...(err instanceof FlamingoError ? { code: err.code } : {}),
      },
      hint:
        (err instanceof FlamingoError && err.hint) ||
        "Verify --db / .flamingo.json and your access permissions, or run 'npx @semistrict/flamingo login'.",
    };
  }
}

const doctorCommand: CliCommand = {
  path: ["doctor"],
  category: "Setup & Context",
  summary: "Run offline & live diagnostics on CLI config, auth, server connectivity, default database, and local project",
  options: {
    offline: {
      type: "boolean",
      description: "Skip network checks and validate only local config, stored credentials, and local project files",
    },
    dir: {
      type: "string",
      valueName: "path",
      description: "Optional project directory to check flamingo.jsonc (defaults to current directory when present)",
    },
  },
  async run(ctx, { options }) {
    const offline = options.offline === true;
    const explicitDir = typeof options.dir === "string" && options.dir.trim() ? options.dir.trim() : undefined;

    const { check: configCheck, serverUrlValid } = checkConfig(ctx);
    const [{ check: authCheck, signedIn }, projectCheck, { check: serverCheck, reachable }] = await Promise.all([
      checkAuth(ctx),
      checkProject(ctx, explicitDir),
      checkServer(ctx, offline, serverUrlValid),
    ]);
    const databaseCheck = await checkDatabase(ctx, { offline, signedIn, serverReachable: reachable });

    const checks: DoctorCheckResult[] = [configCheck, authCheck, projectCheck, serverCheck, databaseCheck];
    const summary = { pass: 0, warn: 0, fail: 0 };
    for (const check of checks) {
      summary[check.status]++;
    }

    const report: DoctorReport = {
      ok: summary.fail === 0,
      summary,
      checks,
    };

    printJson(ctx.io, report);
    return summary.fail === 0 ? 0 : 1;
  },
};

export const DOCTOR_COMMANDS = [doctorCommand] as const;
