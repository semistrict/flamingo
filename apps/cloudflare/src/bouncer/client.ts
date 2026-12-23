import {
  BouncerClient,
  BouncerError,
  DEFAULT_BOUNCER_ISSUER,
  type BouncerClientConfig,
  type ManagementRequestOptions,
} from "@bouncer/client";
import {
  FLAMINGO_ADMIN_SCOPES,
  FLAMINGO_MCP_SCOPES,
  FlamingoError,
  type ErrorCode,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { jsonError } from "../http.ts";
import { resolvePrimaryOrigin, resolveSessionCookieDomain } from "../lib/site-url.ts";
import type { BouncerAppearanceConfig, BouncerClaims, FlamingoSession } from "./types.ts";

/** Bouncer role -> permission policy, sealed into `/.well-known/bouncer.json`. */
const FLAMINGO_BOUNCER_ROLES: Record<string, string[]> = {
  admin: [...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES, "connections:manage"],
  member: [...FLAMINGO_MCP_SCOPES, "connections:manage"],
};

/**
 * Bouncer login & consent UI appearance matching Flamingo's brand tokens
 * (`apps/cloudflare/src/styles.css` and `FLAMINGO_DEFAULT_{DARK,LIGHT}_COLORS` in
 * `packages/protocol/src/theme.ts`).
 */
export const FLAMINGO_BOUNCER_APPEARANCE: BouncerAppearanceConfig = {
  style: "clean",
  radius: "lg",
  colorScheme: "auto",
  backgroundStyle: "gradient",
  fonts: {
    display: "Inter",
    sans: "Inter",
    mono: "JetBrains Mono",
  },
  light: {
    background: "#f9fafd",
    card: "#ffffff",
    primary: "#d42281",
    accent: "#ea580c",
    border: "#d9dce3",
  },
  dark: {
    background: "#070a10",
    card: "#0f131b",
    primary: "#f855a2",
    accent: "#fb923c",
    border: "#252b38",
  },
};

/* ----------------------------- Bouncer SDK client ----------------------------- */

export function getBouncerIssuerUrl(env: Env): string {
  return (env.BOUNCER_ISSUER || DEFAULT_BOUNCER_ISSUER).replace(/\/+$/, "");
}

/**
 * Whether verified Bouncer claims make the user an admin of Flamingo itself (a superadmin across
 * every organization): Flamingo publishes no admin email list (`admins: []`), so Bouncer sets
 * `app_role: "admin"` exclusively for Bouncer's own superadmins, whatever organization the token
 * is for. Superadmin is for people: agent tokens never qualify.
 */
export function isBouncerAppAdmin(claims: BouncerClaims): boolean {
  if ("actor_type" in claims && claims.actor_type === "agent") return false;
  if ("temporary" in claims && claims.temporary === true) return false;
  return claims.app_role === "admin";
}

function parseOptionalBool(raw: string | undefined): boolean | undefined {
  const v = raw?.trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  return undefined;
}

function parseTemporaryAccountTtlSec(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 300 || n > 86400) return undefined;
  return n;
}

