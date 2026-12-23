import type {
  BindingDefinition,
  DatabaseProjectManifest,
  ProjectApiSpec,
} from "@flamingo/protocol";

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
  apis?: { count: number; ids: string[] };
  bindings?: { count: number; names: string[] };
  pages?: { count: number; routes: string[] };
  seed?: { total: number };
}

export interface InitProjectOptions {
  name?: string;
  force?: boolean;
  withPages?: boolean;
}

export interface InitProjectResult {
  projectDir: string;
  files: string[];
  gitInitialized?: boolean;
}
