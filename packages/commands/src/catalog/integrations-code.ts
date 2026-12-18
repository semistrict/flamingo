import { z } from "zod";
import {
  PAGE_API_METHODS,
  ProviderPresetSchema,
  expandPresetBundles,
  findProviderById,
  PageApiSchema,
  ConnectionNameSchema,
  ConnectionChangeSchema,
  BindingDefinitionSchema,
  BindingNameSchema,
  CodeSourceSchema,
} from "@flamingo/protocol";
import { assertScopes, defineCommand } from "../command.ts";
import { databaseId, READ_ONLY, peekStringField } from "./shared.ts";

const API_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const authMode = z.enum(["oauth2", "oauth", "service", "header", "bearer", "basic", "headers", "query"]);
const credentialKind = (mode: z.infer<typeof authMode>) =>
  mode === "oauth2" || mode === "oauth" ? "oauth2" : "header";

const connectionInput = z.strictObject({
  ...ConnectionChangeSchema.shape,
  preset: ProviderPresetSchema.optional(),
  authMode: authMode.optional(),
  clientId: z.string().trim().min(1).max(512).optional(),
});

// Validate the expanded registration with the same strict action schema used by Settings.
function expandConnection(input: z.infer<typeof connectionInput>) {
  const { preset, authMode, clientId, ...change } = input;
  if (change.action !== "create" || !preset || change.registration) return input;
  const provider = findProviderById(preset);
  if (!provider || provider.id === "custom") return input;
  const kind = authMode ? credentialKind(authMode) : provider.oauth ? "oauth2" : "header";
  if (kind === "header" && (clientId || !provider.service)) return input;
  const registration = {
    preset: provider.id, hosts: provider.hosts, kind,
    ...(kind === "oauth2" ? { clientId } : { field: provider.service!.field, valuePrefix: provider.service!.valuePrefix }),
  };
  return { ...change, registration };
}

