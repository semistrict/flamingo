import {
  doNames, findProviderById, matchProviderByHosts, resolveOAuthConfig,
  type AuthContext, type PageApiStatus, type ProviderRequest,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { checkConsumer, denied, personalUser, type Consumer, type Registration } from "./connections.ts";
import type { ApiCallPlan, ApiOAuthClient } from "./page-apis.ts";

export function accountOwner(env: Env, auth: AuthContext) {
  return env.MEMBER_DO.getByName(doNames.member(auth.orgId, personalUser(auth)));
}

export function providerFor(registration: Registration) {
  if (registration.preset) return findProviderById(registration.preset);
  // A custom OAuth client may only send its token to its own origin.
  if (registration.kind === "oauth2") return undefined;
  return matchProviderByHosts(registration.hosts ?? [registration.host]);
}

export function oauthSettings(registration: Registration) {
  if (registration.kind !== "oauth2") denied("This connection does not use OAuth.");
  return { ...resolveOAuthConfig(registration), clientId: registration.clientId };
}

/** Use the same credential placement for a maintainer's probe and a granted call. */
function credentialFields(registration: Registration, secret: string) {
  const provider = providerFor(registration);
  const headers: Record<string, string> = { ...provider?.defaultHeaders };
  const query: Record<string, string> = {};
  if (registration.kind === "oauth2") {
    headers.Authorization = "Bearer " + secret;
  } else {
    const prefix = registration.valuePrefix ?? (registration.preset && registration.kind === "header"
      ? provider?.service?.valuePrefix : undefined);
    const value = prefix && !secret.startsWith(prefix) ? prefix + secret : secret;
    if (registration.kind === "header") headers[registration.field] = value;
    else query[registration.field] = value;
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
    headers, method: request.method, redirect: "manual", body: JSON.stringify(request.body),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json<Record<string, unknown>>().catch(() => null);
  const ok = response.ok && data?.ok !== false && !(Array.isArray(data?.errors) && data.errors.length);
  return { ok, status: response.status, data };
}

export async function sharedApi(env: Env, auth: AuthContext, consumer: Consumer) {
  const org = env.ORG_DO.getByName(doNames.org(auth.orgId));
  const grant = await org.resolveConnection(consumer, auth);
  const requested = consumer.api.auth;
  if (!grant || requested.type !== "connection") denied();
  const { name, key, revision, registration, instance } = grant;
  checkConsumer(name, registration, consumer);
  const settings = registration.kind === "oauth2" ? oauthSettings(registration) : null;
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
    async plan(): Promise<ApiCallPlan> {
      const secret = settings
        ? await accountOwner(env, auth).accountAccess(account, await client())
        : await credential();
      if (settings && (await org.resolveConnection(consumer, auth))?.revision !== revision) denied();
      const { headers, query } = credentialFields(registration, secret);
      return {
        apiId: consumer.alias, shared: true, tools: requested.tools, query,
        headers: { ...headers, ...registration.defaultHeaders },
      };
    },
  };
}
