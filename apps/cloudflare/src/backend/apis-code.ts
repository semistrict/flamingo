import type { FlamingoBackend } from "@flamingo/commands";
import { bindingModule } from "@flamingo/core";
import {
  FlamingoError,
  MAX_QUERY_LIMIT,
  PROVIDER_CATALOG,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  parseBindingDefinition,
  type ProviderId,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { assertDatabaseGrant } from "../auth.ts";
import { databaseCodeRunner, databaseCodeRuntime } from "../code/service.ts";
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
  | "apisInstall"
  | "apisRemove"
  | "apisFetch"
  | "codeExecute"
  | "codeDescribe"
  | "bindingsList"
  | "bindingsGet"
  | "bindingsInstall"
  | "bindingsRemove"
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
      providers: PROVIDER_CATALOG.map(({ id, name, hosts, oauth, service, awsOidc, setup }) => ({
        id, name, category: providerCategories[id], hosts, docsUrls: setup,
        authModes: id === "custom" ? ["oauth2", "bearer", "basic", "header", "headers", "query"] : [
          ...(oauth ? ["oauth2"] : []), ...(service ? ["service"] : []), ...(awsOidc ? ["aws_oidc"] : []),
        ],
      })),
    }),
    connectionsInspect: (auth, section) => inspectConnections(env, origin, auth, section),
    connectionsManage: (auth, input) => manageConnection(env, origin, auth, input, source),
    connectionsConnect: (auth, input) => connectLink(env, origin, auth, input),
    apisList: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      // Workers RPC stub types cannot express `Record<string, unknown>` document data.
      const [installed, statuses] = await Promise.all([
        db.queryRecords(auth, {
          collection: RESERVED_APIS_COLLECTION,
          collectionGroup: false,
          recursive: false,
          limit: MAX_QUERY_LIMIT,
          explain: false,
        }) as Promise<QueryResponse>,
        db.listPageApis(auth),
      ]);
      return {
        callbackUrl: `${origin}${API_OAUTH_CALLBACK_PATH}`,
        apis: installed.records.map((r) => ({
          id: r.id,
          ...r.data,
          status: statuses.find((s) => s.id === r.id) ?? null,
        })),
      };
    },
    apisInstall: async (auth, input) => {
      if (input.api.auth.type === "connection" || input.api.auth.type === "oauth2") {
        requireFlamingoSignIn(env, auth, "Connecting outside accounts");
      }
      const db = dbStub(auth, input.databaseId);
      const path = `${RESERVED_APIS_COLLECTION}/${input.id}`;
      const data = input.api as unknown as Record<string, unknown>;
      const existing = (await db.getRecord(auth, path)) as RecordEnvelope | null;
      const record = (existing
        ? await db.updateRecord(auth, path, {
            // Replace the document: drop top-level fields the new definition omits.
            ...Object.fromEntries(Object.keys(existing.data).map((k) => [k, { $unset: true }])),
            ...data,
          })
        : await db.createRecord(auth, RESERVED_APIS_COLLECTION, data, { id: input.id })) as RecordEnvelope;
      const auth2 = input.api.auth;
      const unsetSecrets =
        auth2.type === "oauth2"
          ? auth2.clientSecret === null
            ? ["auth.clientSecret"]
            : []
          : auth2.type === "headers"
            ? [
                ...Object.entries(auth2.headers).filter(([, v]) => v === null).map(([k]) => `auth.headers.${k}`),
                ...Object.entries(auth2.query).filter(([, v]) => v === null).map(([k]) => `auth.query.${k}`),
              ]
            : [];
      return {
        id: record.id,
        path: record.path,
        api: record.data,
        unsetSecrets,
        ...(unsetSecrets.length > 0
          ? { next: `Call apis_manage({ action: 'request_secret', ... }) for each unset secret field (path '${record.path}').` }
          : {}),
        ...(auth2.type === "connection" ? {
          settingsUrl: `${origin}/settings/connections`,
          next: `Ask a maintainer to review and grant '${auth2.name}' at ${origin}/settings/connections.`,
        } : {}),
        ...(auth2.type === "oauth2" ? { callbackUrl: `${origin}${API_OAUTH_CALLBACK_PATH}` } : {}),
      };
    },
    apisRemove: async (auth, input) => {
      const res = await dbStub(auth, input.databaseId).deleteRecord(auth, `${RESERVED_APIS_COLLECTION}/${input.id}`);
      return { deleted: res.deleted, path: res.path };
    },
    apisFetch: async (auth, input) => {
      dbStub(auth, input.databaseId); // checks the database grant
      const res = await callInstalledApi(
        env,
        auth,
        { orgId: auth.orgId, databaseId: input.databaseId },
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
      assertDatabaseGrant(auth, input.databaseId);
      return databaseCodeRunner(env, origin, { orgId: auth.orgId, databaseId: input.databaseId }).execute(auth, input.code);
    },
    codeDescribe: (auth, input) => {
      assertDatabaseGrant(auth, input.databaseId);
      return databaseCodeRunner(env, origin, { orgId: auth.orgId, databaseId: input.databaseId }).describe(auth, input.name);
    },
    bindingsList: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      const records: RecordEnvelope[] = [];
      let cursor: string | null = null;
      do {
        // Workers RPC stub types cannot express `Record<string, unknown>` document data.
        const page = (await db.queryRecords(auth, {
          collection: RESERVED_BINDINGS_COLLECTION,
          collectionGroup: false,
          recursive: false,
          limit: MAX_QUERY_LIMIT,
          cursor,
          explain: false,
        })) as QueryResponse;
        records.push(...page.records);
        cursor = page.nextCursor;
      } while (cursor);
      return {
        bindings: records
          .map((r) => ({ ...parseBindingDefinition(r.id, r.data), name: r.id, version: r.version, updatedAt: r.updatedAt }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    },
    bindingsGet: async (auth, input) => {
      const record = (await dbStub(auth, input.databaseId).getRecord(
        auth,
        `${RESERVED_BINDINGS_COLLECTION}/${input.name}`,
      )) as RecordEnvelope | null;
      if (!record) {
        throw new FlamingoError("NOT_FOUND", `This database has no binding '${input.name}'.`, {
          hint: "List what env holds with code_describe({ databaseId }).",
        });
      }
      return { name: record.id, path: record.path, version: record.version, updatedAt: record.updatedAt, binding: record.data };
    },
    bindingsInstall: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      const path = `${RESERVED_BINDINGS_COLLECTION}/${input.name}`;
      const data: Record<string, unknown> = parseBindingDefinition(input.name, input.binding);
      const existing = (await db.getRecord(auth, path)) as RecordEnvelope | null;
      const record = (existing
        ? await db.updateRecord(auth, path, {
            // Replace the definition: drop fields the new one omits.
            ...Object.fromEntries(Object.keys(existing.data).map((k) => [k, { $unset: true }])),
            ...data,
          })
        : await db.createRecord(auth, RESERVED_BINDINGS_COLLECTION, data, { id: input.name })) as RecordEnvelope;
      // Saving it compiled and loaded it already: this reads what that found about its declarations.
      const inspected = await databaseCodeRuntime(env, { orgId: auth.orgId, databaseId: input.databaseId }).inspect(
        await bindingModule(String(data.source)),
      );
      const typeWarnings = "typeWarnings" in inspected ? inspected.typeWarnings : [];
      return {
        name: record.id,
        path: record.path,
        version: record.version,
        ...(typeWarnings.length > 0
          ? {
              typeWarnings,
              hint: "code_describe shows these members as inferred or unknown: annotate their parameter and return types in the source, and install it again.",
            }
          : {}),
        next: `Use it as env.${record.id} in code_execute; let others use it with \`allow invoke\` on /flamingo:bindings/${record.id} in Security Rules.`,
      };
    },
    bindingsRemove: async (auth, input) => {
      const res = await dbStub(auth, input.databaseId).deleteRecord(auth, `${RESERVED_BINDINGS_COLLECTION}/${input.name}`);
      return { deleted: res.deleted, path: res.path };
    },
    secretsRequest: async (auth, input) => {
      requireFlamingoSignIn(env, auth, "Entering a secret");
      const request = await dbStub(auth, input.databaseId).createSecretRequest(auth, {
        path: input.path,
        field: input.field,
        label: input.label,
      });
      return {
        ...request,
        url: secretRequestUrl(origin, auth.orgId, input.databaseId, request.id),
        expiresAt: new Date(request.expiresAt).toISOString(),
      };
    },
  };
}
