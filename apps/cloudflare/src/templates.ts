import {
  DatabaseTemplateInputSchema,
  doNames,
  FlamingoError,
  type AuthContext,
  type DatabaseMeta,
  type DatabaseTemplateInfo,
  type DatabaseTemplateInput,
  type TemplateVisibility,
} from "@flamingo/protocol";
import { isDatabaseDeveloper } from "@flamingo/core";
import type { Env } from "./env.ts";

/**
 * Template databases: any database can be marked as a template; instantiating one copies its
 * rules, index settings, documents and assets into a new database owned by the caller.
 * `org` templates are visible inside their organization; `public` ones (set by superadmins) to
 * every signed-in user. A deployment promotes public templates under short slugs via the
 * `FEATURED_TEMPLATES` var: `{ "<slug>": "<orgId>/<databaseId>" }`.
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
    throw new FlamingoError("INVALID_QUERY", `Invalid template '${ref}'. Use a featured slug or '<orgId>/<databaseId>'.`);
  }
  return { orgId, databaseId };
}

/** A featured slug (`agent-board`) or an explicit `<orgId>/<databaseId>`. */
export function resolveTemplateRef(env: Env, ref: string): TemplateRef {
  if (ref.includes("/")) return parseTemplateId(ref);
  const featured = featuredTemplates(env).get(ref);
  if (!featured) throw new FlamingoError("NOT_FOUND", `Template '${ref}' not found.`);
  return featured;
}

async function templateInfo(env: Env, ref: TemplateRef): Promise<DatabaseTemplateInfo | null> {
  return (await env.ORG_DO.getByName(doNames.org(ref.orgId)).getDatabaseTemplate(ref.databaseId)) as DatabaseTemplateInfo | null;
}

/** The template behind `ref`, if the caller may instantiate it. */
export async function getVisibleTemplate(env: Env, caller: AuthContext, ref: string): Promise<DatabaseTemplateInfo> {
  const info = await templateInfo(env, resolveTemplateRef(env, ref));
  if (!info || (info.visibility !== "public" && info.orgId !== caller.tenantId)) {
    throw new FlamingoError("NOT_FOUND", `Template '${ref}' not found.`, {
      hint: "List the templates you can use with templates_list (or org listTemplates()).",
    });
  }
  return info;
}

/** The caller organization's templates plus this deployment's featured public templates. */
export async function listVisibleTemplates(env: Env, caller: AuthContext): Promise<DatabaseTemplateInfo[]> {
  const own = (await env.ORG_DO.getByName(doNames.org(caller.tenantId)).listTemplates()) as DatabaseTemplateInfo[];
  const featured = await Promise.all([...featuredTemplates(env).values()].map((ref) => templateInfo(env, ref)));
  const seen = new Set(own.map((t) => `${t.orgId}/${t.databaseId}`));
  const publicFeatured = featured.filter(
    (t): t is DatabaseTemplateInfo => t !== null && t.visibility === "public" && !seen.has(`${t.orgId}/${t.databaseId}`),
  );
  return [...own, ...publicFeatured];
}

/** Create a database in the caller's organization from a template (removed again if copying fails). */
export async function createDatabaseFromTemplate(
  env: Env,
  caller: AuthContext,
  input: { template: string; name?: string; id?: string },
): Promise<DatabaseMeta> {
  if (caller.principalType === "anonymous" || !caller.uid) {
    throw new FlamingoError("UNAUTHENTICATED", "Sign in to create a database from a template.");
  }
  const template = await getVisibleTemplate(env, caller, input.template);
  const snapshot = await env.DATABASE_DO.getByName(
    doNames.database(template.orgId, template.databaseId),
  ).exportTemplateSnapshot();

  const org = env.ORG_DO.getByName(doNames.org(caller.tenantId));
  const created = await org.createDatabase({
    name: input.name?.trim() || template.title,
    id: input.id,
    ownerId: caller.uid,
  });
  try {
    await env.DATABASE_DO.getByName(doNames.database(caller.tenantId, created.id)).instantiateFromTemplate(
      caller,
      snapshot,
    );
  } catch (err) {
    await org.deleteDatabase({ databaseId: created.id, confirmDatabaseId: created.id });
    throw err;
  }
  return created;
}

/**
 * Set (or clear with `null`) a database's template settings. Database owners/developers may
 * share within their organization; only superadmins (checked by the caller) may publish publicly.
 */
export async function setDatabaseTemplate(
  env: Env,
  orgId: string,
  databaseId: string,
  input: DatabaseTemplateInput | null,
  visibility: TemplateVisibility,
): Promise<DatabaseTemplateInfo | null> {
  const parsed = input === null ? null : DatabaseTemplateInputSchema.safeParse(input);
  if (parsed && !parsed.success) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid template: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  return (await env.ORG_DO.getByName(doNames.org(orgId)).setDatabaseTemplate(
    databaseId,
    parsed ? { ...parsed.data, visibility } : null,
  )) as DatabaseTemplateInfo | null;
}

/** Require the caller to own/develop `databaseId` (database roles are stored in its DatabaseDO). */
export async function assertDatabaseDeveloper(env: Env, caller: AuthContext, databaseId: string): Promise<void> {
  const roles = caller.uid
    ? await env.DATABASE_DO.getByName(doNames.database(caller.tenantId, databaseId)).getPrincipalRoles(caller.uid)
    : [];
  if (!isDatabaseDeveloper({ ...caller, dbRoles: [...new Set([...caller.dbRoles, ...roles])] })) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      "Managing a database's template settings requires its 'owner' or 'developer' role.",
      { details: { databaseId, requiredRole: "developer" } },
    );
  }
}
