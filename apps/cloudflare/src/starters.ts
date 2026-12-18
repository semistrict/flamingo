import { sha256Hex } from "@flamingo/core";
import {
  createId,
  doNames,
  MAX_BATCH_OPS,
  parseBindingDefinition,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  type AuditSource,
  type AuthContext,
  type BatchOperation,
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
 * applies Security Rules & indexes, seeds initial documents, installs outside APIs and stored
 * bindings, and writes all `flamingo:pages` files so the live site is immediately ready.
 *
 * Retrying with an existing `id` returns that database untouched. If materialization fails
 * mid-way, the newly created database is removed so no partial database is left behind.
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
  const actor = auditActorFromAuth(caller, source);

  const { database, created } = await org.provisionDatabase({
    name: input.name?.trim() || starter.title,
    id: input.id ?? createId("database"),
    ownerId,
    folderId,
    actorAgent: caller.actorAgent ?? null,
    actor,
    copiedFrom: { kind: "template", template: `${BUILTIN_STARTER_ORG_ID}/${starter.slug}` },
  });
  if (!created) return database;

  const ownerAuth: AuthContext = {
    ...caller,
    dbRoles: [...new Set([...caller.dbRoles, "owner"])],
    enforceRules: false,
  };
  const db = env.DATABASE_DO.getByName(doNames.database(caller.orgId, database.id));

  try {
    // 1. Apply Security Rules & index specs first so seeded documents are indexed on insert.
    await db.rulesApply(ownerAuth, {
      rules: starter.rules,
      indexes: starter.indexes,
      indexedFields: starter.indexedFields,
      fullTextFields: starter.fullTextFields,
      vectorFields: starter.vectorFields,
    });

    // 2. Seed initial documents in MAX_BATCH_OPS chunks.
    if (starter.seed.length > 0) {
      const operations: BatchOperation[] = starter.seed.map((doc) => ({
        op: "create",
        collection: doc.collection,
        ...(doc.id ? { id: doc.id } : {}),
        data: doc.data,
      }));
      for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
        await db.batch(ownerAuth, operations.slice(i, i + MAX_BATCH_OPS));
      }
    }

    // 3. Install outside API declarations (`flamingo:apis`).
    for (const { id, api } of starter.apis) {
      await db.createRecord(ownerAuth, RESERVED_APIS_COLLECTION, api as unknown as Record<string, unknown>, { id });
    }

    // 4. Install stored bindings (`flamingo:bindings`).
    for (const binding of starter.bindings) {
      const data: Record<string, unknown> = parseBindingDefinition(binding.name, {
        description: binding.description,
        source: binding.source,
      });
      await db.createRecord(ownerAuth, RESERVED_BINDINGS_COLLECTION, data, { id: binding.name });
    }

    // 5. Write hosted site files (`flamingo:pages`); updates `hasSite` & `siteRoute` in OrgDO.
    for (const page of starter.pages) {
      const pageId = `pg_${(await sha256Hex(page.route)).slice(0, 20)}`;
      const data: Record<string, unknown> = {
        route: page.route,
        contentType: page.contentType,
        body: page.body,
        ...(page.spaFallback ? { spaFallback: true } : {}),
        ...(page.hideChrome !== undefined ? { hideChrome: page.hideChrome } : {}),
        ...(page.theme !== undefined ? { theme: page.theme } : {}),
        ...(page.cacheControl !== undefined ? { cacheControl: page.cacheControl } : {}),
      };
      await db.createRecord(ownerAuth, RESERVED_PAGES_COLLECTION, data, { id: pageId });
    }

    // 6. Install optional manifest extensions.
    for (const extSource of starter.extensions) {
      await installExtensionFromSource(env, ownerAuth, {
        scope: "database",
        databaseId: database.id,
        source: extSource,
      });
    }
  } catch (err) {
    await org
      .deleteDatabase({
        databaseId: database.id,
        confirmDatabaseId: database.id,
        actor,
      })
      .catch(() => {});
    throw err;
  }

  return (await org.getDatabaseMeta(database.id)) ?? database;
}
