import { z } from "zod";
import {
  ConnectionAuthSchema,
  ConnectionNameSchema,
  OAuthPresetSchema,
  SITE_API_METHODS,
  RESERVED_PROXY_HEADERS,
} from "./apis.ts";
import { BindingNameSchema } from "./code.ts";
import { BindingScheduleCreateSchema } from "./schedules.ts";
import { SecretValueSchema } from "./secrets.ts";
import { MAX_SLUG_LENGTH, SLUG_PATTERN } from "./slugs.ts";
import {
  CompositeIndexSpecSchema,
  SiteTemplateInputSchema,
  FullTextFieldsSpecSchema,
  IndexedFieldsSpecSchema,
  VectorFieldsSpecSchema,
} from "./types.ts";

/**
 * On-disk Flamingo site project format (`flamingo.jsonc`).
 *
 * Captures all developer-/agent-configured aspects of a site in a portable,
 * Git-friendly JSONC manifest alongside plain-text Security Rules (`flamingo.rules`),
 * hosted site files (`site/`), outside API declarations (`apis/*.jsonc`), stored bindings'
 * modules (`bindings/*.ts`), and optional bootstrap seed records (`seed.jsonc`).
 */

export const PROJECT_MANIFEST_FILENAME = "flamingo.jsonc";
export const PROJECT_MANIFEST_FILENAMES = ["flamingo.jsonc", "flamingo.json"] as const;
export const DEFAULT_RULES_FILENAME = "flamingo.rules";
export const DEFAULT_SITE_DIR = "site";
export const DEFAULT_APIS_DIR = "apis";
/** Where `flamingo pull` writes stored bindings' modules. */
export const DEFAULT_BINDINGS_DIR = "bindings";
/** Where `flamingo pull` writes binding `name`'s module: `ISSUE_QUEUE` → `bindings/issue-queue.ts`. */
export function bindingSourceFile(name: string): string {
  return `${DEFAULT_BINDINGS_DIR}/${name.toLowerCase().replaceAll("_", "-")}.ts`;
}
export const DEFAULT_SEED_FILENAMES = ["seed.jsonc", "seed.json"] as const;

/* ----------------------------- JSONC Parser ----------------------------- */

/**
 * Strip `//` line comments, `/* ... *\/` block comments, and trailing commas before `}` / `]`
 * while preserving string literals and newline counts for accurate parse diagnostics.
 */
