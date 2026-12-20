import {
  DatabaseTemplateInputSchema,
  doNames,
  createId,
  FlamingoError,
  type AuditActor,
  type AuditSource,
  type AuthContext,
  type CreateDatabaseInput,
  type DatabaseMeta,
  type DatabaseSummary,
  type DatabaseTemplateInfo,
  type DatabaseTemplateInput,
  type TemplateVisibility,
} from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";
import type { Env } from "./env.ts";
import { assertDatabaseGrant, assertOrgAdmin, currentMembership, databaseRoles, requireScope, orgMemberOnly, auditActorFromAuth } from "./auth.ts";
import { assertCanOwnCopy, createDatabaseCopy, resolveCopyFolder } from "./copies.ts";
import {
  BUILTIN_STARTER_ORG_ID,
  BUILTIN_STARTER_TEMPLATES,
  findBuiltinStarter,
  materializeBuiltinStarter,
  starterToTemplateInfo,
} from "./starters.ts";

/**
 * Template databases: any database can be marked as a template; instantiating one copies its
 * rules, index settings, documents and assets into a new database owned by the caller.
 * `org` templates are visible inside their organization; `public` ones (set by superadmins) to
 * every signed-in user. A deployment may also promote public templates under short slugs via
 * `FEATURED_TEMPLATES`: `{ "<slug>": "<orgId>/<databaseId>" }`, which take precedence over
 * built-in starters bundled from `examples/` when a featured template shares the same slug.
 */

export interface TemplateRef {
  orgId: string;
  databaseId: string;
}

function featuredTemplates(env: Env): Map<string, TemplateRef> {
  const raw = env.FEATURED_TEMPLATES ? (JSON.parse(env.FEATURED_TEMPLATES) as Record<string, string>) : {};
  return new Map(Object.entries(raw).map(([slug, ref]) => [slug, parseTemplateId(ref)]));
}

function parseTemplateId(ref: string): TemplateRef {
  const [orgId, databaseId, ...rest] = ref.split("/");
  if (!orgId || !databaseId || rest.length > 0) {
    throw new FlamingoError("INVALID_QUERY", `Invalid template '${ref}'. Use a starter slug, featured slug, or '<orgId>/<databaseId>'.`);
  }
  return { orgId, databaseId };
}

/** A featured slug, built-in starter slug (`issue-tracker`), or explicit `<orgId>/<databaseId>`. */
export function resolveTemplateRef(env: Env, ref: string): TemplateRef {
  const trimmed = ref.trim();
  if (trimmed.includes("/")) return parseTemplateId(trimmed);
  const featured = featuredTemplates(env).get(trimmed);
  if (featured) return featured;
  const builtin = findBuiltinStarter(trimmed);
  if (builtin) return { orgId: BUILTIN_STARTER_ORG_ID, databaseId: builtin.slug };
  throw new FlamingoError("NOT_FOUND", `Template '${ref}' not found.`);
}

async function templateInfo(env: Env, ref: TemplateRef): Promise<DatabaseTemplateInfo | null> {
  return (await env.ORG_DO.getByName(doNames.org(ref.orgId)).getDatabaseTemplate(ref.databaseId)) as DatabaseTemplateInfo | null;
}

/** The template behind `ref`, if the caller may instantiate it. */
export async function getVisibleTemplate(env: Env, caller: AuthContext, ref: string): Promise<DatabaseTemplateInfo> {
  orgMemberOnly(caller);
  const trimmed = ref.trim();
  const resolved = resolveTemplateRef(env, trimmed);
  if (resolved.orgId === BUILTIN_STARTER_ORG_ID) {
    const builtin = findBuiltinStarter(resolved.databaseId);
    if (builtin) return starterToTemplateInfo(builtin);
  }
  const info = await templateInfo(env, resolved);
  if (info && (info.visibility === "public" || info.orgId === caller.orgId)) {
    return info;
  }
  if (!trimmed.includes("/")) {
    const builtin = findBuiltinStarter(trimmed);
    if (builtin) return starterToTemplateInfo(builtin);
  }
  throw new FlamingoError("NOT_FOUND", `Template '${ref}' not found.`, {
    hint: "List the templates you can use with org_inspect({ section: 'templates' }) (or org listTemplates()).",
  });
}

function featuredTemplateSpecs(env: Env): {
  uniqueRefs: Map<string, TemplateRef>;
  slugsByKey: Map<string, string[]>;
} {
  const uniqueRefs = new Map<string, TemplateRef>();
  const slugsByKey = new Map<string, string[]>();
  for (const [slug, ref] of featuredTemplates(env).entries()) {
    const key = `${ref.orgId}/${ref.databaseId}`;
    if (!uniqueRefs.has(key)) uniqueRefs.set(key, ref);
    const list = slugsByKey.get(key) ?? [];
    list.push(slug);
    slugsByKey.set(key, list);
  }
  return { uniqueRefs, slugsByKey };
}

