import {
  doNames, findProviderById, isAwsRegistration, matchProviderByHosts, resolveOAuthConfig,
  type AuthContext, type SiteApiStatus, type PersonalConnectionPlacement,
  type Provider, type ProviderId, type ProviderRequest,
} from "@flamingo/protocol";
import { getAtFieldPath, type AwsCredentials } from "@flamingo/core";
import type { Env } from "../env.ts";
import {
  checkConsumer, denied, encodeBasicSecret, isAwsOidc, isClientCredentials,
  isPersonalUserAuth, isUserOAuth, parseAwsAccessKey, parseHeadersSecret, personalUser,
  type Consumer, type Registration,
} from "./connections.ts";
import type { ApiCallPlan, ApiOAuthClient } from "./page-apis.ts";
import { hostsCover } from "./personal-connections.ts";

export interface AwsSigV4Plan {
  region: string;
  credentials: AwsCredentials;
}

export type SharedApiCallPlan = ApiCallPlan & {
  awsSigV4?: AwsSigV4Plan;
  /** True when the plan uses a cached OAuth 2.0 `client_credentials` token (retryable once on 401). */
  clientCredentials?: boolean;
};

export function accountOwner(env: Env, auth: AuthContext) {
  return env.MEMBER_DO.getByName(doNames.member(auth.orgId, personalUser(auth)));
}

/**
 * Strict actor guard for personal connections:
 * Only real signed-in non-guest organization members in an interactive browser session
 * (`auth.personalSession === true`).
 * Rejects headless bearer tokens, shared views, guests, temporary accounts, agents, actorAgents,
 * agent sessions, simulated roles (`asRoles`), stored bindings, and delegated `claims.act`.
 */
export function canUsePersonalConnection(auth: AuthContext): boolean {
  if (auth.personalSession !== true || auth.temporary) return false;
  if (auth.isGuest || auth.member?.isGuest || auth.member?.roles.includes("guest")) return false;
  const roles = auth.member?.roles;
  if (!roles || (!roles.includes("member") && !roles.includes("admin"))) return false;
  return isPersonalUserAuth(auth);
}

/** Build a synthetic service Registration so personal tokens reuse `credentialFields` and `probeProvider`. */
export function syntheticRegistrationForPersonalConnection(input: {
  preset: ProviderId | null;
  hosts: readonly string[];
  placement: PersonalConnectionPlacement;
}): Registration {
  const host = input.hosts[0]!;
  const base = {
    host,
    hosts: [...input.hosts],
    ...(input.preset && input.preset !== "custom" ? { preset: input.preset } : {}),
  };
  switch (input.placement.kind) {
    case "bearer":
      return { ...base, kind: "bearer" };
    case "basic":
      return { ...base, kind: "basic" };
    case "header":
      return {
        ...base,
        kind: "header",
        field: input.placement.field,
        ...(input.placement.valuePrefix !== undefined ? { valuePrefix: input.placement.valuePrefix } : {}),
      };
    case "query":
      return {
        ...base,
        kind: "query",
        field: input.placement.field,
        ...(input.placement.valuePrefix !== undefined ? { valuePrefix: input.placement.valuePrefix } : {}),
      };
  }
}

export interface PersonalProbeResult {
  probed: boolean;
  ok: boolean;
  status: number;
  latencyMs: number;
  label: string | null;
}

