import {
  createId,
  doNames,
  type AuditSource,
  type AuthContext,
  type DatabaseMeta,
  type DatabaseTemplateInfo,
} from "@flamingo/protocol";
import {
  STARTERS,
  STARTER_SUMMARIES,
  type BundledStarter,
  type BundledStarterApi,
  type BundledStarterBinding,
  type BundledStarterPage,
  type BundledStarterSummary,
} from "virtual:flamingo-starters";
import { auditActorFromAuth } from "./auth.ts";
import { assertCanOwnCopy, resolveCopyFolder } from "./copies.ts";
import type { StarterImportPayload } from "./dos/database-do.ts";
import type { Env } from "./env.ts";
import { installExtensionFromSource } from "./extensions.ts";

/**
 * Built-in Day-1 interactive starters validated and bundled at build time by `vite-starters.ts`
 * (`virtual:flamingo-starters`) from `examples/<name>/`: zero runtime filesystem access, zero
 * DO lookups, and zero superadmin/deployment setup on both hosted and self-hosted Flamingo.
 */

export const BUILTIN_STARTER_ORG_ID = "flamingo";
const BUILTIN_STARTER_UPDATED_AT = "2026-01-01T00:00:00.000Z";

export type BuiltinStarterPage = BundledStarterPage;
export type BuiltinStarterBinding = BundledStarterBinding;
export type BuiltinStarterApi = BundledStarterApi;
export type BuiltinStarter = BundledStarter;
export type BuiltinStarterSummary = BundledStarterSummary;

export const BUILTIN_STARTERS: readonly BuiltinStarter[] = STARTERS;
export const BUILTIN_STARTER_SUMMARIES: readonly BuiltinStarterSummary[] = STARTER_SUMMARIES;

const STARTERS_BY_SLUG = new Map<string, BuiltinStarter>(BUILTIN_STARTERS.map((s) => [s.slug, s]));

export function starterToTemplateInfo(starter: BuiltinStarter): DatabaseTemplateInfo {
  return {
    orgId: BUILTIN_STARTER_ORG_ID,
    databaseId: starter.slug,
    title: starter.title,
    description: starter.summary,
    visibility: "public",
    updatedAt: BUILTIN_STARTER_UPDATED_AT,
  };
}

export const BUILTIN_STARTER_TEMPLATES: readonly DatabaseTemplateInfo[] = BUILTIN_STARTERS.map(starterToTemplateInfo);

/**
 * Resolve a built-in starter by short slug (`"issue-tracker"`) or qualified ref (`"flamingo/issue-tracker"`).
 */
export function findBuiltinStarter(ref: string): BuiltinStarter | null {
  const trimmed = ref.trim();
  if (!trimmed) return null;
  if (!trimmed.includes("/")) {
    return STARTERS_BY_SLUG.get(trimmed) ?? null;
  }
  const [orgId, slug, ...rest] = trimmed.split("/");
  if (rest.length > 0 || orgId !== BUILTIN_STARTER_ORG_ID || !slug) return null;
  return STARTERS_BY_SLUG.get(slug) ?? null;
}

export function isBuiltinStarterRef(ref: string): boolean {
  return findBuiltinStarter(ref) !== null;
}

/**
 * Materialize a built-in starter directly into a new database owned by `caller`:
 * provisions the database closed under an `importToken`, fills it in a single
 * `DatabaseDO.importStarter()` call (Security Rules & indexes, initial seed documents, outside
 * APIs, stored bindings, and `flamingo:pages` with one site-summary sync), and opens it via
 * `finishImport` once complete.
 *
 * Retrying with an existing `id` returns that database untouched. If materialization fails
 * mid-way, `abortImport` cancels and removes only this unfinished import so no partial database is
 * left behind.
 */
export async function materializeBuiltinStarter(
  env: Env,
  caller: AuthContext,
  starter: BuiltinStarter,
  input: { name?: string; id?: string; folderId?: string | null },
  source: AuditSource = "api",
): Promise<DatabaseMeta> {
  const ownerId = assertCanOwnCopy(caller, "create a database from a starter");
  const folderId = await resolveCopyFolder(env, caller, input.folderId);
  const org = env.ORG_DO.getByName(doNames.org(caller.orgId));
  const importToken = createId("key");

  const { database, created } = await org.provisionDatabase({
    name: input.name?.trim() || starter.title,
    id: input.id ?? createId("database"),
    ownerId,
    folderId,
    importToken,
    actorAgent: caller.actorAgent ?? null,
    actor: auditActorFromAuth(caller, source),
    copiedFrom: { kind: "template", template: `${BUILTIN_STARTER_ORG_ID}/${starter.slug}` },
  });
  if (!created) return database;

  const ownerAuth: AuthContext = {
    ...caller,
    dbRoles: [...new Set([...caller.dbRoles, "owner"])],
    enforceRules: false,
  };
  const db = env.DATABASE_DO.getByName(doNames.database(caller.orgId, database.id));
  const payload: StarterImportPayload = {
    rules: {
      rules: starter.rules,
      indexes: starter.indexes,
      indexedFields: starter.indexedFields,
      fullTextFields: starter.fullTextFields,
      vectorFields: starter.vectorFields,
    },
    seed: starter.seed,
    apis: starter.apis,
    bindings: starter.bindings,
    pages: starter.pages,
  };

  try {
    await db.importStarter(ownerAuth, payload, importToken);
  } catch (err) {
    // Only this unfinished starter import is removed, never a database that replaced it.
    await org.abortImport(database.id, importToken);
    throw err;
  }
  await org.finishImport(database.id, importToken);

  // Install optional manifest extensions once the database has opened.
  for (const extSource of starter.extensions) {
    await installExtensionFromSource(env, ownerAuth, {
      scope: "database",
      databaseId: database.id,
      source: extSource,
    });
  }

  return (await org.getDatabaseMeta(database.id)) ?? database;
}
