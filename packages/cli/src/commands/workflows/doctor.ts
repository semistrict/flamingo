import { resolve } from "node:path";
import { FLAMINGO_MCP_SCOPES, FlamingoError } from "@flamingo/protocol";
import type { ServerCredentials } from "../../auth/credential-store.ts";
import { asUnreadableAnswer } from "../../cli/errors.ts";
import { printJson, type CliCommand, type CliContext } from "../../cli-command.ts";
import { findManifestPath, validateProjectOffline } from "../../project.ts";
import { reportCliVersion } from "../../newer-version.ts";
import { extractStoredScopes } from "./setup.ts";

export const SERVER_PROBE_TIMEOUT_MS = 8_000;

class ProbeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms`);
    this.name = "ProbeTimeoutError";
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProbeTimeoutError(timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function sanitizeServerUrlForDisplay(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.username && !parsed.password) {
      return rawUrl;
    }
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export type DoctorCheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheckResult {
  id: "cli" | "config" | "auth" | "project" | "server" | "site";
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

function resolveTokenExpiry(
  stored: ServerCredentials,
  explicitToken?: string,
): { expiresAtMs?: number; fromTemporary: boolean } {
  if (explicitToken) {
    return { expiresAtMs: decodeJwtExpiryMs(explicitToken), fromTemporary: false };
  }
  const fromTemp = parseExpiresAtMs(stored.temporary?.expiresAt);
  if (fromTemp !== undefined) return { expiresAtMs: fromTemp, fromTemporary: true };

  const rawTokens = stored.tokens as (Record<string, unknown> | undefined);
  const fromStoredField = parseExpiresAtMs(rawTokens?.expiresAt);
  if (fromStoredField !== undefined) return { expiresAtMs: fromStoredField, fromTemporary: false };

  const accessToken = typeof stored.tokens?.access_token === "string" ? stored.tokens.access_token : undefined;
  return { expiresAtMs: accessToken ? decodeJwtExpiryMs(accessToken) : undefined, fromTemporary: false };
}

async function checkCli(ctx: CliContext, offline: boolean): Promise<DoctorCheckResult> {
  const { version, newerVersion, update } = await reportCliVersion(ctx, offline);
  return newerVersion
    ? {
        id: "cli",
        status: "warn",
        message: `Flamingo CLI ${version} is out of date: ${newerVersion} is out.`,
        details: { version, newerVersion },
        hint: `Run '${update}'.`,
      }
    : { id: "cli", status: "pass", message: `Flamingo CLI ${version}.`, details: { version } };
}

function checkConfig(ctx: CliContext): { check: DoctorCheckResult; serverUrlValid: boolean } {
  const { server, profile, site, org, projectConfigPath, userConfigPath } = ctx.resolvedConfig;
  const rawServerUrl = ctx.serverUrl;
  const displayServerValue = server.value ? sanitizeServerUrlForDisplay(server.value) : null;
  const displayServerUrl = rawServerUrl ? sanitizeServerUrlForDisplay(rawServerUrl) : null;
  let serverUrlValid = false;
  if (rawServerUrl) {
    try {
      const parsed = new URL(rawServerUrl);
      serverUrlValid = parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      serverUrlValid = false;
    }
  }

  const details: Record<string, unknown> = {
    server: displayServerValue ? { ...server, value: displayServerValue } : null,
    profile: profile,
    site: site.value ? site : null,
    org: org.value ? org : null,
    projectConfigPath: projectConfigPath ?? null,
    userConfigPath,
  };

  if (!rawServerUrl) {
    return {
      serverUrlValid: false,
      check: {
        id: "config",
        status: "fail",
        message: "No server URL configured.",
        details,
        hint: "Run 'npx @semistrict/flamingo login --server https://flamingo.semistrict.com' to sign in and save your server, or pass --server <url> / set FLAMINGO_URL.",
      },
    };
  }

  if (!serverUrlValid) {
    return {
      serverUrlValid: false,
      check: {
        id: "config",
        status: "fail",
        message: `Invalid server URL '${displayServerUrl}'. Expected an http:// or https:// URL.`,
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
      message: `Config resolved (server: ${displayServerValue} [${server.source}], profile: ${profile.value} [${profile.source}]${site.value ? `, site: ${site.value} [${site.source}]` : ""}${org.value ? `, org: ${org.value} [${org.source}]` : ""}).`,
      details,
    },
  };
}