/** Run the trusted host-pinned provider probe for a personal token, extracting an account label if available. */
export async function probePersonalConnection(input: {
  preset: ProviderId | null;
  hosts: readonly string[];
  placement: PersonalConnectionPlacement;
  secret: string;
}): Promise<PersonalProbeResult> {
  const started = Date.now();
  const registration = syntheticRegistrationForPersonalConnection(input);
  const probe = resolveConnectionProbe(registration);
  if (!probe) {
    return { probed: false, ok: true, status: 0, latencyMs: 0, label: null };
  }
  const probeHost = new URL(probe.url).hostname.toLowerCase();
  if (!hostsCover(input.hosts, [probeHost])) {
    return { probed: false, ok: true, status: 0, latencyMs: 0, label: null };
  }
  const result = await probeProvider(probe, registration, input.secret).catch(() => null);
  const latencyMs = Date.now() - started;
  if (!result) {
    return { probed: true, ok: false, status: 0, latencyMs, label: null };
  }
  let label: string | null = null;
  if (result.ok && result.data) {
    const provider = providerFor(registration);
    const labelPath = provider?.oauth?.identity?.labelPath;
    if (labelPath) {
      const raw = getAtFieldPath(result.data, labelPath);
      if (typeof raw === "string" && raw.trim()) {
        const trimmed = raw.trim();
        label = provider?.id === "github" && !trimmed.startsWith("@") ? `@${trimmed}` : trimmed;
      }
    }
  }
  return { probed: true, ok: result.ok, status: result.status, latencyMs, label };
}

export function providerFor(registration: Registration) {
  if (isAwsRegistration(registration)) return findProviderById("aws");
  if (registration.preset && registration.preset !== "custom") return findProviderById(registration.preset);
  // A custom OAuth client may only send its token to its own origin.
  if (registration.kind === "oauth2") return undefined;
  return matchProviderByHosts(registration.hosts ?? [registration.host]);
}

/** Whether a connection signs its requests for AWS. No personal token can stand in for one that does. */
export function isAwsConnection(name: string, provider: Provider | undefined): boolean {
  return Boolean(provider?.aws || findProviderById(name.toLowerCase())?.aws);
}

export function oauthSettings(registration: Registration) {
  if (registration.kind !== "oauth2") denied("This connection does not use OAuth.");
  return { ...resolveOAuthConfig(registration), clientId: registration.clientId };
}

