import type {
  BindingDefinition,
  ProjectApiSpec,
  SiteProjectManifest,
} from "@flamingo/protocol";

export interface LoadedProject {
  dir: string;
  manifestPath: string;
  manifest: SiteProjectManifest;
  rulesPath?: string;
  rulesSource?: string;
  siteDir?: string;
  apis: Record<string, ProjectApiSpec>;
  apisDir?: string;
  /** Stored bindings by name, their files read and checked. */
  bindings: Record<string, BindingDefinition>;
  seedPath?: string;
}

export interface OfflineProjectValidationResult {
  projectDir: string;
  manifestPath: string;
  siteId: null;
  dryRun: true;
  offline: true;
  valid: true;
  hasChanges: boolean;
  wouldCreateSite?: boolean;
  rules?: { valid: true; indexesCount: number };
  apis?: { count: number; ids: string[] };
  bindings?: { count: number; names: string[] };
  /** `app` is the entry of the site's app, which could be built. */
  site?: { count: number; routes?: string[]; app?: string };
  seed?: { total: number };
}

export interface InitProjectOptions {
  name?: string;
  force?: boolean;
  /** Which project to start from (see `listTemplates`). */
  template?: string;
}

export interface InitProjectResult {
  projectDir: string;
  template: string;
  files: string[];
  gitInitialized?: boolean;
}
