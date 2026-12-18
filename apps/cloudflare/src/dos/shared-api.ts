import {
  checkGrantedResourceAccess, doNames, findProviderById, FlamingoError, matchProviderByHosts, resolveOAuthConfig,
  type AllowedOperationRule, type AuthContext, type AwsOidcServiceId, type CustomResourceType, type GrantedResource,
  type PageApiStatus, type ProviderId, type ProviderRequest,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import {
  checkConsumer, denied, encodeBasicSecret, isAwsOidc, isClientCredentials, isUserOAuth,
  parseHeadersSecret, personalUser, type Consumer, type Registration,
} from "./connections.ts";
import type { ApiCallPlan, ApiOAuthClient } from "./page-apis.ts";

export interface AwsSigV4Plan {
  region: string;
  services: AwsOidcServiceId[];
  credentials: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
  };
}

export type SharedApiCallPlan = ApiCallPlan & {
  awsSigV4?: AwsSigV4Plan;
  /** True when the plan uses a cached OAuth 2.0 `client_credentials` token (retryable once on 401). */
  clientCredentials?: boolean;
  /** Optional RPC operation allowlists (e.g. AWS X-Amz-Target / Action=). */
  allowedOperations?: AllowedOperationRule[];
  /** Matched provider catalog ID when known. */
  provider?: ProviderId;
  /** Effective sub-account resources narrowing this call. */
  resources?: GrantedResource[];
  /** Custom resource types declared on the installed API (`flamingo:apis.resourceTypes`). */
  customResourceTypes?: CustomResourceType[];
  /** True when `sharedApi.plan()` already enforced `resources` for the target host/pathname. */
  resourcesChecked?: boolean;
};

export function accountOwner(env: Env, auth: AuthContext) {
  return env.MEMBER_DO.getByName(doNames.member(auth.orgId, personalUser(auth)));
}

export function providerFor(registration: Registration) {
  if (registration.kind === "aws_oidc") return findProviderById("aws");
  if (registration.preset && registration.preset !== "custom") return findProviderById(registration.preset);
  // A custom OAuth client may only send its token to its own origin.
  if (registration.kind === "oauth2") return undefined;
  return matchProviderByHosts(registration.hosts ?? [registration.host]);
}

export function oauthSettings(registration: Registration) {
  if (registration.kind !== "oauth2") denied("This connection does not use OAuth.");
  return { ...resolveOAuthConfig(registration), clientId: registration.clientId };
}

/** Pick the trusted host-pinned probe for a connection (serviceProbe for API tokens, probe for OAuth, or custom probePath). */
export function resolveConnectionProbe(registration: Registration): ProviderRequest | undefined {
  if (registration.kind === "aws_oidc") return undefined;
  const provider = providerFor(registration);
  const customProbe = registration.probePath
    ? { url: "https://" + registration.host + registration.probePath, method: "GET" as const }
    : undefined;
  if (registration.kind === "oauth2") {
    return provider?.probe ?? customProbe;
  }
  return provider?.serviceProbe ?? provider?.probe ?? customProbe;
}

/** Use the same credential placement for a maintainer's probe and a granted call. */
export function credentialFields(registration: Registration, secret: string) {
  const provider = providerFor(registration);
  const headers: Record<string, string> = { ...provider?.defaultHeaders, ...registration.defaultHeaders };
  const query: Record<string, string> = {};
  switch (registration.kind) {
    case "aws_oidc":
      break;
    case "oauth2":
      headers.Authorization = "Bearer " + secret;
      break;
    case "bearer":
      headers.Authorization = secret.startsWith("Bearer ") ? secret : "Bearer " + secret;
      break;
    case "basic":
      headers.Authorization = "Basic " + encodeBasicSecret(secret);
      break;
    case "headers":
      Object.assign(headers, parseHeadersSecret(registration.fields, secret));
      break;
    case "header": {
      const prefix = registration.valuePrefix ?? (registration.preset ? provider?.service?.valuePrefix : undefined);
      headers[registration.field] = prefix && !secret.startsWith(prefix) ? prefix + secret : secret;
      break;
    }
    case "query": {
      const prefix = registration.valuePrefix;
      query[registration.field] = prefix && !secret.startsWith(prefix) ? prefix + secret : secret;
      break;
    }
  }
  return { headers, query };
}