export function stripJsonc(input: string): string {
  const len = input.length;
  let i = 0;
  let out = "";
  let inString = false;

  // Pass 1: strip comments (keeping newlines intact)
  while (i < len) {
    const ch = input[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += input[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && i + 1 < len) {
      const next = input[i + 1]!;
      if (next === "/") {
        i += 2;
        while (i < len && input[i] !== "\n" && input[i] !== "\r") i += 1;
        continue;
      }
      if (next === "*") {
        i += 2;
        let closed = false;
        while (i < len) {
          if (input[i] === "*" && i + 1 < len && input[i + 1] === "/") {
            i += 2;
            closed = true;
            break;
          }
          if (input[i] === "\n" || input[i] === "\r") out += input[i]!;
          i += 1;
        }
        if (!closed) {
          throw new SyntaxError("Unterminated /* block comment in JSONC.");
        }
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  // Pass 2: strip trailing commas before `}` or `]` outside strings
  let clean = "";
  inString = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j]!;
    if (inString) {
      clean += ch;
      if (ch === "\\" && j + 1 < out.length) {
        clean += out[j + 1]!;
        j += 1;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      clean += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && (out[k] === " " || out[k] === "\t" || out[k] === "\n" || out[k] === "\r")) {
        k += 1;
      }
      if (k < out.length && (out[k] === "}" || out[k] === "]")) {
        continue;
      }
    }
    clean += ch;
  }

  return clean;
}

/** Parse a JSONC string (comments + trailing commas allowed). */
export function parseJsonc<T = unknown>(input: string, filename?: string): T {
  const source = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  try {
    return JSON.parse(stripJsonc(source)) as T;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new SyntaxError(filename ? `Invalid JSONC in ${filename}: ${reason}` : `Invalid JSONC: ${reason}`);
  }
}

/* ----------------------------- Manifest Schemas ----------------------------- */

const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const httpsUrl = z
  .string()
  .url()
  .refine((u) => u.startsWith("https://"), "Must be an https:// URL.");

/** Reference a secret from a local environment variable at sync time without storing it in Git. */
export const SecretEnvRefSchema = z
  .object({
    $secretEnv: z.string().regex(ENV_VAR_RE, "Must be a valid environment variable name (e.g. GITHUB_CLIENT_SECRET)."),
  })
  .strict();
export type SecretEnvRef = z.infer<typeof SecretEnvRefSchema>;

export function isSecretEnvRef(value: unknown): value is SecretEnvRef {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "$secretEnv" in value &&
    typeof (value as Record<string, unknown>).$secretEnv === "string"
  );
}

const ProjectCredentialValueSchema = z.union([
  z.string().max(8192),
  SecretValueSchema,
  SecretEnvRefSchema,
  z.null(),
]);

export const ProjectApiAuthSchema = z.discriminatedUnion("type", [
  ConnectionAuthSchema,
  z.object({ type: z.literal("none") }).strict(),
  z
    .object({
      type: z.literal("headers"),
      headers: z
        .record(z.string().regex(HEADER_NAME_RE), ProjectCredentialValueSchema)
        .default({})
        .refine(
          (h) => Object.keys(h).every((name) => !RESERVED_PROXY_HEADERS.has(name.toLowerCase())),
          `Headers may not include ${[...RESERVED_PROXY_HEADERS].join(", ")}.`,
        ),
      query: z.record(z.string().min(1).max(128), ProjectCredentialValueSchema).default({}),
    })
    .strict(),
  z
    .object({
      type: z.literal("oauth2"),
      preset: OAuthPresetSchema.optional(),
      authorizeUrl: httpsUrl.optional(),
      tokenUrl: httpsUrl.optional(),
      scopes: z.array(z.string().min(1).max(256)).max(64).default([]),
      scopeParam: z.string().min(1).max(64).optional(),
      scopeSeparator: z.string().max(4).optional(),
      authorizeParams: z.record(z.string(), z.string()).optional(),
      tokenResponsePath: z.string().max(128).nullable().optional(),
      clientId: z.string().min(1).max(512),
      clientSecret: z.union([SecretValueSchema, SecretEnvRefSchema, z.null()]).default(null),
      tokens: z.enum(["viewer", "installer"]).default("viewer"),
    })
    .strict()
    .refine((a) => a.preset !== undefined || (a.authorizeUrl && a.tokenUrl), {
      message: "Set `preset`, or both `authorizeUrl` and `tokenUrl`.",
    }),
]);
export type ProjectApiAuth = z.infer<typeof ProjectApiAuthSchema>;

export const ProjectApiSpecSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    hosts: z
      .array(z.string().regex(HOST_RE, "Must be a lowercase hostname such as api.github.com."))
      .min(1)
      .max(16),
    paths: z.array(z.string().startsWith("/").max(512)).min(1).max(64).default(["/"]),
    methods: z.array(z.enum(SITE_API_METHODS)).min(1).default([...SITE_API_METHODS]),
    auth: ProjectApiAuthSchema,
  })
  .strict();
export type ProjectApiSpec = z.infer<typeof ProjectApiSpecSchema>;

/**
 * A stored binding (`flamingo:bindings/<name>`) in the manifest: its description inline, its
 * module as a file relative to the project directory.
 */
export const ProjectBindingSpecSchema = z
  .object({
    /** What the binding offers (shown by `code_describe`). */
    description: z.string().trim().min(1).max(2_000),
    /**
     * Path of its TypeScript (or JavaScript) module, whose default export is a class (e.g.
     * `"bindings/issues.ts"`); `code_describe` shows the declarations extracted from it.
     */
    source: z.string().min(1),
  })
  .strict();
export type ProjectBindingSpec = z.infer<typeof ProjectBindingSpecSchema>;

export const SiteThemeModeSchema = z.enum(["inherit", "flamingo", "none"]);

export const ProjectSiteRouteOverrideSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        SLUG_PATTERN,
        `Slug must be 1-${MAX_SLUG_LENGTH} lowercase letters, digits, or hyphens, starting and ending with a letter or digit.`,
      )
      .refine((v) => v !== "__flamingo" && v !== "sandbox", {
        message: "This route slug is reserved by Flamingo.",
      })
      .optional(),
    spaFallback: z.boolean().optional(),
    hideChrome: z.boolean().optional(),
    theme: SiteThemeModeSchema.optional(),
    cacheControl: z.string().min(1).optional(),
    contentType: z.string().min(1).optional(),
  })
  .strict();
export type ProjectSiteRouteOverride = z.infer<typeof ProjectSiteRouteOverrideSchema>;

export const ProjectSiteRedirectsSchema = z.union([
  z.record(z.string().startsWith("/"), z.string().min(1)),
  z.array(z.object({ from: z.string().startsWith("/"), to: z.string().min(1) }).strict()),
]);

export const ProjectSiteConfigSchema = z
  .object({
    /** Directory relative to the project root containing site files (default: `"site"`). */
    dir: z.string().min(1).optional(),
    /** Optional shell command that compiles source files into `site.dir` before `deploy` or `dev`. */
    build: z.string().trim().min(1).max(1000).optional(),
    /** Mark `/index.html` with `spaFallback: true`. */
    spa: z.boolean().optional(),
    /** White-label HTML pages by hiding the Flamingo top bar. */
    hideChrome: z.boolean().optional(),
    /** Enable or disable built-in Shell Comments on HTML pages (defaults to `true` when `hideChrome` is not `true`). */
    comments: z.boolean().optional(),
    /** Enable or disable built-in live collaboration overlays (cursors, follow, cursor chat, reactions, selection; defaults to `true` when `hideChrome` is not `true`). */
    presence: z.boolean().optional(),
    /** Default site theme mode for HTML pages (`"inherit"` | `"flamingo"` | `"none"`). */
    theme: SiteThemeModeSchema.optional(),
    /** Default `Cache-Control` header for deployed site files. */
    cacheControl: z.string().min(1).optional(),
    /** Declarative route redirects (map `{ "/old": "/new" }` or array `[{ from, to }]`). */
    redirects: ProjectSiteRedirectsSchema.optional(),
    /** Validate and lint HTML files before deploying (default: `true`; set `false` to override). */
    lint: z.boolean().optional(),
    /** Store all files as R2 assets instead of inlining small text files. */
    alwaysAsset: z.boolean().optional(),
    /** Extra ignore patterns (filenames, relative prefixes, or `*.ext`). */
    ignore: z.array(z.string().min(1)).optional(),
    /** Optional per-route metadata overrides (keys like `"/embed.html"` or `"/index.html"`). */
    routes: z.record(z.string().startsWith("/"), ProjectSiteRouteOverrideSchema).optional(),
  })
  .strict();
export type ProjectSiteConfig = z.infer<typeof ProjectSiteConfigSchema>;

const DEV_USER_HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/** An emulated user provisioned by `flamingo dev` / `@flamingo/emulator` for local multi-user testing. */
export const ProjectDevUserSpecSchema = z
  .object({
    /** Short lowercase handle (also usable as `http://<handle>.localhost:<port>`). */
    handle: z
      .string()
      .trim()
      .toLowerCase()
      .regex(DEV_USER_HANDLE_RE, "Handle must be 1-32 lowercase letters, digits, or hyphens."),
    /** Display name shown in the site shell and `$actor`. */
    name: z.string().trim().min(1).max(120),
    /** Optional email address stored on the emulated user's profile and claims. */
    email: z.string().trim().min(1).max(254).optional(),
    /** Organization roles (default: `["member"]`; include `"admin"` for org admin). */
    orgRoles: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
    /** Site-scoped roles granted on the local project site (e.g. `["owner"]`, `["editor"]`, `["viewer"]`). */
    siteRoles: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
    /** Optional separate organization key (e.g. `"other"`) to test cross-org isolation (`ORG_MISMATCH`). */
    org: z.string().trim().min(1).max(64).optional(),
  })
  .strict();
export type ProjectDevUserSpec = z.infer<typeof ProjectDevUserSpecSchema>;

