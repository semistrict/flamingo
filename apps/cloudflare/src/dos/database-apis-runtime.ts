import type { ApiWebhook, AuthContext, SiteApi, SiteApiStatus } from "@flamingo/protocol";
import type { Consumer } from "./connections.ts";
import type { ApiOAuthClient, ApiOAuthStart, ApiTokens } from "./page-apis.ts";
import type { SharedApiCallPlan } from "./shared-api.ts";
import {
  connectionRequest,
  connectionRequests,
  inspectPageApi,
  viewerConnection,
} from "./apis/auth-resolution.ts";
import { listInstalledApis, listPageApis } from "./apis/listing.ts";
import {
  apiOAuthClient,
  apiOAuthStart,
  disconnectApi,
  storeApiConnection,
} from "./apis/oauth-flows.ts";
import { planApiCall } from "./apis/planning.ts";
import {
  createSecretRequest,
  fulfillSecretRequest,
  getSecretRequest,
  setApiSecret,
} from "./apis/secret-requests.ts";
import {
  createApisRuntimeState,
  type ApisRuntimeState,
  type DatabaseApisRuntimeDependencies,
  type DatabaseApisRuntimeMeta,
  type SecretRequestInfo,
} from "./apis/types.ts";

export type {
  DatabaseApisRuntimeDependencies,
  DatabaseApisRuntimeMeta,
  SecretRequestInfo,
} from "./apis/types.ts";

/**
 * Outside APIs (`flamingo:apis`) runtime authorization, OAuth connection lifecycle,
 * and human-entered one-time `$secret` requests sub-store for `DatabaseDO`.
 */
export class DatabaseApisRuntimeStore {
  private readonly state: ApisRuntimeState = createApisRuntimeState();

  constructor(private readonly deps: DatabaseApisRuntimeDependencies) {}

  async connectionRequests(auth: AuthContext, maintained: string[]): Promise<Consumer[]> {
    return connectionRequests(this.deps, auth, maintained);
  }

  /** Internal grant review sees only a credential-free declaration. */
  async connectionRequest(alias: string, orgId: string): Promise<Consumer> {
    return connectionRequest(this.deps, alias, orgId);
  }

  async viewerConnection(auth: AuthContext, alias: string): Promise<Consumer | null> {
    return viewerConnection(this.deps, auth, alias);
  }

  /** Inspect one installed API that this caller is authorized to invoke. */
  async inspectPageApi(
    auth: AuthContext,
    apiId: string,
  ): Promise<{
    id: string;
    api: SiteApi;
    status: Omit<SiteApiStatus, "connectUrl">;
    consumer: Consumer | null;
  }> {
    return inspectPageApi(this.deps, auth, apiId);
  }

  /** Installed API declarations visible to this caller (masked secret hints). */
  async listInstalledApis(
    auth: AuthContext,
  ): Promise<Array<{ id: string; path: string; data: Record<string, unknown>; updatedAt: string }>> {
    return listInstalledApis(this.deps, auth);
  }

  /** APIs this caller may invoke, with OAuth connection status. */
  async listPageApis(auth: AuthContext): Promise<Array<Omit<SiteApiStatus, "connectUrl">>> {
    return listPageApis(this.deps, auth);
  }

  /** Authorize a request to an installed API and say how to send it (credentials included). */
  async planApiCall(
    auth: AuthContext,
    input: { host: string; path: string; method: string; api?: string; forceRefresh?: boolean },
  ): Promise<SharedApiCallPlan> {
    return planApiCall(this.deps, this.state, auth, input);
  }

  /** Start connecting an OAuth API: where to send the viewer, and whose connection it becomes. */
  async apiOAuthStart(auth: AuthContext, apiId: string): Promise<ApiOAuthStart> {
    return apiOAuthStart(this.deps, auth, apiId);
  }

  /** The OAuth client (with its secret) for exchanging a code for `principal`'s connection. */
  async apiOAuthClient(auth: AuthContext, apiId: string, principal: string): Promise<ApiOAuthClient> {
    return apiOAuthClient(this.deps, auth, apiId, principal);
  }

  /** Store a connection after the OAuth callback. */
  async storeApiConnection(
    auth: AuthContext,
    apiId: string,
    principal: string,
    tokens: ApiTokens,
    binding: string,
  ): Promise<void> {
    return storeApiConnection(this.deps, auth, apiId, principal, tokens, binding);
  }

  async disconnectApi(auth: AuthContext, apiId: string): Promise<{ disconnected: true; apiId: string }> {
    return disconnectApi(this.deps, auth, apiId);
  }

  /** Ask a person to type a `$secret` value into a document field through a one-time page. */
  async createSecretRequest(
    auth: AuthContext,
    input: { path: string; field: string; label?: string },
  ): Promise<SecretRequestInfo> {
    return createSecretRequest(this.deps, auth, input);
  }

  async getSecretRequest(auth: AuthContext, id: string): Promise<SecretRequestInfo> {
    return getSecretRequest(this.deps, auth, id);
  }

  async fulfillSecretRequest(auth: AuthContext, id: string, value: string): Promise<SecretRequestInfo> {
    return fulfillSecretRequest(this.deps, auth, id, value);
  }

  /** An API's webhook, to check a request against (only the Worker's webhook route asks, for nobody). */
  async webhook(apiId: string): Promise<{ webhook: ApiWebhook; secret: string | null } | null> {
    this.deps.getMetaOrThrow();
    return this.deps.pageApis.webhook(apiId);
  }

  async setApiSecret(
    auth: AuthContext,
    apiId: string,
    field: string,
    value: string,
  ): Promise<{ path: string; field: string; hint: string }> {
    return setApiSecret(this.deps, auth, apiId, field, value);
  }
}
