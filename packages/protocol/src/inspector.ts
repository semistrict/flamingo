/** The Console's tabs for a site, in order: `/console/sites/:siteId/<tab>`. */
export const INSPECTOR_TABS = [
  "source",
  "records",
  "comments",
  "rules",
  "bindings",
  "checkpoints",
  "internals",
  "logs",
] as const;

export type InspectorTab = (typeof INSPECTOR_TABS)[number];
