import { doNames, FlamingoError, parseEmbedOrigin, type AuthContext } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { sealJson, unsealJson } from "../sealed.ts";
import { currentSiteAuth } from "../sites/viewer.ts";
import { parseEmbedCredential } from "./credential.ts";
import { assertStillMember } from "./membership.ts";

/**
 * An embed grant lets one app (by origin) show Flamingo pages of one organization as one member,
 * in the browser that holds it. It is only good for the hosted-site data plane (what a page can
 * do), never for the Console, MCP or the API: those do not accept it.
 *
 * It dies when it expires, when the member revokes the app (Settings → Connections), and when they
 * leave the organization.
 */
export const EMBED_GRANT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface EmbedGrantPayload {
  v: 1;
  id: string;
  origin: string;
  auth: AuthContext;
  exp: number;
}

/** Grant `origin` the pages of `auth`'s organization, as `auth` (just signed in and approving it). */
export async function issueEmbedGrant(
  env: Env,
  auth: AuthContext,
  origin: string,
): Promise<{ grant: string; expiresAt: number }> {
  const id = crypto.randomUUID();
  const expiresAt = Math.min(Date.now() + EMBED_GRANT_TTL_MS, auth.temporaryExpiresAt ?? Infinity);
  await env.MEMBER_DO.getByName(doNames.member(auth.orgId, auth.uid!)).addEmbedGrant({ id, origin, expiresAt });
  const payload: EmbedGrantPayload = { v: 1, id, origin, auth: { ...auth, dbRoles: [] }, exp: expiresAt };
  return { grant: await sealJson(env, "embed-grant", payload), expiresAt };
}

/**
 * The viewer an embed's credential stands for in one database, as of now. Rejects with
 * `UNAUTHENTICATED` / `TOKEN_EXPIRED` when they must sign in again, and with `FORBIDDEN_SCOPE` /
 * `ORG_MISMATCH` when signing in would not help.
 */
export async function resolveEmbedAuth(
  env: Env,
  credential: string,
  scope: { orgId: string; databaseId: string },
  appOrigin: string,
): Promise<AuthContext> {
  const signInAgain = (message: string) =>
    new FlamingoError("UNAUTHENTICATED", message, {
      hint: "Sign in to Flamingo again from the app that shows the page.",
    });
  const parsed = parseEmbedCredential(credential);
  const payload = parsed && (await unsealJson<EmbedGrantPayload>(env, "embed-grant", parsed.grant));
  if (!payload || payload.v !== 1 || !payload.auth.uid) throw signInAgain("This page's sign-in is not valid.");
  if (payload.exp <= Date.now()) throw new FlamingoError("TOKEN_EXPIRED", "This page's sign-in has expired.");
  if (payload.origin !== parseEmbedOrigin(parsed.origin)) {
    throw signInAgain("This sign-in was given to another app.");
  }
  if (payload.auth.orgId !== scope.orgId) {
    throw new FlamingoError("ORG_MISMATCH", "This sign-in is for another organization's pages.");
  }
  const snapshot: AuthContext = { ...payload.auth, embedGrantId: payload.id, expiresAt: payload.exp };
  const [known, auth] = await Promise.allSettled([
    env.MEMBER_DO.getByName(doNames.member(scope.orgId, payload.auth.uid)).checkEmbedGrant(payload.id),
    currentSiteAuth(env, snapshot, scope.databaseId),
  ]);
  if (known.status === "rejected") throw known.reason;
  if (!known.value) throw signInAgain("This app's access to Flamingo pages was revoked.");
  const { refreshed } = await assertStillMember(env, snapshot, known.value, appOrigin);
  if (refreshed) return currentSiteAuth(env, snapshot, scope.databaseId);
  if (auth.status === "rejected") throw auth.reason;
  return auth.value;
}