async function checkAuth(ctx: CliContext): Promise<{ check: DoctorCheckResult; signedIn: boolean }> {
  const stored: ServerCredentials = ctx.mcpUrl ? await ctx.store.get(ctx.mcpUrl) : {};
  const displayServerUrl = ctx.serverUrl ? sanitizeServerUrlForDisplay(ctx.serverUrl) : null;
  const loginHint = displayServerUrl
    ? `npx @semistrict/flamingo login --server ${displayServerUrl}`
    : "npx @semistrict/flamingo login --server <url>";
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
        message: displayServerUrl
          ? `Not signed in for profile '${ctx.profile}' on ${displayServerUrl}.`
          : `Not signed in for profile '${ctx.profile}' (no server URL configured).`,
        details: {
          source,
          signedIn: false,
          profile: ctx.profile,
          credentialsPath: ctx.store.path,
        },
        hint: `Run '${loginHint}' to sign in.`,
      },
    };
  }

  const extracted = extractStoredScopes(stored, ctx.token);
  const { expiresAtMs, fromTemporary } = resolveTokenExpiry(stored, ctx.token);
  const expiresAt = expiresAtMs !== undefined ? new Date(expiresAtMs).toISOString() : null;
  const expired = expiresAtMs !== undefined && expiresAtMs <= Date.now();
  const hasRefreshToken =
    !ctx.token &&
    typeof stored.tokens?.refresh_token === "string" &&
    stored.tokens.refresh_token.trim().length > 0;
  const refreshable = expired && !fromTemporary && hasRefreshToken;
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
    ...(hasRefreshToken ? { hasRefreshToken: true } : {}),
    ...(missingScopes.length > 0 ? { missingScopes } : {}),
    ...(stored.temporary && !ctx.token ? { temporary: true } : {}),
  };

  if (expired) {
    if (refreshable) {
      return {
        signedIn: true,
        check: {
          id: "auth",
          status: "pass",
          message: `Access token expired at ${expiresAt}; refresh token available (will refresh automatically).`,
          details,
        },
      };
    }
    return {
      signedIn: true,
      check: {
        id: "auth",
        status: "warn",
        message: `Credentials from ${source} for profile '${ctx.profile}' expired at ${expiresAt}.`,
        details,
        hint: `Run '${loginHint}' to sign in again.`,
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
        hint: `Run '${loginHint}' to refresh credentials and record granted scopes.`,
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
        hint: `Run '${loginHint}' to grant full Flamingo scopes.`,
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
    const validation = await validateProjectOffline(targetDir);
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
        ...(validation.site ? { site: validation.site } : {}),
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

  if (!serverUrlValid || !ctx.serverUrl) {
    return {
      reachable: false,
      check: {
        id: "server",
        status: "warn",
        message: ctx.serverUrl ? "Skipped due to invalid server URL." : "Skipped (no server URL configured).",
        details: { skipped: true, reason: ctx.serverUrl ? "invalid_config" : "missing_config" },
      },
    };
  }

  const serverUrl = ctx.serverUrl;
  const target = new URL("/llms.txt", serverUrl).toString();
  const displayServerUrl = sanitizeServerUrlForDisplay(serverUrl);
  const displayTarget = sanitizeServerUrlForDisplay(target);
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
          message: `Server returned HTTP ${res.status} for ${displayTarget} (${latencyMs}ms).`,
          details: { url: displayTarget, httpStatus: res.status, latencyMs },
          hint: "Verify --server / FLAMINGO_URL points to a healthy Flamingo server.",
        },
      };
    }
    return {
      reachable: true,
      check: {
        id: "server",
        status: "pass",
        message: `Server reachable at ${displayServerUrl} (${latencyMs}ms).`,
        details: { url: displayTarget, httpStatus: res.status, latencyMs },
      },
    };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - startedAt);
    const rawMessage = err instanceof Error ? err.message : String(err);
    const safeMessage =
      displayTarget !== target || displayServerUrl !== serverUrl
        ? rawMessage.replaceAll(target, displayTarget).replaceAll(serverUrl, displayServerUrl)
        : rawMessage;
    return {
      reachable: false,
      check: {
        id: "server",
        status: "fail",
        message: `Unable to reach ${displayTarget}: ${safeMessage}`,
        details: { url: displayTarget, latencyMs },
        hint: "Check your network connection and --server URL, or pass --offline for local checks only.",
      },
    };
  }
}