function combineVisibleTemplates(
  own: DatabaseTemplateInfo[],
  featured: Array<DatabaseTemplateInfo | null>,
  slugsByKey: Map<string, string[]>,
): DatabaseTemplateInfo[] {
  const seen = new Set(own.map((t) => `${t.orgId}/${t.databaseId}`));
  const publicFeatured = featured.filter(
    (t): t is DatabaseTemplateInfo => t !== null && t.visibility === "public" && !seen.has(`${t.orgId}/${t.databaseId}`),
  );
  for (const t of publicFeatured) {
    seen.add(`${t.orgId}/${t.databaseId}`);
  }
  const seenSlugs = new Set<string>();
  for (const [key, slugs] of slugsByKey) {
    if (seen.has(key)) {
      for (const slug of slugs) seenSlugs.add(slug);
    }
  }
  const builtins = BUILTIN_STARTER_TEMPLATES.filter(
    (t) => !seen.has(`${t.orgId}/${t.databaseId}`) && !seenSlugs.has(t.databaseId),
  );
  return [...own, ...publicFeatured, ...builtins];
}

export interface LoadedFeaturedTemplates {
  featured: Array<DatabaseTemplateInfo | null>;
  slugsByKey: Map<string, string[]>;
}

/**
 * Load all featured public templates configured in `env.FEATURED_TEMPLATES`.
 * Makes zero DO RPCs when `env.FEATURED_TEMPLATES` is unset or empty.
 */
export async function loadFeaturedTemplates(env: Env): Promise<LoadedFeaturedTemplates> {
  const { uniqueRefs, slugsByKey } = featuredTemplateSpecs(env);
  const featured =
    uniqueRefs.size > 0
      ? await Promise.all([...uniqueRefs.values()].map((ref) => templateInfo(env, ref)))
      : [];
  return { featured, slugsByKey };
}

/**
 * Synchronously combine an organization's already-loaded templates with pre-loaded featured
 * templates and built-in starters (zero DO RPCs).
 */
export function combineLoadedTemplates(
  own: DatabaseTemplateInfo[],
  loaded: LoadedFeaturedTemplates,
): DatabaseTemplateInfo[] {
  return combineVisibleTemplates(own, loaded.featured, loaded.slugsByKey);
}

/**
 * Merge an organization's already-loaded templates with any featured public templates and built-in
 * starters. Makes zero DO RPCs when `env.FEATURED_TEMPLATES` is unset or empty.
 */
export async function mergeVisibleTemplates(
  env: Env,
  own: DatabaseTemplateInfo[],
): Promise<DatabaseTemplateInfo[]> {
  const loaded = await loadFeaturedTemplates(env);
  return combineLoadedTemplates(own, loaded);
}

/** An organization's own templates, any featured public templates, plus all built-in starters. */
export async function listVisibleTemplates(env: Env, orgId: string): Promise<DatabaseTemplateInfo[]> {
  const [own, loaded] = await Promise.all([
    env.ORG_DO.getByName(doNames.org(orgId)).listTemplates() as Promise<DatabaseTemplateInfo[]>,
    loadFeaturedTemplates(env),
  ]);
  return combineLoadedTemplates(own, loaded);
}

/** Create a database in the caller's organization, from a template when `input.template` is set. */
export async function createDatabase(
  env: Env,
  caller: AuthContext,
  input: CreateDatabaseInput,
  source: AuditSource = "api",
): Promise<DatabaseMeta> {
  requireScope(orgMemberOnly(caller), "db:manage");
  const created = input.template
    ? await createDatabaseFromTemplate(
        env,
        caller,
        {
          template: input.template,
          name: input.name,
          id: input.id,
          folderId: input.folderId,
        },
        source,
      )
    : await (async () => {
        const name = input.name?.trim();
        if (!name) {
          throw new FlamingoError("INVALID_QUERY", "Database 'name' is required (or pass a 'template' to copy).");
        }
        return env.ORG_DO.getByName(doNames.org(caller.orgId)).createDatabase({
          name,
          id: input.id,
          ownerId: caller.uid,
          folderId: input.folderId ?? null,
          actorAgent: caller.actorAgent ?? null,
          actor: auditActorFromAuth(caller, source),
        });
      })();
  return created;
}

/**
 * Create a database in the caller's organization from a template. A new database is removed again
 * if copying fails; an explicit `id` that already exists returns that database untouched (so a
 * retry with the same `id` is idempotent and never deletes or overwrites anything).
 */