/** Always send probes to the trusted descriptor, never to a URL supplied by a caller. */
export async function probeProvider(request: ProviderRequest, registration: Registration, secret: string) {
  const { headers, query } = credentialFields(registration, secret);
  const url = new URL(request.url);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  if (request.body) headers["Content-Type"] = "application/json";
  const response = await fetch(url, {
    headers, method: request.method, redirect: "manual", body: request.body ? JSON.stringify(request.body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json<Record<string, unknown>>().catch(() => null);
  const ok = response.ok && data?.ok !== false && data?.success !== false && !(Array.isArray(data?.errors) && data.errors.length);
  return { ok, status: response.status, data };
}

export async function sharedApi(env: Env, auth: AuthContext, consumer: Consumer) {
  const org = env.ORG_DO.getByName(doNames.org(auth.orgId));
  const grant = await org.resolveConnection(consumer, auth);
  const requested = consumer.api.auth;
  if (!grant || requested.type !== "connection") denied();
  const { name, key, revision, registration, instance, resources } = grant;
  checkConsumer(name, registration, consumer);
  const provider = providerFor(registration) ?? matchProviderByHosts(consumer.api.hosts);
  const userOAuth = isUserOAuth(registration);
  const clientCreds = isClientCredentials(registration);
  const settings = userOAuth ? oauthSettings(registration) : null;
  const account = {
    app: name, grant: key, instance, scopes: requested.scopes,
    scopesHandledByProvider: settings?.scopesHandledByProvider, scopeImplications: settings?.scopeImplications,
  };
  const binding = JSON.stringify([key, revision, consumer.generation]);
  const credential = () => org.connectionCredential(consumer, auth, key, revision);
  const client = async (): Promise<ApiOAuthClient> => {
    if (!settings) denied();
    return { ...settings, apiId: consumer.alias, principal: personalUser(auth), binding, clientSecret: await credential() };
  };
  return {
    account, binding, client, kind: registration.kind, registration, maintainers: grant.maintainers,
    provider: provider?.id ?? null,
    resources,
    async status(): Promise<Pick<PageApiStatus, "auth" | "tokens" | "connected">> {
      if (!settings) return { auth: "headers", tokens: null, connected: null };
      const { connected } = await accountOwner(env, auth).accountStatus(account);
      return { auth: "oauth2", tokens: "viewer", connected };
    },
    start() {
      if (!settings) denied();
      return {
        ...settings, apiId: consumer.alias, principal: personalUser(auth), binding,
        scopes: settings.scopesHandledByProvider ? [] : [...new Set([...requested.scopes, ...(settings.extraIdentityScopes ?? [])])],
      };
    },
    async plan(opts?: { forceRefresh?: boolean; host?: string; pathname?: string }): Promise<SharedApiCallPlan> {
      const customResourceTypes = consumer.api.resourceTypes;
      let resourcesChecked = false;
      if (opts?.host && opts?.pathname && resources.length > 0) {
        const resourceCheck = checkGrantedResourceAccess({
          providerId: provider?.id ?? null,
          resources,
          host: opts.host,
          pathname: opts.pathname,
          ...(customResourceTypes?.length ? { customResourceTypes } : {}),
        });
        if (!resourceCheck.ok) {
          throw new FlamingoError("FORBIDDEN_SCOPE", resourceCheck.reason, {
            hint: resourceCheck.hint,
            details: { provider: provider?.id ?? null, host: opts.host, pathname: opts.pathname },
          });
        }
        resourcesChecked = true;
      }
      const allowedOperations = requested.allowedOperations;
      const resourceMeta = {
        ...(provider ? { provider: provider.id } : {}),
        ...(resources.length ? { resources } : {}),
        ...(customResourceTypes?.length ? { customResourceTypes } : {}),
        ...(resourcesChecked ? { resourcesChecked: true } : {}),
      };
      if (isAwsOidc(registration)) {
        const creds = await org.connectionAwsCredentials(consumer, auth, key, revision);
        const { headers } = credentialFields(registration, "");
        return {
          apiId: consumer.alias,
          shared: true,
          tools: requested.tools,
          ...(allowedOperations?.length ? { allowedOperations } : {}),
          ...resourceMeta,
          query: {},
          headers,
          awsSigV4: {
            region: registration.region,
            services: registration.services,
            credentials: {
              accessKeyId: creds.accessKeyId,
              secretAccessKey: creds.secretAccessKey,
              sessionToken: creds.sessionToken,
            },
          },
        };
      }
      const secret = settings
        ? await accountOwner(env, auth).accountAccess(account, await client())
        : clientCreds
          ? await org.connectionClientToken(consumer, auth, key, revision, requested.scopes, opts?.forceRefresh)
          : await credential();
      if (settings && (await org.resolveConnection(consumer, auth))?.revision !== revision) denied();
      const { headers, query } = credentialFields(registration, secret);
      return {
        apiId: consumer.alias,
        shared: true,
        tools: requested.tools,
        ...(allowedOperations?.length ? { allowedOperations } : {}),
        ...(clientCreds ? { clientCredentials: true } : {}),
        ...resourceMeta,
        query,
        headers,
      };
    },
  };
}
