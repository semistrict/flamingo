import type { AuthContext } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { parseCookies } from "../http.ts";
import { sealJson, unsealJson } from "../sealed.ts";

/**
 * Short-lived, single-database, site-only cookie token used by `pages_preview` (Cloudflare
 * Browser Rendering) so the headless browser's shell can talk to `/rpc`, `/realtime`, and
 * `/v1/.../apis` as the previewed viewer without holding a full Bouncer session or OAuth token.
 *
 * Strictly scoped to one `{ tenantId, databaseId }` and accepted only on hosted-site data-plane
 * routes (never `/mcp`, `/api/console/*`, `/auth/*`, `/v1/superadmin/*`, or `authenticate()`).
 */
export const SITE_PREVIEW_COOKIE = "flg_site_preview";
export const SITE_PREVIEW_TTL_MS = 60 * 1000;

interface SitePreviewTokenPayload {
  v: 1;
  tenantId: string;
  databaseId: string;
  auth: AuthContext;
  hideChrome: boolean;
  exp: number;
}

export interface SitePreviewToken {
  auth: AuthContext;
  tenantId: string;
  databaseId: string;
  hideChrome: boolean;
}

export function sitePreviewCookieFrom(request: Request): string | null {
  return parseCookies(request)[SITE_PREVIEW_COOKIE] ?? null;
}

export function mintSitePreviewToken(
  env: Env,
  input: { tenantId: string; databaseId: string; auth: AuthContext; hideChrome: boolean },
): Promise<string> {
  return sealJson(env, "site-preview", {
    v: 1,
    tenantId: input.tenantId,
    databaseId: input.databaseId,
    auth: input.auth,
    hideChrome: input.hideChrome,
    exp: Date.now() + SITE_PREVIEW_TTL_MS,
  } satisfies SitePreviewTokenPayload);
}

export async function readSitePreviewToken(
  env: Env,
  token: string | null | undefined,
  scope: { tenantId: string; databaseId: string },
): Promise<SitePreviewToken | null> {
  if (!token) return null;
  const payload = await unsealJson<SitePreviewTokenPayload>(env, "site-preview", token);
  if (
    !payload ||
    payload.v !== 1 ||
    payload.exp <= Date.now() ||
    payload.tenantId !== scope.tenantId ||
    payload.databaseId !== scope.databaseId
  ) {
    return null;
  }
  return {
    auth: payload.auth,
    tenantId: payload.tenantId,
    databaseId: payload.databaseId,
    hideChrome: payload.hideChrome,
  };
}
