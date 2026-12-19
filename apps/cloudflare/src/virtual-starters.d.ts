declare module "virtual:flamingo-starters" {
  import type {
    CompositeIndexSpec,
    FullTextFieldsSpec,
    IndexedFieldsSpec,
    PageApi,
    PageThemeMode,
    ProjectSeedDocument,
    StarterCategory,
    VectorFieldsSpec,
  } from "@flamingo/protocol";

  export interface BundledStarterPage {
    route: string;
    title?: string;
    slug?: string;
    contentType: string;
    body: string;
    spaFallback?: boolean;
    hideChrome?: boolean;
    theme?: PageThemeMode;
    cacheControl?: string;
  }

  export interface BundledStarterBinding {
    name: string;
    description: string;
    source: string;
  }

  export interface BundledStarterApi {
    id: string;
    api: PageApi;
  }

  export interface BundledStarter {
    slug: string;
    dirName: string;
    title: string;
    summary: string;
    description: string;
    category: StarterCategory;
    order: number;
    highlights: string[];
    requiresConnections: string[];
    rules: string;
    indexes: CompositeIndexSpec[];
    indexedFields: IndexedFieldsSpec[];
    fullTextFields: FullTextFieldsSpec[];
    vectorFields: VectorFieldsSpec[];
    extensions: string[];
    pages: BundledStarterPage[];
    apis: BundledStarterApi[];
    bindings: BundledStarterBinding[];
    seed: ProjectSeedDocument[];
  }

  export interface BundledStarterSummary {
    slug: string;
    title: string;
    summary: string;
    category: StarterCategory;
    order: number;
    highlights: string[];
    requiresConnections: string[];
    hasBindings: boolean;
    hasSite: boolean;
  }

  export const STARTERS: readonly BundledStarter[];
  export const STARTER_SUMMARIES: readonly BundledStarterSummary[];
}

declare module "virtual:flamingo-starters-meta" {
  import type { StarterCategory } from "@flamingo/protocol";

  export interface BundledStarterSummary {
    slug: string;
    title: string;
    summary: string;
    category: StarterCategory;
    order: number;
    highlights: string[];
    requiresConnections: string[];
    hasBindings: boolean;
    hasSite: boolean;
  }

  export const STARTER_SUMMARIES: readonly BundledStarterSummary[];
}
