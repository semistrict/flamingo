import { doNames } from "@flamingo/protocol";
import { isBouncerConfigured } from "../bouncer/client.ts";
import type { BrowserSession } from "../bouncer/types.ts";
import type { Env } from "../env.ts";
import { BouncerSignInProvider } from "./bouncer-provider.ts";
import { parseOidcConfig } from "./oidc-config.ts";
import { OidcSignInProvider } from "./oidc-provider.ts";
import type {
  PublicSignInInfo,
  ReadSessionOptions,
  SignInCapabilities,
  SignInEnvOverrides,
  SignInProvider,
  SignInProviderId,
} from "./types.ts";

export {
  SignInSessionError,
  type PublicSignInInfo,
  type ReadSessionOptions,
  type SignInCapabilities,
  type SignInEnvOverrides,
  type SignInProvider,
  type SignInProviderId,
  type VerifiedIdentity,
  type VerifyAccessTokenOptions,
} from "./types.ts";
export { clearOidcDiscoveryCache } from "./oidc-discovery.ts";
export { claimUniqueOrgSlug, clearOidcProvisionCache, provisionOidcIdentity } from "./provision.ts";

const NONE_CAPABILITIES: SignInCapabilities = {
  manageOrgs: false,
  manageClients: false,
  temporaryAccounts: false,
  impersonation: false,
};

class NoSignInProvider implements SignInProvider {
  readonly id = "none" as const;
  readonly name = "Sign-in";
  readonly issuer = "";
  readonly configured = false;
  readonly capabilities: SignInCapabilities = NONE_CAPABILITIES;

  hasSessionCookie(): boolean {
    return false;
  }

  async handleRequest(): Promise<Response | null> {
    return null;
  }

  async readSession(request: Request, env: Env): Promise<BrowserSession> {
    if (env.EMULATOR?.readSession) {
      return env.EMULATOR.readSession(request);
    }
    return { session: null, setCookie: [], sessionMismatch: false, impersonationEnded: false };
  }

  async verifyAccessToken(): Promise<null> {
    return null;
  }

  async resolveOrgSlug(slug: string, _primaryOrigin: string, env: Env): Promise<string | null> {
    return env.USER_DO.getByName(doNames.orgSlug(slug)).resolveOrgSlug();
  }
}

const NO_SIGN_IN = new NoSignInProvider();

/** Resolve the configured sign-in provider kind from environment variables. */
export function resolveSignInProviderId(env: Env): SignInProviderId {
  const explicit = env.SIGN_IN_PROVIDER?.trim().toLowerCase();
  if (explicit === "oidc") return "oidc";
  if (explicit === "bouncer") return "bouncer";
  if (explicit === "none") return "none";

  // Auto-detect when SIGN_IN_PROVIDER is unset:
  // If OIDC_ISSUER is set without BOUNCER_ORIGIN_SEED, pick OIDC; otherwise Bouncer.
  if (env.OIDC_ISSUER?.trim() && !isBouncerConfigured(env)) {
    return "oidc";
  }
  return "bouncer";
}

/** Return the active {@link SignInProvider} for `env`. */
export function getSignInProvider(env: Env): SignInProvider {
  const id = resolveSignInProviderId(env);
  if (id === "none") return NO_SIGN_IN;
  if (id === "oidc") {
    const config = parseOidcConfig(env);
    return config ? new OidcSignInProvider(config) : NO_SIGN_IN;
  }
  return new BouncerSignInProvider(env);
}

/** Serializable provider metadata for Console loaders and UI components. */
export function getPublicSignInInfo(env: Env): PublicSignInInfo {
  const provider = getSignInProvider(env);
  return {
    id: provider.id,
    name: provider.name,
    issuer: provider.issuer,
    configured: provider.configured,
    capabilities: provider.capabilities,
  };
}

export function isSignInConfigured(env: Env): boolean {
  return getSignInProvider(env).configured;
}

export function getSignInIssuerUrl(env: Env): string {
  return getSignInProvider(env).issuer;
}

export function handleSignInRequest(request: Request, env: Env): Promise<Response | null> {
  return getSignInProvider(env).handleRequest(request, env);
}

export function readSignInSession(
  request: Request,
  env: Env,
  options: ReadSessionOptions,
): Promise<BrowserSession> {
  return getSignInProvider(env).readSession(request, env, options);
}

/**
 * Extract the narrow serializable OIDC / sign-in fields from `env` so `OrgDO` can honor
 * per-request test environments when revalidating device login grants.
 */
export function extractSignInEnvOverrides(env: Env): SignInEnvOverrides | undefined {
  if (!env.SIGN_IN_PROVIDER && !env.OIDC_ISSUER) return undefined;
  return {
    ...(env.SIGN_IN_PROVIDER !== undefined ? { SIGN_IN_PROVIDER: env.SIGN_IN_PROVIDER } : {}),
    ...(env.OIDC_NAME !== undefined ? { OIDC_NAME: env.OIDC_NAME } : {}),
    ...(env.OIDC_ISSUER !== undefined ? { OIDC_ISSUER: env.OIDC_ISSUER } : {}),
    ...(env.OIDC_CLIENT_ID !== undefined ? { OIDC_CLIENT_ID: env.OIDC_CLIENT_ID } : {}),
    ...(env.OIDC_CLIENT_SECRET !== undefined ? { OIDC_CLIENT_SECRET: env.OIDC_CLIENT_SECRET } : {}),
    ...(env.OIDC_SCOPES !== undefined ? { OIDC_SCOPES: env.OIDC_SCOPES } : {}),
    ...(env.OIDC_ALLOWED_ORGS !== undefined ? { OIDC_ALLOWED_ORGS: env.OIDC_ALLOWED_ORGS } : {}),
    ...(env.OIDC_MCP_CLIENT_IDS !== undefined ? { OIDC_MCP_CLIENT_IDS: env.OIDC_MCP_CLIENT_IDS } : {}),
    ...(env.OIDC_CLI_CLIENT_ID !== undefined ? { OIDC_CLI_CLIENT_ID: env.OIDC_CLI_CLIENT_ID } : {}),
    ...(env.OIDC_MCP_SCOPES !== undefined ? { OIDC_MCP_SCOPES: env.OIDC_MCP_SCOPES } : {}),
    ...(env.OIDC_CLAIMS !== undefined ? { OIDC_CLAIMS: env.OIDC_CLAIMS } : {}),
    ...(env.OIDC_DEFAULT_ROLES !== undefined ? { OIDC_DEFAULT_ROLES: env.OIDC_DEFAULT_ROLES } : {}),
    ...(env.SESSION_SECRET !== undefined ? { SESSION_SECRET: env.SESSION_SECRET } : {}),
    ...(env.PUBLIC_ORIGIN !== undefined ? { PUBLIC_ORIGIN: env.PUBLIC_ORIGIN } : {}),
  };
}
