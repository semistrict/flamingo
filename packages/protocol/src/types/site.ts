import { z } from "zod";

/* ----------------------------- Sites ----------------------------- */

/** A project Flamingo ships (`templates/<name>`), which a new site can start as. */
export interface SiteTemplate {
  name: string;
  title: string;
  description: string;
}

export const SiteFolderNameSchema = z.string().trim().min(1).max(64);
export const SiteNameSchema = z.string().trim().min(1).max(64);

/* ----------------------------- Graded Access & Folder Sharing ----------------------------- */

export const SiteAccessLevelSchema = z.enum(["viewer", "editor", "owner"]);
export type SiteAccessLevel = z.infer<typeof SiteAccessLevelSchema>;

export const OrgDefaultSiteAccessSchema = z.enum(["none", "viewer", "editor"]);
export type OrgDefaultSiteAccess = z.infer<typeof OrgDefaultSiteAccessSchema>;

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

export interface SiteSummary {
  site: {
    id: string;
    orgId: string;
    name: string;
    slug?: string;
    ownerId: string | null;
    folderId: string | null;
    folderName: string | null;
    createdAt: string;
    rulesVersion: number;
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
 * Create a site, blank or from a `template` (the `name` of a {@link SiteTemplate}), whose title is
 * then the default `name`; a blank site needs one. An `id` that already exists returns that site
 * unchanged, so retries with the same `id` are idempotent.
 */
export interface CreateSiteInput {
  name?: string;
  id?: string;
  /** Optional custom DNS-safe URL slug (auto-generated from `name` when omitted). */
  slug?: string;
  template?: string;
  folderId?: string | null;
}
