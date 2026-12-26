import { z } from "zod";
import {
  SITE_API_METHODS,
  ProviderPresetSchema,
  findProviderById,
  ConnectionNameSchema,
  ConnectionChangeSchema,
  BindingNameSchema,
  CodeSourceSchema,
} from "@flamingo/protocol";
import { assertScopes, defineCommand } from "../command.ts";
import { siteId, READ_ONLY, peekStringField } from "./shared.ts";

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
    description: "List provider presets, hosts, auth modes and setup links for connections_manage.",
    requiredScopes: ["org:read"],
    input: z.object({}),
    annotations: READ_ONLY,
    run: (backend, auth) => backend.connectionsCatalog(auth),
  }),

  defineCommand({
    name: "apis_manage",
    title: "Inspect Outside APIs & Request Secrets",
    description: [
      "Inspect Git-deployed outside APIs (`apis/*.jsonc`, for hosted pages' `site.fetch(url)`) and mint one-time secret entry links:",
      "`list` (`data:read`) — list installed APIs (secrets shown as `{ $secret: true, hint }`) and OAuth connection status;",
      "`request_secret` (`site:manage`) — mint a one-time 1-hour link where a database owner types a secret for an installed API `path` + `field` (e.g. `path: 'flamingo:apis/github'`, `field: 'auth.clientSecret'`), never passing the value through you. An API with a `webhook` shows its `url`; its secret is the field `webhook.secret`.",
    ].join(" "),
    requiredScopes: [["data:read", "site:manage"]],
    authorize: async (_backend, auth, rawInput) => {
      const action = peekStringField(rawInput, "action");
      if (action === "list") {
        assertScopes(auth, "apis_manage", ["data:read"]);
      } else if (action === "request_secret") {
        assertScopes(auth, "apis_manage", ["site:manage"]);
      }
    },
    input: z
      .object({
        siteId,
        action: z.enum(["list", "request_secret"]).describe("Outside API or secret operation."),
        path: z.string().min(1).optional().describe("For request_secret: target API path (e.g. 'flamingo:apis/github')."),
        field: z.string().min(1).optional().describe("For request_secret: target field path (e.g. 'auth.clientSecret')."),
        label: z.string().max(200).optional().describe("For request_secret: optional human-facing prompt label."),
      })
      .superRefine((input, ctx) => {
        if (input.action === "request_secret") {
          if (!input.path) ctx.addIssue({ code: "custom", path: ["path"], message: "path is required for action='request_secret'." });
          if (!input.field) ctx.addIssue({ code: "custom", path: ["field"], message: "field is required for action='request_secret'." });
        }
      }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: (backend, auth, input): Promise<unknown> => {
      switch (input.action) {
        case "list":
          return backend.apisList(auth, { siteId: input.siteId });
        case "request_secret":
          return backend.secretsRequest(auth, {
            siteId: input.siteId,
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
    description: "Register, discover OIDC/OAuth metadata (`discover` with `issuer`), test, rotate or delete a service key (`bearer`, `basic`, `header`, `headers`, `query`), AWS role or access key (`aws_oidc`, `aws_access_key`) or OAuth 2.0 client (`authorization_code` or `client_credentials`; `create` accepts `registration` or `preset` plus `authMode` and OAuth `clientId`), manage maintainers, grant/revoke database access, suspend/resume, or disconnect your account. Inspect first for the current revision, request generation and grant key. Omit secret for a private entry link. Never ask users to paste credentials in chat. Interactive OAuth always requires separate personal consent.",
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
    input: z.object({ siteId, api: ConnectionNameSchema.describe("Local API alias in the chosen database.") }),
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
      siteId,
      url: z.string().url(),
      api: ConnectionNameSchema.optional().describe("Local binding name, required when a host has multiple bindings."),
      method: z.enum(SITE_API_METHODS).default("GET"),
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
    needs: "code",
    input: z.object({
      siteId,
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
    needs: "code",
    input: z.object({
      siteId,
      name: z.string().min(1).optional().describe("One env entry (e.g. 'DB' or a binding's name)."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.codeDescribe(auth, input),
  }),

  defineCommand({
    name: "bindings_manage",
    title: "Inspect Stored Bindings",
    description: [
      "Read-only inspection of Git-deployed stored bindings (`bindings/*.ts`): trusted server objects exposed as `env.<NAME>` in `code_execute` and `db.env()`. Author and deploy bindings by committing `bindings/*.ts` to the database's Git repository.",
      "`list` (`data:read`) — every installed binding's definition (as Security Rules permit);",
      "`get` (`data:read`) — one binding's definition and source;",
      "`triggers` (site owners) — the `triggers` of flamingo.jsonc, which call bindings when documents are written or a time they hold comes: documents pending, next and last call, last error.",
    ].join(" "),
    requiredScopes: ["data:read"],
    needs: "code",
    input: z
      .object({
        siteId,
        action: z.enum(["list", "get", "triggers"]).describe("Binding inspection operation."),
        name: BindingNameSchema.optional().describe("For get: the binding's name in env (e.g. TRACKER)."),
      })
      .superRefine((input, ctx) => {
        if (input.action === "get" && !input.name) {
          ctx.addIssue({ code: "custom", path: ["name"], message: "name is required for action='get'." });
        }
      }),
    annotations: READ_ONLY,
    run: (backend, auth, input): Promise<unknown> => {
      switch (input.action) {
        case "list":
          return backend.bindingsList(auth, { siteId: input.siteId });
        case "get":
          return backend.bindingsGet(auth, { siteId: input.siteId, name: input.name! });
        case "triggers":
          return backend.triggersList(auth, { siteId: input.siteId });
      }
    },
  }),
] as const;
