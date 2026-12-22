import type { OidcProviderConfig } from "@flamingo/protocol";
import {
  issueApiKey,
  listAgentSummariesSync,
  registerAgent,
  verifyApiKey,
} from "./org-oauth/agents-keys.ts";
import {
  createAuthorizationCode,
  exchangeAuthorizationCode,
} from "./org-oauth/auth-codes.ts";
import {
  addOidcProvider,
  getOAuthClientPublicInfoSync,
  getOidcProviders,
  listOidcProviderSummariesSync,
  migrateTenantScopesSync,
  pruneExpiredSync,
  registerOAuthClient,
  type OAuthClientPublicInfo,
} from "./org-oauth/clients.ts";
import {
  exchangeAgentClientCredentials,
  issueUserOAuthToken,
  verifyOAuthToken,
} from "./org-oauth/tokens.ts";
import type {
  AgentSummary,
  CreateAuthorizationCodeInput,
  ExchangeAgentClientCredentialsInput,
  ExchangeAuthorizationCodeInput,
  IssueApiKeyInput,
  IssueUserOAuthTokenInput,
  OAuthTokenResponse,
  OrgOAuthDependencies,
  RegisterAgentInput,
  RegisterAgentResult,
  RegisterOAuthClientInput,
  RegisterOAuthClientResult,
  VerifiedCredential,
} from "./org-oauth/types.ts";

export {
  OAUTH_COLUMN_MIGRATIONS,
  OAUTH_TABLES_SQL,
  type IssueUserOAuthTokenInput,
  type OrgOAuthDependencies,
  type VerifiedCredential,
} from "./org-oauth/types.ts";

/**
 * Org-local Agent Registration, API Keys, OAuth 2.1 Clients / Auth Codes / Tokens,
 * and OIDC Providers store (`_agents`, `_api_keys`, `_oauth_clients`, `_oauth_auth_codes`,
 * `_oauth_tokens`, `_oidc_providers`).
 */
export class OrgOAuthStore {
  constructor(private readonly deps: OrgOAuthDependencies) {}

  /** Normalize tenant-era scope names in credential and OAuth client tables during migration. */
  migrateTenantScopesSync(): void {
    migrateTenantScopesSync(this.deps);
  }

  /** Prune expired OAuth tokens and single-use PKCE authorization codes. */
  pruneExpiredSync(now: number): void {
    pruneExpiredSync(this.deps, now);
  }

  listAgentSummariesSync(): AgentSummary[] {
    return listAgentSummariesSync(this.deps);
  }

  listOidcProviderSummariesSync(): Array<{ id: string; issuer: string }> {
    return listOidcProviderSummariesSync(this.deps);
  }

  async registerAgent(input: RegisterAgentInput): Promise<RegisterAgentResult> {
    return registerAgent(this.deps, input);
  }

  async issueApiKey(input: IssueApiKeyInput): Promise<{ keyId: string; apiKey: string }> {
    return issueApiKey(this.deps, input);
  }

  async verifyApiKey(keyId: string, secret: string): Promise<VerifiedCredential | null> {
    return verifyApiKey(this.deps, keyId, secret);
  }

  /**
   * OAuth 2.1 Client Credentials token exchange for registered Agents (and M2M MCP clients).
   * Returns an org-prefixed opaque OAuth 2.1 bearer token (`flgo_<orgId>_<secret>`)
   * so the Edge Worker routes verification directly to this OrgDO with zero global lookup DO.
   */
  async exchangeAgentClientCredentials(
    input: ExchangeAgentClientCredentialsInput,
  ): Promise<OAuthTokenResponse> {
    return exchangeAgentClientCredentials(this.deps, input);
  }

  /** Issue an OAuth 2.1 access token for an authenticated human user (interactive MCP PKCE flow). */
  async issueUserOAuthToken(input: IssueUserOAuthTokenInput): Promise<OAuthTokenResponse> {
    return issueUserOAuthToken(this.deps, input);
  }

  /** RFC 7591 Dynamic Client Registration for interactive MCP OAuth 2.1 clients. */
  async registerOAuthClient(input: RegisterOAuthClientInput): Promise<RegisterOAuthClientResult> {
    return registerOAuthClient(this.deps, input);
  }

  /** Public OAuth client metadata for the consent page. */
  async getOAuthClientPublicInfo(clientId: string): Promise<OAuthClientPublicInfo | null> {
    return getOAuthClientPublicInfoSync(this.deps, clientId);
  }

  /** Issue a single-use OAuth 2.1 Authorization Code bound to an S256 PKCE code_challenge. */
  async createAuthorizationCode(
    input: CreateAuthorizationCodeInput,
  ): Promise<{ code: string; expiresIn: number }> {
    return createAuthorizationCode(this.deps, input);
  }

  /** Exchange a single-use PKCE S256 authorization code for an OAuth 2.1 bearer token. */
  async exchangeAuthorizationCode(
    input: ExchangeAuthorizationCodeInput,
  ): Promise<OAuthTokenResponse> {
    return exchangeAuthorizationCode(this.deps, input);
  }

  async verifyOAuthToken(token: string): Promise<VerifiedCredential | null> {
    return verifyOAuthToken(this.deps, token);
  }

  async addOidcProvider(config: OidcProviderConfig): Promise<OidcProviderConfig> {
    return addOidcProvider(this.deps, config);
  }

  async getOidcProviders(): Promise<OidcProviderConfig[]> {
    return getOidcProviders(this.deps);
  }
}
