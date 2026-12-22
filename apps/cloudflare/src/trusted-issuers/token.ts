import { doNames, FLAMINGO_MCP_SCOPES } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import type { OAuthTokenResponse } from "../dos/org-oauth/types.ts";
import { TOKEN_ASSERTION_PATH, verifyAssertion } from "./assertion.ts";
import { provisionMember } from "./provision.ts";

/** RFC 7523: an access token for an assertion about its user. */
export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const TOKEN_TTL_SECONDS = 15 * 60;

/** An access token for `/mcp`, as the user `assertion` vouches for. There is no refresh token: the next assertion is one. */
export async function tokenForAssertion(env: Env, assertion: unknown, primaryOrigin: string): Promise<OAuthTokenResponse> {
  const member = await verifyAssertion(env, assertion, `${primaryOrigin}${TOKEN_ASSERTION_PATH}`);
  await provisionMember(env, member, primaryOrigin);
  return env.ORG_DO.getByName(doNames.org(member.orgId)).issueUserOAuthToken({
    userId: member.userId,
    scopes: [...FLAMINGO_MCP_SCOPES],
    ttlSeconds: TOKEN_TTL_SECONDS,
    vouched: { issuer: member.issuer, claims: member.claims },
  });
}
