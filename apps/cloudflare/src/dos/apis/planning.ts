import { FlamingoError, matchApiPath, RESERVED_APIS_COLLECTION, type AuthContext } from "@flamingo/protocol";
import { refreshTokens } from "../../oauth-tokens.ts";
import { denied } from "../connections.ts";
import { notConnected, type ApiCallPlan, type ApiCallStep, type InstalledApi } from "../page-apis.ts";
import { sharedApi, type SharedApiCallPlan } from "../shared-api.ts";
import { assertInvokeAllowedSync, consumerFor } from "./auth-resolution.ts";
import type { ApisRuntimeState, DatabaseApisRuntimeDependencies } from "./types.ts";

function bearerPlan(apiId: string, accessToken: string): ApiCallPlan {
  return {
    apiId,
    headers: { Authorization: `Bearer ${accessToken}` },
    query: {},
    secretValues: [accessToken],
    hasSecretQuery: false,
  };
}

/** The installed API serving `input.host`, if the caller may send this request to it. */
function authorizeApiCallSync(
  deps: DatabaseApisRuntimeDependencies,
  hydrated: AuthContext,
  input: { host: string; path: string; method: string; api?: string },
): InstalledApi {
  const installed =
    input.api === undefined ? deps.pageApis.findByHostSync(input.host) : deps.pageApis.getSync(input.api);
  if (installed && !installed.api.hosts.includes(input.host)) denied("The selected API does not serve this host.");
  if (!installed) {
    throw new FlamingoError("NOT_FOUND", `No outside API is installed for host '${input.host}'.`, {
      details: { host: input.host },
      hint: `A database owner can install one in ${RESERVED_APIS_COLLECTION} (MCP: apis_manage({ action: 'install' })).`,
    });
  }
  if (!(installed.api.methods as readonly string[]).includes(input.method)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Outside API '${installed.id}' does not allow ${input.method} requests (allowed: ${installed.api.methods.join(", ")}).`,
    );
  }
  if (!installed.api.paths.some((pattern) => matchApiPath(pattern, input.path))) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Outside API '${installed.id}' does not allow path '${input.path}' (allowed paths: ${installed.api.paths.join(", ")}).`,
    );
  }
  assertInvokeAllowedSync(deps, hydrated, installed);
  return installed;
}

/**
 * Refresh an OAuth connection, once at a time per connection: concurrent calls share the
 * refresh (providers may accept each refresh token only once). The result is stored and used
 * only if the connection is still the one refreshed; otherwise `null` (a disconnect throws):
 * the caller re-plans against the current installation, never reusing this plan's destination.
 */
function refreshApiConnection(
  deps: DatabaseApisRuntimeDependencies,
  state: ApisRuntimeState,
  step: Extract<ApiCallStep, { kind: "refresh" }>,
): Promise<ApiCallPlan | null> {
  const key = `${step.apiId}\u0000${step.principal}\u0000${step.revision}`;
  let pending = state.apiRefreshes.get(key);
  if (!pending) {
    pending = (async () => {
      const tokens = await refreshTokens(step.client, step.refreshToken);
      const sealed = await deps.pageApis.sealConnection(step.apiId, step.principal, tokens);
      const row = deps.pageApis.connectionRowSync(step.apiId, step.principal);
      if (row?.ct === step.revision) {
        deps.pageApis.writeConnectionSync(step.apiId, step.principal, sealed);
        return bearerPlan(step.apiId, tokens.accessToken);
      }
      if (!row) throw notConnected(step.apiId);
      return null;
    })().finally(() => state.apiRefreshes.delete(key));
    state.apiRefreshes.set(key, pending);
  }
  return pending;
}

/** Authorize a request to an installed API and say how to send it (credentials included). */
export async function planApiCall(
  deps: DatabaseApisRuntimeDependencies,
  state: ApisRuntimeState,
  auth: AuthContext,
  input: { host: string; path: string; method: string; api?: string; forceRefresh?: boolean },
): Promise<SharedApiCallPlan> {
  const meta = deps.assertOrg(auth);
  const hydrated = deps.hydrateAuth(auth);
  await deps.ensureQuota(meta, 1);
  for (let attempt = 0; ; attempt++) {
    // Authorize against the installation as it is now (again after a lost refresh race).
    const installed = authorizeApiCallSync(deps, hydrated, input);
    if (attempt === 0 && !input.forceRefresh) deps.chargeUsageSync(hydrated, "api.call", 1);
    if (installed.api.auth.type === "connection") {
      const consumer = consumerFor(deps, installed);
      const connection = await sharedApi(deps.env, hydrated, consumer);
      const plan = await connection.plan({
        ...(input.forceRefresh ? { forceRefresh: true } : {}),
      });
      const current = authorizeApiCallSync(deps, deps.hydrateAuth(auth), input);
      if (current.id !== consumer.alias || deps.pageApis.generation(current.id) !== consumer.generation) denied();
      return plan;
    }
    const step = await deps.pageApis.planCall(installed, hydrated);
    if (step.kind === "send") {
      return {
        apiId: step.apiId,
        headers: step.headers,
        query: step.query,
        ...(step.secretValues ? { secretValues: step.secretValues } : {}),
        ...(step.hasSecretQuery !== undefined ? { hasSecretQuery: step.hasSecretQuery } : {}),
      };
    }
    const refreshed = await refreshApiConnection(deps, state, step);
    if (refreshed) return refreshed;
    if (attempt >= 1) {
      throw new FlamingoError("API_NOT_CONNECTED", `Outside API '${step.apiId}' keeps changing; retry.`, {
        retryable: true,
        details: { apiId: step.apiId },
      });
    }
  }
}