interface SiteSummaryLike {
  site?: { id?: string; name?: string; slug?: string | null; siteUrl?: string | null };
  id?: string;
  name?: string;
  slug?: string | null;
  siteUrl?: string | null;
}

async function checkSite(
  ctx: CliContext,
  opts: { offline: boolean; signedIn: boolean; serverReachable: boolean },
): Promise<DoctorCheckResult> {
  if (opts.offline) {
    return {
      id: "site",
      status: "pass",
      message: "Skipped (--offline).",
      details: { skipped: true, reason: "offline" },
    };
  }
  if (!opts.signedIn) {
    return {
      id: "site",
      status: "pass",
      message: "Skipped (not signed in).",
      details: { skipped: true, reason: "unauthenticated" },
    };
  }
  if (!ctx.defaultSiteId) {
    return {
      id: "site",
      status: "pass",
      message: "Skipped (no default site configured).",
      details: { skipped: true, reason: "no_site" },
    };
  }
  if (!opts.serverReachable) {
    return {
      id: "site",
      status: "pass",
      message: "Skipped (server unreachable).",
      details: { skipped: true, reason: "server_unreachable" },
    };
  }

  const requestedSite = ctx.defaultSiteId;
  try {
    const { siteId, raw } = await withTimeout(
      (async () => {
        const resolvedId = await ctx.resolveSiteId(requestedSite);
        const connection = await ctx.connect();
        const summary = (await connection.call("site_inspect", {
          siteId: resolvedId,
          section: "summary",
        })) as SiteSummaryLike;
        return { siteId: resolvedId, raw: summary };
      })(),
      SERVER_PROBE_TIMEOUT_MS,
    );
    const name = raw.site?.name ?? raw.name ?? null;
    const slug = raw.site?.slug ?? raw.slug ?? null;
    const siteUrl = raw.siteUrl ?? raw.site?.siteUrl ?? null;

    return {
      id: "site",
      status: "pass",
      message: `Default site '${name ?? siteId}' is accessible${siteUrl ? ` (${siteUrl})` : ""}.`,
      details: {
        siteId,
        name,
        slug,
        siteUrl,
      },
    };
  } catch (raw) {
    const err = asUnreadableAnswer(raw);
    const isTimeout = err instanceof ProbeTimeoutError;
    return {
      id: "site",
      status: "fail",
      message: isTimeout
        ? `Default site '${ctx.defaultSiteId}' check timed out after ${SERVER_PROBE_TIMEOUT_MS}ms.`
        : `Default site '${ctx.defaultSiteId}' check failed: ${err instanceof Error ? err.message : String(err)}`,
      details: {
        site: ctx.defaultSiteId,
        ...(isTimeout ? { timedOut: true, timeoutMs: SERVER_PROBE_TIMEOUT_MS } : {}),
        ...(err instanceof FlamingoError ? { code: err.code } : {}),
      },
      hint: isTimeout
        ? "The MCP server or token refresh stalled. Check server health, or run 'npx @semistrict/flamingo login' and try again."
        : (err instanceof FlamingoError && err.hint) ||
          "Verify --site / .flamingo.json and your access permissions, or run 'npx @semistrict/flamingo login'.",
    };
  }
}

const doctorCommand: CliCommand = {
  path: ["doctor"],
  category: "Setup & Context",
  summary: "Run offline & live diagnostics on CLI config, auth, server connectivity, default site, and local project",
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
    const [cliCheck, { check: authCheck, signedIn }, projectCheck, { check: serverCheck, reachable }] = await Promise.all([
      checkCli(ctx, offline),
      checkAuth(ctx),
      checkProject(ctx, explicitDir),
      checkServer(ctx, offline, serverUrlValid),
    ]);
    const siteCheck = await checkSite(ctx, { offline, signedIn, serverReachable: reachable });

    const checks: DoctorCheckResult[] = [cliCheck, configCheck, authCheck, projectCheck, serverCheck, siteCheck];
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