/** Optional local development / emulator settings (`flamingo dev`); ignored by production `flamingo deploy`. */
export const ProjectDevConfigSchema = z
  .object({
    /** Local frontend dev server URL to proxy through `/sandbox/<token>/*` for HMR (e.g. `"http://localhost:5173"`). */
    upstream: z
      .string()
      .url()
      .refine((u) => u.startsWith("http://") || u.startsWith("https://"), "Must be an http:// or https:// URL.")
      .optional(),
    /** Additional or custom emulated users beyond the built-in owner/member/viewer presets. */
    users: z.array(ProjectDevUserSpecSchema).max(64).optional(),
  })
  .strict();
export type ProjectDevConfig = z.infer<typeof ProjectDevConfigSchema>;

export const ProjectSeedDocumentSchema = z
  .object({
    collection: z.string().min(1),
    id: z.string().min(1).optional(),
    data: z.record(z.string(), z.unknown()),
  })
  .strict();
export type ProjectSeedDocument = z.infer<typeof ProjectSeedDocumentSchema>;

export const ProjectSeedFileSchema = z.union([
  z.array(ProjectSeedDocumentSchema),
  z.object({
    documents: z.array(ProjectSeedDocumentSchema),
  }),
]);

export const STARTER_CATEGORIES = ["team", "ops", "data", "agents"] as const;
export const StarterCategorySchema = z.enum(STARTER_CATEGORIES);
export type StarterCategory = z.infer<typeof StarterCategorySchema>;

/** Optional starter gallery metadata declared in a built-in example's `flamingo.jsonc`. */
export const ProjectStarterMetadataSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Must be a lowercase kebab-case slug (e.g. issue-tracker)."),
    title: z.string().trim().min(1).max(120),
    summary: z.string().trim().min(1).max(400),
    category: StarterCategorySchema,
    order: z.number().int().min(0).max(1000).optional(),
    highlights: z.array(z.string().trim().min(1).max(80)).max(8).optional(),
    requiresConnections: z.array(ConnectionNameSchema).max(16).optional(),
  })
  .strict();
export type ProjectStarterMetadata = z.infer<typeof ProjectStarterMetadataSchema>;

export const SiteProjectManifestSchema = z
  .object({
    $schema: z.string().optional(),
    schemaVersion: z.literal(1).default(1),
    /** Default site name used by `flamingo deploy --create`. */
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    /** Optional built-in starter gallery metadata (used to bundle interactive Day-1 starters). */
    starter: ProjectStarterMetadataSchema.optional(),
    /** Relative path to the Security Rules file (default: `"flamingo.rules"` if present). */
    rules: z.string().min(1).optional(),
    indexes: z.array(CompositeIndexSpecSchema).optional(),
    indexedFields: z.array(IndexedFieldsSpecSchema).optional(),
    fullTextFields: z.array(FullTextFieldsSpecSchema).optional(),
    vectorFields: z.array(VectorFieldsSpecSchema).optional(),
    site: ProjectSiteConfigSchema.optional(),
    /**
     * Outside APIs (`flamingo:apis`): either a directory path containing `<id>.jsonc` / `<id>.json`
     * files (default `"apis"` if present), or an inline map `{ "<id>": { ... } }`.
     */
    apis: z.union([z.string().min(1), z.record(z.string().min(1), ProjectApiSpecSchema)]).optional(),
    /** Stored bindings (`flamingo:bindings`), by name: `{ "ISSUES": { description, source } }`. */
    bindings: z.record(BindingNameSchema, ProjectBindingSpecSchema).optional(),
    /** Optional declarative cron schedules for stored bindings (reconciled on Git push). */
    schedules: z.array(BindingScheduleCreateSchema).optional(),
    /** Optional template sharing metadata (set `null` to explicitly unpublish). */
    template: SiteTemplateInputSchema.nullable().optional(),
    /** Relative path to initial seed records (only applied when `--seed` is passed). */
    seed: z.string().min(1).optional(),
    /** Optional local emulator settings (`flamingo dev`); ignored by production `flamingo deploy`. */
    dev: ProjectDevConfigSchema.optional(),
  })
  .strict();
export type SiteProjectManifest = z.infer<typeof SiteProjectManifestSchema>;
export type SiteProjectManifestInput = z.input<typeof SiteProjectManifestSchema>;
