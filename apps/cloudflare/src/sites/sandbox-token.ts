import { FlamingoError, type AuthContext } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { sealJson, unsealJson } from "../sealed.ts";

/**
 * Sandboxed pages have an opaque origin, so their requests for their own files (scripts,
 * styles, images) carry no cookies. The shell instead puts a sealed, expiring token in the
 * sandbox URL (`/sandbox/<token>/...`) that serves the site's Git-deployed files as the viewer it was minted
 * for, and nothing else. Each use re-checks that viewer's current membership (`currentSiteAuth`).
 */
interface SandboxTokenPayload {
  v: 1;
  databaseId: string;
  auth: AuthContext;
  exp: number;
  hideChrome?: boolean;
  /** Minted for a page shown inside another app. */
  embed?: boolean;
  /** Shell's public site base path (e.g. `/s/<org>/<app>`, `/<app>`, or `/sites/<org>/<db>`). */
  siteBase?: string;
}

export const SANDBOX_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

export function mintSandboxToken(
  env: Env,
  auth: AuthContext,
  databaseId: string,
  opts?: { hideChrome?: boolean; embed?: boolean; siteBase?: string },
): Promise<string> {
  const now = Date.now();
  const callerExp = auth.expiresAt ?? null;
  if (callerExp !== null && callerExp <= now) {
    return Promise.reject(new FlamingoError("TOKEN_EXPIRED", "Authentication token has expired."));
  }
  const exp = callerExp !== null ? Math.min(now + SANDBOX_TOKEN_TTL_MS, callerExp) : now + SANDBOX_TOKEN_TTL_MS;
  return sealJson(env, "sandbox-token", {
    v: 1,
    databaseId,
    auth,
    exp,
    ...(opts?.hideChrome ? { hideChrome: true } : {}),
    ...(opts?.embed ? { embed: true } : {}),
    ...(opts?.siteBase ? { siteBase: opts.siteBase } : {}),
  } satisfies SandboxTokenPayload);
}

export interface VerifiedSandboxToken {
  auth: AuthContext;
  orgId: string;
  databaseId: string;
  hideChrome?: boolean;
  embed?: boolean;
  siteBase?: string;
}

export async function readSandboxToken(
  env: Env,
  token: string,
): Promise<VerifiedSandboxToken | null> {
  const now = Date.now();
  const payload = await unsealJson<SandboxTokenPayload>(env, "sandbox-token", token);
  if (
    !payload ||
    payload.v !== 1 ||
    payload.exp <= now ||
    (payload.auth.expiresAt != null && payload.auth.expiresAt <= now)
  ) {
    return null;
  }
  const effectiveExp =
    payload.auth.expiresAt != null ? Math.min(payload.auth.expiresAt, payload.exp) : payload.exp;
  return {
    auth: { ...payload.auth, expiresAt: effectiveExp },
    orgId: payload.auth.orgId,
    databaseId: payload.databaseId,
    ...(payload.hideChrome ? { hideChrome: true } : {}),
    ...(payload.embed ? { embed: true } : {}),
    ...(typeof payload.siteBase === "string" && payload.siteBase ? { siteBase: payload.siteBase } : {}),
  };
}
