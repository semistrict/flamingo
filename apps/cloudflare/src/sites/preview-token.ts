import { FlamingoError, type AuthContext } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { parseCookies } from "../http.ts";
import { sealJson, unsealJson } from "../sealed.ts";

/**
 * Short-lived, single-database, site-only cookie token used by `pages_preview` (Cloudflare
 * Browser Rendering) so the headless browser's shell can talk to `/rpc`, `/realtime`, and
 * `/v1/.../apis` as the previewed viewer without holding a full Bouncer session or OAuth token.
 *
 * Strictly scoped to one `{ orgId, databaseId }` and accepted only on hosted-site data-plane
 * routes (never `/mcp`, `/api/console/*`, `/auth/*`, `/v1/superadmin/*`, or `authenticate()`).
 */
export const SITE_PREVIEW_COOKIE = "flg_site_preview";
export const SITE_PREVIEW_TTL_MS = 60 * 1000;
export const MAX_SITE_PREVIEW_TTL_MS = 15 * 60 * 1000;

interface SitePreviewTokenPayload {
  v: 1;
  orgId: string;
  databaseId: string;
  auth: AuthContext;
  hideChrome: boolean;
  exp: number;
}

export interface SitePreviewToken {
  auth: AuthContext;
  orgId: string;
  databaseId: string;
  hideChrome: boolean;
}

export function sitePreviewCookieFrom(request: Request): string | null {
  return parseCookies(request)[SITE_PREVIEW_COOKIE] ?? null;
}

export function mintSitePreviewToken(
  env: Env,
  input: { orgId: string; databaseId: string; auth: AuthContext; hideChrome: boolean; ttlMs?: number },
): Promise<string> {
  const now = Date.now();
  const ttlMs = Math.min(Math.max(input.ttlMs ?? SITE_PREVIEW_TTL_MS, 5_000), MAX_SITE_PREVIEW_TTL_MS);
  const callerExp = input.auth.expiresAt ?? null;
  if (callerExp !== null && callerExp <= now) {
    return Promise.reject(new FlamingoError("TOKEN_EXPIRED", "Authentication token has expired."));
  }
  const exp = callerExp !== null ? Math.min(now + ttlMs, callerExp) : now + ttlMs;
  return sealJson(env, "site-preview", {
    v: 1,
    orgId: input.orgId,
    databaseId: input.databaseId,
    auth: input.auth,
    hideChrome: input.hideChrome,
    exp,
  } satisfies SitePreviewTokenPayload);
}

export async function readSitePreviewToken(
  env: Env,
  token: string | null | undefined,
  scope: { orgId: string; databaseId: string },
): Promise<SitePreviewToken | null> {
  if (!token) return null;
  const now = Date.now();
  const payload = await unsealJson<SitePreviewTokenPayload>(env, "site-preview", token);
  if (
    !payload ||
    payload.v !== 1 ||
    payload.exp <= now ||
    (payload.auth.expiresAt != null && payload.auth.expiresAt <= now) ||
    payload.orgId !== scope.orgId ||
    payload.databaseId !== scope.databaseId
  ) {
    return null;
  }
  const effectiveExp =
    payload.auth.expiresAt != null ? Math.min(payload.auth.expiresAt, payload.exp) : payload.exp;
  return {
    auth: { ...payload.auth, expiresAt: effectiveExp },
    orgId: payload.orgId,
    databaseId: payload.databaseId,
    hideChrome: payload.hideChrome,
  };
}
