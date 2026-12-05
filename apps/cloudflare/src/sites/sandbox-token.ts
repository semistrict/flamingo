import type { AuthContext } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { sealJson, unsealJson } from "../sealed.ts";

/**
 * Sandboxed pages have an opaque origin, so their requests for their own files (scripts,
 * styles, images) carry no cookies. The shell instead puts a sealed, expiring token in the
 * sandbox URL (`/sandbox/<token>/...`) that reads `flamingo:pages` as the viewer it was minted
 * for, and nothing else. Each use re-checks that viewer's current membership (`currentSiteAuth`).
 */
interface SandboxTokenPayload {
  v: 1;
  databaseId: string;
  auth: AuthContext;
  exp: number;
}

export const SANDBOX_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

export function mintSandboxToken(env: Env, auth: AuthContext, databaseId: string): Promise<string> {
  return sealJson(env, "sandbox-token", {
    v: 1,
    databaseId,
    auth,
    exp: Date.now() + SANDBOX_TOKEN_TTL_MS,
  } satisfies SandboxTokenPayload);
}

export async function readSandboxToken(
  env: Env,
  token: string,
): Promise<{ auth: AuthContext; tenantId: string; databaseId: string } | null> {
  const payload = await unsealJson<SandboxTokenPayload>(env, "sandbox-token", token);
  if (!payload || payload.v !== 1 || payload.exp <= Date.now()) return null;
  return { auth: payload.auth, tenantId: payload.auth.tenantId, databaseId: payload.databaseId };
}