export const INTEGRATIONS_CODE_COMMANDS = [
  defineCommand({
    name: "connections_catalog",
    title: "Browse API Providers",
    description: "List provider presets, hosts, auth modes, scope bundles and setup links for connections_manage and apis_manage.",
    requiredScopes: ["org:read"],
    input: z.object({}),
    annotations: READ_ONLY,
    run: (backend, auth) => backend.connectionsCatalog(auth),
  }),

  defineCommand({
    name: "apis_manage",
    title: "Manage Outside APIs & Secrets",
    description: [
      "Manage outside APIs in `flamingo:apis` (for hosted pages' `site.fetch(url)`) and one-time secret collection links:",
      "`list` (`data:read`) — list installed APIs (secrets shown as `{ $secret: true, hint }`) and OAuth connection status;",
      "`install` (`db:manage`) — install or replace an outside API (`id`, `api`: `hosts`, `paths`/`methods` allowlists, `auth`: `none` | `connection` (name, optional scopes and MCP tools, requires a separate maintainer grant) | `headers` with `{ $secret }` | `oauth2` preset/URLs; pass `null` for secrets you don't hold then call `request_secret`; allow non-owners via `allow invoke` in Security Rules);",
      "For a shared API, replace `api` with `preset` and `bundles` from connections_catalog. Optionally set connectionName and authMode (service or oauth2).",
      "`remove` (`db:manage`) — uninstall an outside API by `id`, deleting its secrets and OAuth connections;",
      "`request_secret` (`db:manage`) — mint a one-time 1-hour link where a database owner types a secret into a document `path` + `field` (e.g. `path: 'flamingo:apis/github'`, `field: 'auth.clientSecret'`), never passing the value through you.",
    ].join(" "),
    requiredScopes: [["data:read", "db:manage"]],
    authorize: async (_backend, auth, rawInput) => {
      const action = peekStringField(rawInput, "action");
      if (action === "list") {
        assertScopes(auth, "apis_manage", ["data:read"]);
      } else if (action === "install" || action === "remove" || action === "request_secret") {
        assertScopes(auth, "apis_manage", ["db:manage"]);
      }
    },
    input: z
      .object({
        databaseId,
        action: z.enum(["list", "install", "remove", "request_secret"]).describe("Outside API or secret operation."),
        id: z.string().min(1).optional().describe("For install/remove: document ID in flamingo:apis (e.g. 'github')."),
        preset: ProviderPresetSchema.optional(),
        bundles: z.array(z.string().min(1)).min(1).optional(),
        connectionName: ConnectionNameSchema.optional(),
        authMode: authMode.optional(),
        api: PageApiSchema.optional().describe("For install: outside API configuration."),
        path: z.string().min(1).optional().describe("For request_secret: target document path (e.g. 'flamingo:apis/github')."),
        field: z.string().min(1).optional().describe("For request_secret: target field path (e.g. 'auth.clientSecret')."),
        label: z.string().max(200).optional().describe("For request_secret: optional human-facing prompt label."),
      })
      .superRefine((input, ctx) => {
        if (input.action === "install") {
          if (!input.id || !API_ID_RE.test(input.id)) {
            ctx.addIssue({ code: "custom", path: ["id"], message: "id must match /^[a-zA-Z0-9_-]{1,64}$/ for action='install'." });
          }
          if (input.api ? input.preset || input.bundles || input.connectionName || input.authMode : !input.preset || !input.bundles) {
            ctx.addIssue({ code: "custom", path: ["api"], message: "Provide either api or a preset with bundles." });
          }
        } else if (input.action === "remove") {
          if (!input.id) ctx.addIssue({ code: "custom", path: ["id"], message: "id is required for action='remove'." });
        } else if (input.action === "request_secret") {
          if (!input.path) ctx.addIssue({ code: "custom", path: ["path"], message: "path is required for action='request_secret'." });
          if (!input.field) ctx.addIssue({ code: "custom", path: ["field"], message: "field is required for action='request_secret'." });
        }
      }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    run: (backend, auth, input): Promise<unknown> => {
      switch (input.action) {
        case "list":
          return backend.apisList(auth, { databaseId: input.databaseId });
        case "install":
          return backend.apisInstall(auth, {
            databaseId: input.databaseId, id: input.id!,
            api: input.api ?? expandPresetBundles(input.preset!, input.bundles!, {
              connectionName: input.connectionName, kind: input.authMode && credentialKind(input.authMode),
            }),
          });
        case "remove":
          return backend.apisRemove(auth, { databaseId: input.databaseId, id: input.id! });
        case "request_secret":
          return backend.secretsRequest(auth, {
            databaseId: input.databaseId,
            path: input.path!,
            field: input.field!,
            ...(input.label !== undefined ? { label: input.label } : {}),
          });
      }
    },
  }),

  defineCommand({
    name: "connections_inspect",
    title: "Inspect API Connections",
    description: "List your organization's connections, pending database requests, existing grants and your linked accounts without credentials. Choose members to find maintainer candidates. Requires a user login with connections:manage.",
    requiredScopes: ["connections:manage"],
    input: z.object({ section: z.enum(["overview", "members"]).default("overview") }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.connectionsInspect(auth, input.section),
  }),
  defineCommand({
    name: "connections_manage",
    title: "Manage API Connections",
    description: "Register, discover OIDC/OAuth metadata (`discover` with `issuer`), test, rotate or delete a service key (`bearer`, `basic`, `header`, `headers`, `query`) or OAuth 2.0 client (`authorization_code` or `client_credentials`; `create` accepts `registration` or `preset` plus `authMode` and OAuth `clientId`), manage maintainers, grant/revoke database access, suspend/resume, or disconnect your account. Inspect first for the current revision, request generation and grant key. Omit secret for a private entry link. Never ask users to paste credentials in chat. Interactive OAuth always requires separate personal consent.",
    requiredScopes: ["connections:manage"],
    input: connectionInput.superRefine((input, ctx) => {
      const parsed = ConnectionChangeSchema.safeParse(expandConnection(input));
      if (!parsed.success) for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
      }
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    run: (backend, auth, input) => backend.connectionsManage(auth, ConnectionChangeSchema.parse(expandConnection(input))),
  }),
  defineCommand({
    name: "connections_connect",
    title: "Connect Your Provider Account",
    description: "Return a browser link for a person to review an installed OAuth connection and authorize their own account. This command never approves on their behalf or returns provider tokens.",
    requiredScopes: ["data:write"],
    input: z.object({ databaseId, api: ConnectionNameSchema.describe("Local API alias in the chosen database.") }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.connectionsConnect(auth, input),
  }),

  defineCommand({
    name: "apis_fetch",
    title: "Call Outside API",
    description:
      "Send an HTTP request to an installed outside API as yourself (Flamingo adds the credential), e.g. to check an installation. Returns status, headers and up to 64 KiB of body text.",
    requiredScopes: ["data:write"],
    input: z.object({
      databaseId,
      url: z.string().url(),
      api: ConnectionNameSchema.optional().describe("Local binding name, required when a host has multiple bindings."),
      method: z.enum(PAGE_API_METHODS).default("GET"),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.string().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: (backend, auth, input) => backend.apisFetch(auth, input),
  }),

  defineCommand({
    name: "code_execute",
    title: "Execute Code Against a Database",
    description: [
      "Run one TypeScript (or JavaScript) module against a database, for yourself, in a fresh sandbox: `code` is `export default async function (env) { ... }` and its return value (JSON) is the result; `console.*` output comes back as `logs`. Types are erased, never checked.",
      "The code gets a page's `env`, as you: `CALLER` (who you are), `DB` (the database as you, Security Rules enforced: get, query, create, update, delete, batch; the flamingo: collections are read-only) and each stored binding (`flamingo:bindings`) you may use, a live object for the run. Call its methods directly; objects they return are live too (call their methods, e.g. `for (const t of await env.TASKS.overdue()) await t.close()`), and calls on a result you have not awaited are pipelined (`await env.TASKS.get(id).close()`: one round trip). Bindings are trusted server code that reads and writes past Security Rules and decides what you may do. The code has no network of its own: outside APIs only through bindings.",
      "Use this to do a task in one step (many binding calls) instead of one call each.",
      "IMPORTANT: `env` entries do NOT implement any API you know. Call code_describe first (and `code_describe({ name })` for an entry's TypeScript declarations: every member is reached over RPC, so await methods and getters alike); do not guess or enumerate them from code.",
    ].join(" "),
    requiredScopes: ["data:read"],
    input: z.object({
      databaseId,
      code: CodeSourceSchema.describe("One TypeScript (or JavaScript) module: export default async function (env) { ... }."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    run: (backend, auth, input) => backend.codeExecute(auth, input),
  }),

  defineCommand({
    name: "code_describe",
    title: "Describe a Database's env",
    description:
      "List what `env` holds for you in code_execute (`CALLER`, `DB`, and each stored binding `allow invoke` admits you to, with its description and methods), or pass `name` for one entry in full: its TypeScript declarations (a binding's are extracted from its source: the classes and types its methods take and return, with their doc comments; every member is reached over RPC, so await getters too), and a binding's source when you may read it. `name: 'DB'` gives the declarations of `env.DB` (yours, under Security Rules) and of bindings' `this.env.DB` (no rules, plus `watch`).",
    requiredScopes: ["data:read"],
    input: z.object({
      databaseId,
      name: z.string().min(1).optional().describe("One env entry (e.g. 'DB' or a binding's name)."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.codeDescribe(auth, input),
  }),

  defineCommand({
    name: "bindings_manage",
    title: "Manage Stored Bindings",
    description: [
      "Manage a database's stored bindings (`flamingo:bindings`), trusted server objects: each becomes `env.<NAME>` there (and in other bindings, and in pages' and clients' `db.env()`), one live instance per run (or connection), whose methods code calls directly and whose returned objects (`RpcTarget`s from `cloudflare:workers`, functions) cross by reference. A binding is trusted server code, like a service key: its `this.env.DB` reads and writes with no Security Rules, so it decides from `this.env.CALLER` what callers may do, and `fetch` reaches outside APIs in flamingo:apis. Who may use it is `allow invoke` on `/flamingo:bindings/{name}` (by default owners); code_describe lists the ones you may use.",
      "`list` (`data:read`) — every installed binding's definition (as Security Rules let you read flamingo:bindings);",
      "`get` (`data:read`) — one binding's document, source included;",
      "`install` (`db:manage`) — install or replace binding `name` (upper snake case, like TRACKER or ISSUE_QUEUE; not DB, CALLER or APIS) with `binding`: `description`, `source` (one TypeScript or JavaScript module whose default export is a class; its methods, except `_private` ones, are the API; `this.env` holds `DB`, `CALLER`, `APIS` and every other binding: `declare private env: BindingEnv`, see `code_describe({ name: 'DB' })`). code_describe shows agents the declarations extracted from the source, so annotate parameter and return types; `typeWarnings` in the result lists members whose declarations show as inferred or `unknown`;",
      "`remove` (`db:manage`) — uninstall binding `name`.",
      "Tip: with shell access, call `project_sync` to download `bindings/*.ts`, edit locally with full TypeScript/grep/replace tools, and `rsync` back.",
    ].join(" "),
    requiredScopes: [["data:read", "db:manage"]],
    authorize: async (_backend, auth, rawInput) => {
      const action = peekStringField(rawInput, "action");
      if (action === "list" || action === "get") {
        assertScopes(auth, "bindings_manage", ["data:read"]);
      } else if (action === "install" || action === "remove") {
        assertScopes(auth, "bindings_manage", ["db:manage"]);
      }
    },
    input: z
      .object({
        databaseId,
        action: z.enum(["list", "get", "install", "remove"]).describe("Binding operation."),
        name: BindingNameSchema.optional().describe(
          "For get/install/remove: the binding's name, its document ID in flamingo:bindings and its name in env.",
        ),
        binding: BindingDefinitionSchema.optional().describe("For install: the binding's definition."),
      })
      .superRefine((input, ctx) => {
        if (input.action !== "list" && !input.name) {
          ctx.addIssue({ code: "custom", path: ["name"], message: `name is required for action='${input.action}'.` });
        }
        if (input.action === "install" && !input.binding) {
          ctx.addIssue({ code: "custom", path: ["binding"], message: "binding is required for action='install'." });
        }
      }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    run: (backend, auth, input): Promise<unknown> => {
      switch (input.action) {
        case "list":
          return backend.bindingsList(auth, { databaseId: input.databaseId });
        case "get":
          return backend.bindingsGet(auth, { databaseId: input.databaseId, name: input.name! });
        case "install":
          return backend.bindingsInstall(auth, { databaseId: input.databaseId, name: input.name!, binding: input.binding! });
        case "remove":
          return backend.bindingsRemove(auth, { databaseId: input.databaseId, name: input.name! });
      }
    },
  }),

  defineCommand({
    name: "extensions_manage",
    title: "Manage Site Extensions",
    description: [
      "List, install, or remove deployable Flamingo site extensions (`ext:<id>`):",
      "`list` (`org:read` or `data:read`) — list installed database-scoped or org-wide extensions with namespaces, permissions, `agentGuide` markdown, and featured catalog entries (pass `databaseId` for effective extensions or omit for org-wide);",
      "`install` (`db:manage`; org admin for `scope: 'org'`) — install a featured slug (e.g. `'comments'`) or `https://` `.tar.gz` release URL (`source`, optional `sha256`, `scope`, `databaseId`);",
      "`remove` (`db:manage`) — uninstall an extension by `extensionId` from a database or organization.",
    ].join(" "),
    requiredScopes: [["org:read", "data:read", "db:manage"]],
    authorize: async (_backend, auth, rawInput) => {
      const action = peekStringField(rawInput, "action");
      if (action === "list") {
        assertScopes(auth, "extensions_manage", [["org:read", "data:read"]]);
      } else if (action === "install" || action === "remove") {
        assertScopes(auth, "extensions_manage", ["db:manage"]);
      }
    },
    input: z
      .object({
        action: z.enum(["list", "install", "remove"]).describe("Site extension operation."),
        databaseId: databaseId.optional().describe("Target database ID (omit for org-wide extensions)."),
        scope: z.enum(["database", "org"]).optional().describe("For install/remove: 'database' or 'org' (org requires admin)."),
        source: z.string().min(1).optional().describe("For install: featured slug (e.g. 'comments') or https:// .tar.gz URL."),
        sha256: z.string().min(16).max(128).optional().describe("For install: optional expected SHA-256 hex digest."),
        extensionId: z.string().min(1).optional().describe("For remove: extension ID to uninstall."),
      })
      .superRefine((input, ctx) => {
        if (input.action === "install" && !input.source) {
          ctx.addIssue({ code: "custom", path: ["source"], message: "source is required for action='install'." });
        }
        if (input.action === "remove" && !input.extensionId) {
          ctx.addIssue({ code: "custom", path: ["extensionId"], message: "extensionId is required for action='remove'." });
        }
      }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input): Promise<unknown> => {
      switch (input.action) {
        case "list":
          return backend.extensionsList(auth, input.databaseId ? { databaseId: input.databaseId } : {});
        case "install":
          return backend.extensionsInstall(auth, {
            ...(input.databaseId !== undefined ? { databaseId: input.databaseId } : {}),
            ...(input.scope !== undefined ? { scope: input.scope } : {}),
            source: input.source!,
            ...(input.sha256 !== undefined ? { sha256: input.sha256 } : {}),
          });
        case "remove":
          return backend.extensionsRemove(auth, {
            ...(input.databaseId !== undefined ? { databaseId: input.databaseId } : {}),
            ...(input.scope !== undefined ? { scope: input.scope } : {}),
            extensionId: input.extensionId!,
          });
      }
    },
  }),
] as const;
