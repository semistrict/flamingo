import type { Env } from "./env.ts";
import { parseCookies } from "./http.ts";
import { sealJson, unsealJson } from "./sealed.ts";

export const IMPERSONATION_TTL_MS = 2 * 60 * 60 * 1000;
const IMPERSONATION_TTL_SEC = Math.floor(IMPERSONATION_TTL_MS / 1000);

export interface SuperadminImpersonationPayload {
  v: 1;
  actorBouncerSub: string;
  actorUserId: string;
  /** Target Bouncer org ID (`org_...`), or `null` when impersonating a user's personal workspace. */
  bouncerOrgId: string | null;
  /** Target Flamingo org ID (`tnt_...`). */
  orgId: string;
  orgName: string | null;
  /** Target user's Bouncer pairwise sub, or `null` when viewing the org as superadmin. */
  targetBouncerSub: string | null;
  targetUserId: string | null;
  targetName: string | null;
  targetRoles: string[];
  exp: number;
}

export interface FlamingoImpersonation {
  actorUserId: string;
  bouncerOrgId: string | null;
  orgId: string;
  orgName: string | null;
  targetUserId: string | null;
  targetBouncerSub: string | null;
  targetName: string | null;
  roles: string[];
  expiresAt: number;
}

function isHttpsOrigin(originOrUrl: string): boolean {
  try {
    return new URL(originOrUrl).protocol === "https:";
  } catch {
    return false;
  }
}

export function impersonationCookieName(originOrUrl: string): string {
  return isHttpsOrigin(originOrUrl) ? "__Host-flg_impersonate" : "flg_impersonate";
}

export async function mintImpersonationCookie(
  env: Env,
  origin: string,
  payload: Omit<SuperadminImpersonationPayload, "v" | "exp">,
): Promise<{ cookie: string; impersonating: FlamingoImpersonation }> {
  const exp = Date.now() + IMPERSONATION_TTL_MS;
  const full: SuperadminImpersonationPayload = { v: 1, ...payload, exp };
  const sealed = await sealJson(env, "superadmin-impersonate", full);
  const name = impersonationCookieName(origin);
  const secure = isHttpsOrigin(origin) ? "; Secure" : "";
  const cookie = `${name}=${sealed}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${IMPERSONATION_TTL_SEC}${secure}`;
  return {
    cookie,
    impersonating: {
      actorUserId: full.actorUserId,
      bouncerOrgId: full.bouncerOrgId,
      orgId: full.orgId,
      orgName: full.orgName,
      targetUserId: full.targetUserId,
      targetBouncerSub: full.targetBouncerSub,
      targetName: full.targetName,
      roles: full.targetRoles,
      expiresAt: full.exp,
    },
  };
}

export function clearImpersonationCookie(originOrUrl: string): string {
  const name = impersonationCookieName(originOrUrl);
  const secure = isHttpsOrigin(originOrUrl) ? "; Secure" : "";
  return `${name}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure}`;
}

/**
 * Read and verify the sealed superadmin impersonation cookie.
 * Always bound to the real underlying Bouncer superadmin session (`appAdmin === true` and matching `bouncerSub`).
 */
export async function readImpersonationFromRequest(
  request: Request,
  env: Env,
  realSession: { appAdmin: boolean; bouncerSub: string },
): Promise<SuperadminImpersonationPayload | null> {
  if (!realSession.appAdmin) return null;
  const cookies = parseCookies(request);
  const raw = cookies[impersonationCookieName(request.url)];
  if (!raw) return null;
  const payload = await unsealJson<SuperadminImpersonationPayload>(env, "superadmin-impersonate", raw);
  if (
    !payload ||
    payload.v !== 1 ||
    typeof payload.exp !== "number" ||
    payload.exp <= Date.now() ||
    payload.actorBouncerSub !== realSession.bouncerSub ||
    typeof payload.orgId !== "string" ||
    !payload.orgId
  ) {
    return null;
  }
  return payload;
}