async function createDatabaseFromTemplate(
  env: Env,
  caller: AuthContext,
  input: { template: string; name?: string; id?: string; folderId?: string | null },
  source: AuditSource,
): Promise<DatabaseMeta> {
  assertCanOwnCopy(caller, "create a database from a template");
  const template = await getVisibleTemplate(env, caller, input.template);
  if (template.orgId === BUILTIN_STARTER_ORG_ID) {
    const builtin = findBuiltinStarter(template.databaseId);
    if (builtin) {
      return materializeBuiltinStarter(env, caller, builtin, input, source);
    }
  }
  const folderId = await resolveCopyFolder(env, caller, input.folderId);
  // Validate the template (size, self-containment) before creating anything.
  const manifest = await env.DATABASE_DO.getByName(
    doNames.database(template.orgId, template.databaseId),
  ).exportTemplateManifest();
  const { database } = await createDatabaseCopy(
    env,
    caller,
    {
      name: input.name?.trim() || template.title,
      id: input.id ?? createId("database"),
      folderId,
      manifest,
      copiedFrom: { kind: "template", template: `${template.orgId}/${template.databaseId}` },
    },
    source,
  );
  return database;
}

/** Summarize a database's catalog metadata + collections, pages, APIs, and assets in one call. */
export async function summarizeDatabase(
  env: Env,
  caller: AuthContext,
  databaseId: string,
): Promise<DatabaseSummary> {
  assertDatabaseGrant(caller, databaseId);
  const org = env.ORG_DO.getByName(doNames.org(caller.orgId));
  const [meta, template] = await Promise.all([
    org.getDatabaseMeta(databaseId),
    org.getDatabaseTemplate(databaseId),
  ]);
  if (!meta) {
    throw new FlamingoError("NOT_FOUND", `Database '${databaseId}' not found.`);
  }
  const folder = meta.folderId ? await org.getFolder(meta.folderId) : null;
  return env.DATABASE_DO.getByName(doNames.database(caller.orgId, databaseId)).summarize(caller, {
    ownerId: meta.ownerId,
    folderId: folder?.id ?? null,
    folderName: folder?.name ?? null,
    createdAt: meta.createdAt,
    isTemplate: template !== null,
  });
}

/**
 * Set (or clear with `null`) a database's template settings. Database owners share
 * within their organization and leave `visibility` unset, so editing a public template keeps it
 * public; only superadmins (checked by the caller) pass a `visibility` to publish or unpublish.
 */
export async function setDatabaseTemplate(
  env: Env,
  orgId: string,
  databaseId: string,
  input: DatabaseTemplateInput | null,
  visibility?: TemplateVisibility,
  actor?: AuditActor | null,
): Promise<DatabaseTemplateInfo | null> {
  const parsed = input === null ? null : DatabaseTemplateInputSchema.safeParse(input);
  if (parsed && !parsed.success) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid template: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  const info = (await env.ORG_DO.getByName(doNames.org(orgId)).setDatabaseTemplate(
    databaseId,
    parsed ? { ...parsed.data, visibility } : null,
    actor ?? null,
  )) as DatabaseTemplateInfo | null;
  return info;
}


/** Shared catalog mutations target owned databases. Organization-wide actions require an admin. */
export async function authorizedCatalog(
  env: Env,
  auth: AuthContext,
  scope: "db:manage" | "org:read" | "billing:read",
  databaseIds?: readonly string[],
) {
  requireScope(orgMemberOnly(auth), scope);
  if (databaseIds) {
    if (!Array.isArray(databaseIds) || !databaseIds.length || databaseIds.length > 100 ||
        databaseIds.some((id) => typeof id !== "string" || !id || id !== id.trim())) {
      throw new FlamingoError("INVALID_QUERY", "Provide between 1 and 100 valid database IDs.");
    }
    const caller = orgMemberOnly(await currentMembership(env, auth));
    await Promise.all([...new Set(databaseIds)].map((id) => assertDatabaseOwner(env, caller, id)));
  } else {
    await assertOrgAdmin(env, auth, "manage shared folders or inspect organization-wide logs and usage");
  }
  return env.ORG_DO.getByName(doNames.org(auth.orgId));
}

/**
 * Require the caller to hold a grant for `databaseId` and, right now, its owner role
 * (roles live in the DatabaseDO; ones captured when the caller authenticated may be stale).
 */
export async function assertDatabaseOwner(
  env: Env,
  caller: AuthContext,
  databaseId: string,
  action = "manage this database's settings",
): Promise<void> {
  const dbRoles = await databaseRoles(env, caller, databaseId);
  if (!isDatabaseOwner({ ...caller, dbRoles })) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Only a database owner can ${action}.`,
      {
        details: { databaseId, requiredRole: "owner" },
        hint: "Ask a database owner to grant you the 'owner' role with roles_set.",
      },
    );
  }
}
