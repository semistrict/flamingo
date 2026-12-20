import { doNames, FlamingoError, type AuthContext } from "@flamingo/protocol";
import { denied } from "../connections.ts";
import { apiBinding, type ApiOAuthClient, type ApiOAuthStart, type ApiTokens } from "../page-apis.ts";
import { accountOwner, canUsePersonalConnection } from "../shared-api.ts";
import { assertInvokeAllowedSync, connectionPrincipalSync, consumerFor } from "./auth-resolution.ts";
import type { DatabaseApisRuntimeDependencies } from "./types.ts";

/** Start connecting an OAuth API: where to send the viewer, and whose connection it becomes. */
export async function apiOAuthStart(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
  apiId: string,
): Promise<ApiOAuthStart> {
  deps.assertOrg(auth);
  const hydrated = deps.hydrateAuth(auth);
  const installed = deps.pageApis.getSync(apiId);
  assertInvokeAllowedSync(deps, hydrated, installed);
  return deps.pageApis.oauthStart(installed, connectionPrincipalSync(deps, hydrated, installed, true));
}

/** The OAuth client (with its secret) for exchanging a code for `principal`'s connection. */
export async function apiOAuthClient(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
  apiId: string,
  principal: string,
): Promise<ApiOAuthClient> {
  deps.assertOrg(auth);
  const hydrated = deps.hydrateAuth(auth);
  const installed = deps.pageApis.getSync(apiId);
  assertInvokeAllowedSync(deps, hydrated, installed);
  if (connectionPrincipalSync(deps, hydrated, installed, true) !== principal) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `This sign-in was started for a different account of outside API '${apiId}'.`,
    );
  }
  return deps.pageApis.oauthClient(installed, principal);
}

/**
 * Store a connection after the OAuth callback. `binding` is the API's binding the sign-in was
 * authorized for: tokens are encrypted first, then (synchronously, so no edit can interleave)
 * checked against the current installation and written.
 */
export async function storeApiConnection(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
  apiId: string,
  principal: string,
  tokens: ApiTokens,
  binding: string,
): Promise<void> {
  deps.assertOrg(auth);
  const sealed = await deps.pageApis.sealConnection(apiId, principal, tokens);
  const hydrated = deps.hydrateAuth(auth);
  const installed = deps.pageApis.getSync(apiId);
  assertInvokeAllowedSync(deps, hydrated, installed);
  if (connectionPrincipalSync(deps, hydrated, installed, true) !== principal) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Cannot store a connection of outside API '${apiId}' for another account.`,
    );
  }
  if (binding !== apiBinding(installed.api)) {
    throw new FlamingoError(
      "UNAUTHENTICATED",
      `Outside API '${apiId}' changed while you were signing in. Connect it again.`,
    );
  }
  deps.pageApis.writeConnectionSync(apiId, principal, sealed);
}

export async function disconnectApi(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
  apiId: string,
): Promise<{ disconnected: true; apiId: string }> {
  deps.assertOrg(auth);
  const hydrated = deps.hydrateAuth(auth);
  const installed = deps.pageApis.getSync(apiId);
  if (installed.api.auth.type === "connection") {
    if (!hydrated.personalSession) denied("Use a signed-in personal session to disconnect this API.");
    const consumer = consumerFor(deps, installed);
    const member = accountOwner(deps.env, hydrated);
    const org = deps.env.ORG_DO.getByName(doNames.org(hydrated.orgId));
    const [orgGrant, revokedPersonal] = await Promise.all([
      org.resolveConnection(consumer, hydrated),
      canUsePersonalConnection(hydrated)
        ? member
            .revokePersonalConnectionGrant(installed.api.auth.name, consumer.db, consumer.alias)
            .catch(() => false)
        : Promise.resolve(false),
    ]);
    if (revokedPersonal) {
      return { disconnected: true, apiId };
    }
    if (orgGrant) {
      await member.disconnectAccount(orgGrant.name, orgGrant.key);
    } else {
      denied();
    }
  } else {
    deps.pageApis.deleteConnectionSync(apiId, connectionPrincipalSync(deps, hydrated, installed, true));
  }
  return { disconnected: true, apiId };
}
