import type {
  BindingDefinition,
  CustomResourceType,
  DatabaseProjectManifest,
  DatabaseTemplateInfo,
  ProjectApiSpec,
} from "@flamingo/protocol";
import type { PushPagesResult } from "../pages.ts";

export type SyncSection = "rules" | "extensions" | "apis" | "bindings" | "pages" | "template" | "seed";

export const ALL_SYNC_SECTIONS: readonly SyncSection[] = [
  "rules",
  "extensions",
  "apis",
  "bindings",
  "pages",
  "template",
  "seed",
];

export interface LoadedProject {
  dir: string;
  manifestPath: string;
  manifest: DatabaseProjectManifest;
  rulesPath?: string;
  rulesSource?: string;
  pagesDir?: string;
  apis: Record<string, ProjectApiSpec>;
  apisDir?: string;
  /** Stored bindings by name, their files read and checked. */
  bindings: Record<string, BindingDefinition>;
  seedPath?: string;
}

export interface OfflineProjectValidationResult {
  projectDir: string;
  manifestPath: string;
  databaseId: null;
  dryRun: true;
  offline: true;
  valid: true;
  hasChanges: boolean;
  wouldCreateDatabase?: boolean;
  rules?: { valid: true; indexesCount: number };
  extensions?: { count: number; items: string[] };
  apis?: { count: number; ids: string[]; unsetSecrets: string[] };
  bindings?: { count: number; names: string[] };
  pages?: { count: number; routes: string[] };
  template?: { configured: boolean };
  seed?: { total: number };
}

export interface SyncProjectOptions {
  dryRun?: boolean;
  prune?: boolean;
  force?: boolean;
  seed?: boolean;
  noCheckpoint?: boolean;
  ignoreHtmlErrors?: boolean;
  isNewDatabase?: boolean;
  only?: readonly SyncSection[];
  env?: Record<string, string | undefined>;
  fetch?: typeof globalThis.fetch;
}

export interface SyncProjectResult {
  projectDir: string;
  manifestPath: string;
  databaseId: string;
  dryRun: boolean;
  hasChanges: boolean;
  checkpointId?: string;
  rules?: {
    changed: boolean;
    applied: boolean;
    version?: number;
    indexesCount: number;
  };
  extensions?: {
    changed: boolean;
    applied: boolean;
    installed: string[];
    unchanged: string[];
    removed: string[];
  };
  apis?: {
    installed: string[];
    unchanged: string[];
    removed: string[];
    preservedSecrets: string[];
    unsetSecrets: string[];
  };
  bindings?: {
    installed: string[];
    unchanged: string[];
    removed: string[];
  };
  pages?: PushPagesResult;
  template?: {
    changed: boolean;
    applied: boolean;
    template: DatabaseTemplateInfo | null;
  };
  seed?: {
    created: number;
    skipped: number;
    total: number;
  };
}

export interface PullProjectOptions {
  clean?: boolean;
  dryRun?: boolean;
  pagesDir?: string;
  fetch?: typeof globalThis.fetch;
}

export interface PullProjectResult {
  projectDir: string;
  manifestPath: string;
  rulesPath: string;
  pagesDir?: string;
  pagesPulled: number;
  pagesRemoved: number;
  apisDir?: string;
  apisPulled: string[];
  bindingsDir?: string;
  bindingsPulled: string[];
  dryRun?: boolean;
}

export interface InitProjectOptions {
  name?: string;
  force?: boolean;
  withPages?: boolean;
  comments?: boolean;
}

export interface InitProjectResult {
  projectDir: string;
  files: string[];
}

/** Server representation of an installed `flamingo:apis` record. */
export interface LiveApiRecord {
  id: string;
  name?: string;
  description?: string;
  hosts: string[];
  paths?: string[];
  methods?: string[];
  auth: Record<string, unknown>;
  gatekeeperBinding?: string;
  resourceTypes?: CustomResourceType[];
}

/** Whether a `--only` section filter permits `section` to run. */
export function sectionEnabled(only: readonly SyncSection[] | undefined, section: SyncSection): boolean {
  if (!only || only.length === 0) return true;
  return only.includes(section);
}

/** Determine which non-seed project sections are active for a loaded project and `--only` filter. */
export function resolveActiveSections(project: LoadedProject, only: readonly SyncSection[] | undefined) {
  const { manifest } = project;
  return {
    wantRules:
      sectionEnabled(only, "rules") &&
      (project.rulesSource !== undefined ||
        manifest.indexes !== undefined ||
        manifest.indexedFields !== undefined ||
        manifest.fullTextFields !== undefined ||
        manifest.vectorFields !== undefined),
    wantExtensions: sectionEnabled(only, "extensions") && manifest.extensions !== undefined,
    wantApis:
      sectionEnabled(only, "apis") &&
      (Object.keys(project.apis).length > 0 || manifest.apis !== undefined || project.apisDir !== undefined),
    wantBindings: sectionEnabled(only, "bindings") && manifest.bindings !== undefined,
    wantPages: sectionEnabled(only, "pages") && project.pagesDir !== undefined,
    wantTemplate: sectionEnabled(only, "template") && manifest.template !== undefined,
  };
}
