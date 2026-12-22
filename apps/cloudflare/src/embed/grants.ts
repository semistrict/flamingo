import { FlamingoError, parseEmbedOrigin, type AuthContext } from "@flamingo/protocol";
import { buildAuthFromVerified } from "../auth/context.ts";
import type { Env } from "../env.ts";
import { sealJson, unsealJson } from "../sealed.ts";
import { currentSiteAuth } from "../sites/viewer.ts";
import { EMBED_ASSERTION_PATH, verifyAssertion } from "../trusted-issuers/assertion.ts";
import { provisionMember } from "../trusted-issuers/provision.ts";
import { parseEmbedCredential } from "./credential.ts";
import type { EmbedGranted } from "./wire.ts";

/**
 * An embed grant lets one app (by origin) show Flamingo pages of one organization as one member,
 * in the frame that holds it. The app never sees it: the frame gets it for an assertion in which a
 * trusted issuer vouches for the viewer (`src/trusted-issuers/`). It is only good for the
 * hosted-site data plane (what a page can do), never for the Console, MCP or the API: those do not
 * accept it. It is not kept anywhere: it runs out soon, and the frame asks for the next one.
 */
export const EMBED_GRANT_TTL_MS = 15 * 60 * 1000;

interface EmbedGrantPayload {
  v: 2;
  origin: string;
  auth: AuthContext;
  exp: number;
}

/** Grant the app at `origin` the pages of `organization`, as the member `assertion` vouches for. */
export async function grantForAssertion(
  env: Env,
  input: { organization: unknown; origin: unknown; assertion: unknown },
  primaryOrigin: string,
): Promise<EmbedGranted> {
  const origin = parseEmbedOrigin(input.origin);
  if (!origin) throw new FlamingoError("INVALID_QUERY", "'origin' must be the embedding app's origin.");
  const member = await verifyAssertion(env, input.assertion, `${primaryOrigin}${EMBED_ASSERTION_PATH}`);
  if (member.orgId !== input.organization) {
    throw new FlamingoError("ORG_MISMATCH", "The assertion is for another organization than the page's.");
  }
  await provisionMember(env, member, primaryOrigin);
  const exp = Date.now() + EMBED_GRANT_TTL_MS;
  const auth = await buildAuthFromVerified(env, {
    orgId: member.orgId,
    principalId: member.userId,
    principalType: "user",
    issuer: member.issuer,
    scopes: ["*"],
    claims: member.claims,
  });
  const payload: EmbedGrantPayload = { v: 2, origin, auth, exp };
  return {
    grant: await sealJson(env, "embed-grant", payload),
    expiresIn: EMBED_GRANT_TTL_MS / 1000,
    uid: member.userId,
  };
}

/**
 * The viewer an embed's credential stands for in one database, as of now. Rejects with
 * `UNAUTHENTICATED` / `TOKEN_EXPIRED` when a new grant is needed, and with `FORBIDDEN_SCOPE` /
 * `ORG_MISMATCH` when one would not help.
 */
export async function resolveEmbedAuth(
  env: Env,
  credential: string,
  scope: { orgId: string; databaseId: string },
): Promise<AuthContext> {
  const refused = (message: string) =>
    new FlamingoError("UNAUTHENTICATED", message, { hint: "Reload the page in the app that shows it." });
  const parsed = parseEmbedCredential(credential);
  const payload = parsed && (await unsealJson<EmbedGrantPayload>(env, "embed-grant", parsed.grant));
  if (!payload || payload.v !== 2 || !payload.auth.uid) throw refused("This page's access is not valid.");
  if (payload.exp <= Date.now()) throw new FlamingoError("TOKEN_EXPIRED", "This page's access has run out.");
  if (payload.origin !== parseEmbedOrigin(parsed.origin)) throw refused("This access was given to another app.");
  if (payload.auth.orgId !== scope.orgId) {
    throw new FlamingoError("ORG_MISMATCH", "This access is for another organization's pages.");
  }
  return currentSiteAuth(env, { ...payload.auth, expiresAt: payload.exp }, scope.databaseId);
}