/** Pick the trusted host-pinned probe for a connection (serviceProbe for API tokens, probe for OAuth, or custom probePath). */
export function resolveConnectionProbe(registration: Registration): ProviderRequest | undefined {
  if (isAwsRegistration(registration)) return undefined;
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
  const secretValues: string[] = [];
  let hasSecretQuery = false;
  switch (registration.kind) {
    case "aws_oidc":
    case "aws_access_key":
      // Each request is signed as it is sent (`awsSigV4`).
      break;
    case "oauth2":
      headers.Authorization = "Bearer " + secret;
      secretValues.push(secret, headers.Authorization);
      break;
    case "bearer":
      headers.Authorization = secret.startsWith("Bearer ") ? secret : "Bearer " + secret;
      secretValues.push(secret, headers.Authorization);
      break;
    case "basic": {
      const encoded = encodeBasicSecret(secret);
      headers.Authorization = "Basic " + encoded;
      secretValues.push(secret, encoded, headers.Authorization);
      break;
    }
    case "headers": {
      const parsed = parseHeadersSecret(registration.fields, secret);
      Object.assign(headers, parsed);
      secretValues.push(...Object.values(parsed));
      break;
    }
    case "header": {
      const prefix = registration.valuePrefix ?? (registration.preset ? provider?.service?.valuePrefix : undefined);
      const formatted = prefix && !secret.startsWith(prefix) ? prefix + secret : secret;
      headers[registration.field] = formatted;
      secretValues.push(secret, formatted);
      break;
    }
    case "query": {
      const prefix = registration.valuePrefix;
      const formatted = prefix && !secret.startsWith(prefix) ? prefix + secret : secret;
      query[registration.field] = formatted;
      secretValues.push(secret, formatted);
      hasSecretQuery = true;
      break;
    }
  }
  return { headers, query, secretValues, hasSecretQuery };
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
  const requested = consumer.api.auth;
  if (requested.type !== "connection") denied();
  const org = env.ORG_DO.getByName(doNames.org(auth.orgId));
  const eligiblePersonal = canUsePersonalConnection(auth) && Boolean(auth.uid);
  const [grant, personal] = await Promise.all([
    org.resolveConnection(consumer, auth),
    eligiblePersonal
      ? accountOwner(env, auth)
          .resolvePersonalConnectionCredential({
            name: requested.name,
            databaseId: consumer.db,
            apiAlias: consumer.alias,
            hosts: consumer.api.hosts,
          })
          .catch(() => null)
      : Promise.resolve(null),
  ]);
  if (!grant) {
    if (!eligiblePersonal || !personal) denied();
    const [info] = await org.inspectConnectionsForConsumers([consumer], auth);
    if (info?.suspended) {
      denied("This connection is suspended by your organization.");
    }
    if (isAwsConnection(requested.name, info?.registration ? providerFor(info.registration) : undefined)) {
      denied();
    }
    if (requested.tools.length && (consumer.api.methods.length !== 1 || consumer.api.methods[0] !== "POST")) {
      denied("MCP tools require POST only.");
    }
    if (!hostsCover(personal.hosts, consumer.api.hosts)) denied();
    const registration = syntheticRegistrationForPersonalConnection(personal);
    const provider = providerFor(registration) ?? matchProviderByHosts(consumer.api.hosts);
    const { headers, query, secretValues, hasSecretQuery } = credentialFields(registration, personal.secret);
    return {
      account: { app: personal.name, grant: "", scopes: requested.scopes },
      binding: "",
      client: async (): Promise<ApiOAuthClient> => denied(),
      kind: registration.kind,
      registration,
      maintainers: [] as string[],
      provider: provider?.id ?? null,
      async status(): Promise<Pick<SiteApiStatus, "auth" | "tokens" | "connected">> {
        return { auth: "headers", tokens: "viewer", connected: true };
      },
      start(): never {
        denied();
      },
      async plan(): Promise<SharedApiCallPlan> {
        return {
          apiId: consumer.alias,
          shared: true,
          tools: requested.tools,
          query,
          headers,
          secretValues,
          hasSecretQuery,
        };
      },
    };
  }
  const { name, key, revision, registration, instance } = grant;
  checkConsumer(name, registration, consumer);
  const provider = providerFor(registration) ?? matchProviderByHosts(consumer.api.hosts);
  const personalRegistration =
    personal &&
    !isAwsConnection(requested.name, provider) &&
    hostsCover(personal.hosts, consumer.api.hosts)
      ? syntheticRegistrationForPersonalConnection(personal)
      : null;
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
    async status(): Promise<Pick<SiteApiStatus, "auth" | "tokens" | "connected">> {
      if (personalRegistration) return { auth: "headers", tokens: "viewer", connected: true };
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
    async plan(opts?: { forceRefresh?: boolean }): Promise<SharedApiCallPlan> {
      if (personal && personalRegistration) {
        const { headers, query, secretValues, hasSecretQuery } = credentialFields(personalRegistration, personal.secret);
        return {
          apiId: consumer.alias,
          shared: true,
          tools: requested.tools,
          query,
          headers,
          secretValues,
          hasSecretQuery,
        };
      }
      if (isAwsRegistration(registration)) {
        const { accessKeyId, secretAccessKey, sessionToken }: AwsCredentials = isAwsOidc(registration)
          ? await org.connectionAwsCredentials(consumer, auth, key, revision)
          : parseAwsAccessKey(await credential());
        const { headers } = credentialFields(registration, "");
        return {
          apiId: consumer.alias,
          shared: true,
          tools: requested.tools,
          query: {},
          headers,
          secretValues: [],
          hasSecretQuery: false,
          awsSigV4: {
            region: registration.region,
            credentials: { accessKeyId, secretAccessKey, ...(sessionToken && { sessionToken }) },
          },
        };
      }
      const secret = settings
        ? await accountOwner(env, auth).accountAccess(account, await client())
        : clientCreds
          ? await org.connectionClientToken(consumer, auth, key, revision, requested.scopes, opts?.forceRefresh)
          : await credential();
      if (settings && (await org.resolveConnection(consumer, auth))?.revision !== revision) denied();
      const { headers, query, secretValues, hasSecretQuery } = credentialFields(registration, secret);
      return {
        apiId: consumer.alias,
        shared: true,
        tools: requested.tools,
        ...(clientCreds ? { clientCredentials: true } : {}),
        query,
        headers,
        secretValues,
        hasSecretQuery,
      };
    },
  };
}