export function resolveAppOrigin(env: Env, requestOrOrigin: Request | string): string {
  const configured = env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "");
  if (configured) return configured;
  const raw = typeof requestOrOrigin === "string" ? requestOrOrigin.trim() : requestOrOrigin.url;
  try {
    return resolvePrimaryOrigin(env, new URL(raw));
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

function isPrivateAppOrigin(origin: string, explicit: boolean | undefined): boolean {
  if (explicit !== undefined) return explicit;
  const parsed = new URL(origin);
  return !(parsed.protocol === "https:" && parsed.port === "");
}

/** Whether this deployment signs people in with Bouncer. Without it they use API keys or their own OIDC provider. */
export function isBouncerConfigured(env: Pick<Env, "BOUNCER_ORIGIN_SEED">): boolean {
  return Boolean(env.BOUNCER_ORIGIN_SEED?.trim());
}

/**
 * A `@bouncer/client` web-app client for Flamingo served at `origin`. Flamingo's policy
 * (orgs, roles, ...) is sealed into `/.well-known/bouncer.json`; the ML-DSA-65 origin key from
 * `BOUNCER_ORIGIN_SEED` signs every token request and seals the browser session cookie.
 *
 * Non-default-HTTPS origins (e.g. `http://localhost:8787`) or deployments with
 * `BOUNCER_PRIVATE_APP=true` register themselves directly with Bouncer as private apps.
 *
 * Build one per request and never keep it: a client shares its app-token request among its
 * callers, and a promise is dead to every other request once the one that made it ends. What
 * clients learn (discovery, keys, app token) they keep in a cache all of the isolate's share.
 */
export function getBouncerClient(env: Env, origin: string): BouncerClient {
  const seed = env.BOUNCER_ORIGIN_SEED?.trim();
  if (!seed) {
    throw new FlamingoError("INTERNAL_ERROR", "BOUNCER_ORIGIN_SEED is not configured.", {
      hint: "Generate a seed with generateOriginKeyPair() from @bouncer/client and set it as the BOUNCER_ORIGIN_SEED secret.",
    });
  }
  const resolvedOrigin = resolveAppOrigin(env, origin);
  const issuer = getBouncerIssuerUrl(env);
  const orgs = env.BOUNCER_ORGS !== "false";
  const waitlist = env.BOUNCER_WAITLIST?.trim().toLowerCase() !== "false";
  const temporaryAccounts = env.BOUNCER_TEMPORARY_ACCOUNTS !== "false";
  const temporaryAccountTtlSec = temporaryAccounts
    ? parseTemporaryAccountTtlSec(env.BOUNCER_TEMPORARY_ACCOUNT_TTL_SEC)
    : undefined;
  const privateApp = parseOptionalBool(env.BOUNCER_PRIVATE_APP);
  const insecureHttp = env.BOUNCER_INSECURE_HTTP?.trim().toLowerCase() === "true";
  const effectivePrivate = isPrivateAppOrigin(resolvedOrigin, privateApp);
  const cookieDomain = resolveSessionCookieDomain(env, new URL(resolvedOrigin));
  const webOptions: NonNullable<BouncerClientConfig["web"]> = {
    afterLoginPath: "/console",
    afterLogoutPath: "/",
    ...(cookieDomain ? { cookieDomain } : {}),
    // Private apps cannot serve RFC 9728 protected-resource metadata.
    ...(!effectivePrivate
      ? {
          protectedResource: {
            resource: `${resolvedOrigin}/mcp`,
            scopesSupported: ["openid", "offline_access", ...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES, "connections:manage"],
          },
        }
      : {}),
  };
  const clientConfig: BouncerClientConfig & { appearance: BouncerAppearanceConfig } = {
    origin: resolvedOrigin,
    issuer,
    originKey: { seed },
    name: "Flamingo",
    privacyPolicyUri: `${resolvedOrigin}/privacy`,
    // Sealed into `/.well-known/bouncer.json` once `@bouncer/client` publishes `appearance` support.
    appearance: FLAMINGO_BOUNCER_APPEARANCE,
    waitlist,
    orgs,
    defaultRole: "member",
    roles: FLAMINGO_BOUNCER_ROLES,
    requestName: true,
    requestUsername: true,
    impersonationSupported: true,
    // CLIs sign in with device login or temporary accounts under Flamingo's origin (docs/auth-and-sessions.md).
    nativeClients: true,
    deviceReturnUris: [`${resolvedOrigin}/console`, `${resolvedOrigin}/`],
    ...(temporaryAccounts
      ? {
          temporaryAccounts: true,
          temporaryTokenFormat: "short" as const,
          temporaryAccountPow: "optional" as const,
        }
      : {}),
    ...(temporaryAccountTtlSec !== undefined ? { temporaryAccountTtlSec } : {}),
    offlineAccess: true,
    ...(privateApp !== undefined ? { privateApp } : {}),
    ...(insecureHttp ? { insecureHttp: true } : {}),
    ...(Object.keys(webOptions).length > 0 ? { web: webOptions } : {}),
  };
  return new BouncerClient(clientConfig);
}

/* ----------------------------- BouncerError -> FlamingoError ----------------------------- */

/**
 * Map an SDK token/verification failure onto `UNAUTHENTICATED` / `TOKEN_EXPIRED`, or onto
 * `UPSTREAM_UNAVAILABLE` when Bouncer itself failed, which says nothing about the token.
 */
function toAuthError(err: unknown, label: string): unknown {
  if (!(err instanceof BouncerError)) return err;
  const options = { details: { bouncerCode: err.code }, cause: err };
  if (err.status !== undefined && err.status >= 500) {
    return new FlamingoError("UPSTREAM_UNAVAILABLE", `${label} could not be checked: ${err.message}`, {
      ...options,
      hint: "The sign-in service is unavailable. Keep your credentials and retry with backoff.",
    });
  }
  return new FlamingoError(
    err.code === "token_expired" ? "TOKEN_EXPIRED" : "UNAUTHENTICATED",
    `${label}: ${err.message}`,
    options,
  );
}

/** Map an SDK management-API failure onto Flamingo's canonical error envelope by HTTP status. */
function toApiError(err: unknown): unknown {
  if (!(err instanceof BouncerError)) return err;
  const options = { details: { bouncerCode: err.code }, cause: err };
  switch (err.status) {
    case 401:
      return new FlamingoError("UNAUTHENTICATED", err.message, {
        ...options,
        hint: "Bouncer rejected Flamingo's app token: check that BOUNCER_ORIGIN_SEED matches a key published in /.well-known/bouncer.json.",
      });
    case 403:
      return new FlamingoError("FORBIDDEN_SCOPE", err.message, {
        ...options,
        hint: "Managing Bouncer OAuth clients and organizations requires app admin or org admin (org:manage) permissions.",
      });
    case 404:
      return new FlamingoError("NOT_FOUND", err.message, options);
    case 429:
      return new FlamingoError("RATE_LIMITED", err.message, {
        ...options,
        hint: "Too many requests from this IP or origin. Wait a moment and retry.",
      });
    default:
      return new FlamingoError("INVALID_QUERY", err.message, options);
  }
}

export async function bouncerAuth<T>(label: string, op: Promise<T>): Promise<T> {
  try {
    return await op;
  } catch (err) {
    throw toAuthError(err, label);
  }
}

/** Await a Bouncer management API call, translating `BouncerError` into `FlamingoError`. */
export async function bouncerApi<T>(op: Promise<T>): Promise<T> {
  try {
    return await op;
  } catch (err) {
    throw toApiError(err);
  }
}

export function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

const ROUTE_ERROR_CODES: Record<number, ErrorCode> = {
  400: "INVALID_QUERY",
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN_SCOPE",
  404: "NOT_FOUND",
  405: "INVALID_QUERY",
  409: "VERSION_CONFLICT",
  503: "UPSTREAM_UNAVAILABLE",
};

/** A failed Bouncer route response re-issued in Flamingo's canonical error envelope, keeping its headers. */
export async function inFlamingoEnvelope(response: Response): Promise<Response> {
  const body = (await response.json().catch(() => null)) as { error?: unknown; error_description?: unknown } | null;
  const bouncerError = typeof body?.error === "string" ? body.error : null;
  const description = typeof body?.error_description === "string" ? body.error_description : null;
  const code = ROUTE_ERROR_CODES[response.status] ?? "INTERNAL_ERROR";
  const wrapped = jsonError(
    new FlamingoError(code, description ?? bouncerError ?? `Bouncer route failed with HTTP ${response.status}.`, {
      details: { bouncerError, status: response.status },
      ...(bouncerError === "session_ended" ? { hint: "Sign in again at /auth/login." } : {}),
    }),
  );
  const headers = new Headers(response.headers);
  headers.set("Content-Type", "application/json");
  headers.delete("Content-Length");
  return new Response(wrapped.body, { status: response.status, headers });
}

/* ----------------------------- Management API guards ----------------------------- */

/**
 * Management API calls run with Flamingo's app token, which alone has full control of the app's
 * organizations and clients. Every call made for a signed-in user acts for that user instead, so
 * only their own organizations, roles and permissions apply.
 */
export function actingFor(session: Pick<FlamingoSession, "temporary" | "bouncerSub">): ManagementRequestOptions {
  if (session.temporary) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      "Temporary workspaces cannot manage Bouncer organizations, invitations, or static OAuth clients.",
      {
        hint: "Claim your temporary workspace via your Bouncer claim URL first.",
      },
    );
  }
  return { actSub: session.bouncerSub };
}

/** The Bouncer organization the session is in, required for org-scoped management calls. */
export function requireSessionOrg(session: FlamingoSession): string {
  if (!session.bouncerOrgId) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "Your current session is a personal workspace without a shared Bouncer organization.",
      { hint: "Create a shared organization in the Organization tab first, then invite coworkers." },
    );
  }
  return session.bouncerOrgId;
}
