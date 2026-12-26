import type { FlamingoBackend } from "@flamingo/commands";
import {
  PROVIDER_CATALOG,
  webhookPath,
  type ProviderId,
} from "@flamingo/protocol";
import { assertDatabaseGrant } from "../auth.ts";
import { databaseCodeRunner } from "../code/service.ts";
import { readBoundedText } from "../http.ts";
import { API_OAUTH_CALLBACK_PATH, callInstalledApi } from "../sites/apis.ts";
import { connectLink, inspectConnections, manageConnection, managerUrl } from "../sites/connections.ts";
import { secretRequestUrl } from "../sites/secret-requests.ts";
import { requireFlamingoSignIn } from "../trusted-issuers/issuers.ts";
import type { BackendContext } from "./helpers.ts";

const MAX_API_FETCH_BODY_BYTES = 64 * 1024;

const providerCategories: Record<ProviderId, string> = {
  github: "Development", "google-workspace": "Productivity", notion: "Productivity",
  slack: "Communication", linear: "Project management", stripe: "Payments",
  discord: "Communication", jira: "Project management", figma: "Design",
  openai: "AI", anthropic: "AI", cloudflare: "Developer", aws: "Developer", custom: "Custom",
};

type ApisCodeMethods = Pick<
  FlamingoBackend,
  | "orgConnections"
  | "connectionsCatalog"
  | "connectionsInspect"
  | "connectionsManage"
  | "connectionsConnect"
  | "apisList"
  | "apisFetch"
  | "codeExecute"
  | "codeDescribe"
  | "bindingsList"
  | "bindingsGet"
  | "triggersList"
  | "secretsRequest"
>;

export function buildApisCodeBackend(ctx: BackendContext): ApisCodeMethods {
  const { env, origin, source, dbStub } = ctx;

  return {
    orgConnections: async (auth) => {
      requireFlamingoSignIn(env, auth, "Connecting outside accounts");
      return {
        url: managerUrl(origin, auth).href, callbackUrl: new URL(API_OAUTH_CALLBACK_PATH, origin).href,
        management: auth.scopes.includes("connections:manage") ? "connections_inspect" : "Sign in with flamingo login --connections or request connections:manage.",
      };
    },
    connectionsCatalog: async () => ({
      providers: PROVIDER_CATALOG.map(({ id, name, hosts, oauth, service, aws, setup }) => ({
        id, name, category: providerCategories[id], hosts, docsUrls: setup,
        authModes: id === "custom" ? ["oauth2", "bearer", "basic", "header", "headers", "query"] : [
          ...(oauth ? ["oauth2"] : []), ...(service ? ["service"] : []), ...(aws ? ["aws_oidc", "aws_access_key"] : []),
        ],
      })),
    }),
    connectionsInspect: (auth, section) => inspectConnections(env, origin, auth, section),
    connectionsManage: (auth, input) => manageConnection(env, origin, auth, input, source),
    connectionsConnect: (auth, input) => connectLink(env, origin, auth, input),
    apisList: async (auth, input) => {
      const db = dbStub(auth, input.siteId);
      const [installed, statuses] = await Promise.all([
        db.listInstalledApis(auth) as Promise<
          Array<{ id: string; path: string; data: Record<string, unknown>; updatedAt: string }>
        >,
        db.listPageApis(auth),
      ]);
      return {
        callbackUrl: `${origin}${API_OAUTH_CALLBACK_PATH}`,
        apis: installed.map((r) => ({
          id: r.id,
          ...r.data,
          ...(r.data.webhook ? { webhook: { ...(r.data.webhook as object), url: new URL(webhookPath(auth.orgId, input.siteId, r.id), origin).href } } : {}),
          status: statuses.find((s) => s.id === r.id) ?? null,
        })),
      };
    },
    apisFetch: async (auth, input) => {
      dbStub(auth, input.siteId); // checks the site grant
      const res = await callInstalledApi(
        env,
        auth,
        { orgId: auth.orgId, databaseId: input.siteId },
        new Request(input.url, {
          method: input.method,
          headers: input.headers,
          body: input.method === "GET" || input.method === "HEAD" ? undefined : input.body,
        }),
        input.api,
      );
      const { text, truncated } = await readBoundedText(res, MAX_API_FETCH_BODY_BYTES);
      return { status: res.status, headers: Object.fromEntries(res.headers), body: text, truncated };
    },
    codeExecute: (auth, input) => {
      assertDatabaseGrant(auth, input.siteId);
      return databaseCodeRunner(env, origin, { orgId: auth.orgId, databaseId: input.siteId }).execute(auth, input.code);
    },
    codeDescribe: (auth, input) => {
      assertDatabaseGrant(auth, input.siteId);
      return databaseCodeRunner(env, origin, { orgId: auth.orgId, databaseId: input.siteId }).describe(auth, input.name);
    },
    bindingsList: async (auth, input) => {
      const bindings = await dbStub(auth, input.siteId).listBindings(auth);
      return {
        bindings: bindings
          .map((b) => ({
            name: b.name,
            description: b.definition.description,
            source: b.definition.source,
            version: b.version,
            updatedAt: b.updatedAt,
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    },
    bindingsGet: async (auth, input) => {
      const binding = await dbStub(auth, input.siteId).getBinding(auth, input.name);
      return {
        name: binding.name,
        path: binding.path,
        version: binding.version,
        updatedAt: binding.updatedAt,
        binding: {
          description: binding.description,
          source: binding.source,
        },
      };
    },
    triggersList: async (auth, input) => ({ triggers: await dbStub(auth, input.siteId).listTriggers(auth) }),
    secretsRequest: async (auth, input) => {
      requireFlamingoSignIn(env, auth, "Entering a secret");
      const request = await dbStub(auth, input.siteId).createSecretRequest(auth, {
        path: input.path,
        field: input.field,
        label: input.label,
      });
      return {
        ...request,
        url: secretRequestUrl(origin, auth.orgId, input.siteId, request.id),
        expiresAt: new Date(request.expiresAt).toISOString(),
      };
    },
  };
}
