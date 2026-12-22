import { z } from "zod";
import type { StoredObjectRef } from "./assets.ts";
import type { DatabaseRulesBundle } from "./rules.ts";

/* ----------------------------- Templates & Databases ----------------------------- */

/**
 * A database marked as a template can be instantiated into a brand-new database: its rules,
 * index settings, documents and assets are copied. `org` templates are visible inside their
 * organization; `public` templates (set by superadmins) are visible to every signed-in user.
 */
const TemplateVisibilitySchema = z.enum(["org", "public"]);
export type TemplateVisibility = z.infer<typeof TemplateVisibilitySchema>;

export const DatabaseTemplateInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).default(""),
});
export type DatabaseTemplateInput = z.input<typeof DatabaseTemplateInputSchema>;

export const DatabaseFolderNameSchema = z.string().trim().min(1).max(64);
export const DatabaseNameSchema = z.string().trim().min(1).max(64);

/* ----------------------------- Graded Access & Folder Sharing ----------------------------- */

export const DatabaseAccessLevelSchema = z.enum(["viewer", "editor", "owner"]);
export type DatabaseAccessLevel = z.infer<typeof DatabaseAccessLevelSchema>;

export const OrgDefaultDbAccessSchema = z.enum(["none", "viewer", "editor"]);
export type OrgDefaultDbAccess = z.infer<typeof OrgDefaultDbAccessSchema>;

/** Wildcard principal representing all non-guest organization members. */
export const ORG_MEMBERS_PRINCIPAL_ID = "*" as const;

export interface FolderRoleGrant {
  principalId: string;
  roles: string[];
  updatedAt: string;
}

export interface InheritedRoleGrant {
  principalId: string;
  roles: string[];
  source: "folder" | "org_default";
  folderId?: string;
  folderName?: string;
}

export interface DatabaseSummary {
  database: {
    id: string;
    orgId: string;
    name: string;
    slug?: string;
    ownerId: string | null;
    folderId: string | null;
    folderName: string | null;
    createdAt: string;
    rulesVersion: number;
    isTemplate: boolean;
  };
  totalRecords: number;
  collections: Array<{
    path: string;
    count: number;
    lastUpdatedAt: string;
  }>;
  pages: Array<{
    route: string;
    contentType: string;
  }>;
  apis: string[];
  assets: {
    count: number;
    totalBytes: number;
  };
}

/**
 * Create a database. `name` is required unless `template` (a featured template slug or
 * `<orgId>/<databaseId>`) is given, in which case it defaults to the template's title. An `id` that
 * already exists returns that database unchanged, so retries with the same `id` are idempotent.
 */
export interface CreateDatabaseInput {
  name?: string;
  id?: string;
  /** Optional custom DNS-safe URL slug (auto-generated from `name` when omitted). */
  slug?: string;
  template?: string;
  folderId?: string | null;
}

/**
 * Clone a database within its organization: a new database owned by the caller, holding a copy
 * of the source's rules, documents, and files. `name` defaults to `<source> (copy)`;
 * `folderId` defaults to the source's folder (`null` = Unfiled). An `id` that already exists
 * returns that database unchanged, so retries with the same `id` are idempotent.
 */
export interface CloneDatabaseInput {
  databaseId: string;
  name?: string;
  id?: string;
  folderId?: string | null;
}

const CLONE_NAME_SUFFIX = " (copy)";

/** A clone's name unless one is given: `<source name> (copy)`, within the database name limit. */
export function defaultCloneName(sourceName: string): string {
  const maxLength = DatabaseNameSchema.maxLength ?? 64;
  return `${sourceName.slice(0, maxLength - CLONE_NAME_SUFFIX.length)}${CLONE_NAME_SUFFIX}`;
}

export interface DatabaseTemplateInfo {
  orgId: string;
  databaseId: string;
  title: string;
  description: string;
  visibility: TemplateVisibility;
  updatedAt: string;
}

/**
 * How a new database's contents are copied from another: from a `template` (possibly in another
 * organization: self-contained, size-capped, no `$identity` values) or as a `clone` within the
 * same organization (any size; `$dbRef`s to the org's other databases are kept).
 */
export type DatabaseCopyKind = "template" | "clone";

/** Where a database's initial contents came from, as recorded in its audit logs. */
export type DatabaseCopyOrigin =
  | { kind: "template"; template: string }
  | { kind: "clone"; databaseId: string };

/** Audit `details` naming a database's copy origin. */
export function databaseCopyAuditDetails(origin: DatabaseCopyOrigin | null | undefined): Record<string, string> {
  if (!origin) return {};
  return origin.kind === "template" ? { template: origin.template } : { clonedFrom: origin.databaseId };
}

/** What a copy needs before its documents: read from the source before the copy is created. */
export interface DatabaseCopyManifest {
  kind: DatabaseCopyKind;
  sourceOrgId: string;
  /** `$dbRef`s to the source itself are re-pointed at the copy. */
  sourceDatabaseId: string;
  /** Serialized rules bundle (`{ rules, indexes, indexedFields, fullTextFields, vectorFields }`). */
  bundle: DatabaseRulesBundle;
  /** Documents in the source when the manifest was read. */
  records: number;
  /** The copy's owner does not own the source: it holds only what Security Rules let them read. */
  readableOnly?: boolean;
}

/** A file a copied document references (copied object by object in R2). */
export interface DatabaseCopyAsset {
  id: string;
  /** Where the source stores it, and the key to read it with (crosses Workers RPC only). */
  object: StoredObjectRef;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  /** As the source computed it (see {@link ExpandedAsset.sha256}). */
  sha256: string | null;
}

/** One page of a copy's documents, in path order, with the files they reference. */
export interface DatabaseCopyPage {
  records: Array<{ collection: string; id: string; data: Record<string, unknown> }>;
  assets: DatabaseCopyAsset[];
  /** `$identity` values left out of these documents (sealed to the source, so not copyable). */
  clearedIdentities: number;
  /** Documents were left out because the copy's owner may not read them. */
  partial: boolean;
  /** Pass to the next page request; `null` after the last page. */
  nextCursor: string | null;
}

/** What a finished copy holds. */
export interface DatabaseCopyResult {
  records: number;
  assets: number;
  clearedIdentities: number;
  /** Documents were left out because the copy's owner may not read them in the source. */
  partial: boolean;
}

/** Maximum documents a template may hold. */
export const MAX_TEMPLATE_RECORDS = 2_000;
/** Maximum total JSON size of a template's documents. */
export const MAX_TEMPLATE_DATA_BYTES = 8 * 1024 * 1024;
