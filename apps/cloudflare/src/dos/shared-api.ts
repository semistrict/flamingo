import { doNames, resolveOAuthConfig, type AuthContext, type PageApiStatus } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { denied, isOAuth, personalUser, type Consumer } from "./connections.ts";
import type { ApiCallPlan, ApiOAuthClient, ApiOAuthStart } from "./page-apis.ts";

export function accountOwner(env: Env, auth: AuthContext) {
  return env.MEMBER_DO.getByName(doNames.member(auth.orgId, personalUser(auth)));
}

export async function sharedApi(env: Env, auth: AuthContext, consumer: Consumer) {
  const org = env.ORG_DO.getByName(doNames.org(auth.orgId));
  const grant = await org.resolveConnection(consumer, auth);
  const requested = consumer.api.auth;
  if (!grant || requested.type !== "connection") denied();
  const { name, key, revision, registration } = grant;
  const { kind } = registration;
  const oauth = isOAuth(registration);
  const account = { app: name, grant: key, scopes: requested.scopes };
  const binding = JSON.stringify([key, revision, consumer.generation]);
  const credential = () => org.connectionCredential(consumer, auth, key, revision);
  const config = () => {
    if (registration.kind !== "oauth2") denied("This connection does not use OAuth.");
    return { ...resolveOAuthConfig(registration), clientId: registration.clientId, preset: registration.preset };
  };
  const client = async (): Promise<ApiOAuthClient> => ({
    apiId: consumer.alias, principal: personalUser(auth), binding, clientId: config().clientId,
    tokenUrl: config().tokenUrl, tokenResponsePath: null, clientSecret: await credential(),
  });
  return {
    account, binding, client, kind, registration, maintainers: grant.maintainers,
    async status(): Promise<Pick<PageApiStatus, "auth" | "tokens" | "connected">> {
      if (!oauth) return { auth: "headers", tokens: null, connected: null };
      const { connected } = await accountOwner(env, auth).accountStatus(account);
      return { auth: "oauth2", tokens: "viewer", connected };
    },
    start(): ApiOAuthStart {
      const settings = config();
      return {
        apiId: consumer.alias, principal: personalUser(auth), binding, clientId: settings.clientId,
        scopes: [...new Set([...requested.scopes, ...(settings.preset === "google" ? ["openid", "email"] : [])])],
        authorizeUrl: settings.authorizeUrl, authorizeParams: { ...settings.authorizeParams },
        scopeParam: settings.scopeParam, scopeSeparator: settings.scopeSeparator,
      };
    },
    async plan(): Promise<ApiCallPlan> {
      const headers: Record<string, string> = {};
      const query: Record<string, string> = {};
      if (registration.kind === "oauth2") {
        const member = accountOwner(env, auth);
        const token = await member.accountAccess(account, await client());
        if ((await org.resolveConnection(consumer, auth))?.revision !== revision) denied();
        headers.Authorization = "Bearer " + token;
      } else {
        const secret = await credential();
        if (kind === "header") headers[registration.field] = secret;
        else query[registration.field] = secret;
      }
      return { apiId: consumer.alias, headers, query, shared: true, tools: requested.tools };
    },
  };
}
