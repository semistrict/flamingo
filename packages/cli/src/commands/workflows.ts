import type { CliCommand } from "../cli-command.ts";
import { SETUP_COMMANDS } from "./workflows/setup.ts";
import { DOCTOR_COMMANDS } from "./workflows/doctor.ts";
import { OPEN_COMMANDS } from "./workflows/open.ts";
import { COMPLETE_COMMANDS } from "./workflows/complete.ts";
import { PROJECT_COMMANDS } from "./workflows/project.ts";
import { STARTERS_COMMANDS } from "./workflows/starters.ts";
import { CLI_META_COMMANDS } from "./workflows/cli-meta.ts";
import { DOCS_COMMANDS } from "./workflows/docs.ts";
import { PAGES_COMMANDS } from "./workflows/pages.ts";
import { COMMENTS_COMMANDS } from "./workflows/comments.ts";
import { INBOX_COMMANDS } from "./workflows/inbox.ts";
import { SITES_COMMANDS } from "./workflows/sites.ts";
import { WATCH_COMMANDS } from "./workflows/watch.ts";
import { LOGS_COMMANDS } from "./workflows/logs.ts";
import { ASSETS_COMMANDS } from "./workflows/assets.ts";
import { RECORDS_COMMANDS } from "./workflows/records.ts";
import { RULES_COMMANDS } from "./workflows/rules.ts";
import { ROLES_COMMANDS } from "./workflows/roles.ts";
import { THEME_COMMANDS } from "./workflows/theme.ts";
import { CODE_BINDINGS_COMMANDS } from "./workflows/code-bindings.ts";
import { DATABASE_COMMANDS } from "./workflows/database.ts";
import { DEV_COMMANDS } from "./workflows/dev.ts";
import { GIT_COMMANDS } from "./workflows/git.ts";
import { ORG_TEAMS_COMMANDS } from "./workflows/org-teams.ts";
import { APIS_CONNECTIONS_COMMANDS } from "./workflows/apis-connections.ts";

export {
  type DoctorCheckResult,
  type DoctorCheckStatus,
  type DoctorReport,
} from "./workflows/doctor.ts";
export { INSPECTOR_TABS } from "./workflows/open.ts";
export { formatPagesPushOutput } from "./workflows/pages.ts";
export {
  checkSites,
  type CheckSitesOptions,
  type SiteCheckFailure,
  type SiteCheckLogError,
  type SiteCheckReport,
} from "./workflows/sites.ts";
export { formatLogEntry } from "./workflows/logs.ts";
export {
  buildCommandSchema,
  searchCliCommands,
  type CommandSchemaOutput,
  type SchemaOptionMetadata,
  type SearchResultItem,
} from "./workflows/cli-meta.ts";
export { completeWords, generateCompletionScript, type CompletionShell } from "./workflows/complete.ts";

export {
  BUILTIN_STARTER_CATALOG,
  findBuiltinStarterEntry,
  formatStartersGallery,
  type BuiltinStarterCatalogEntry,
} from "./workflows/starters.ts";

/**
 * Native CLI workflows: local files & directories, offline embedded documentation & skills,
 * realtime LiveQuery subscriptions & long-polling, and local project/user configuration.
 */
export const WORKFLOW_COMMANDS: readonly CliCommand[] = [
  ...SETUP_COMMANDS,
  ...DOCTOR_COMMANDS,
  ...OPEN_COMMANDS,
  ...COMPLETE_COMMANDS,
  ...PROJECT_COMMANDS,
  ...GIT_COMMANDS,
  ...DEV_COMMANDS,
  ...STARTERS_COMMANDS,
  ...CLI_META_COMMANDS,
  ...DOCS_COMMANDS,
  ...PAGES_COMMANDS,
  ...COMMENTS_COMMANDS,
  ...INBOX_COMMANDS,
  ...SITES_COMMANDS,
  ...WATCH_COMMANDS,
  ...LOGS_COMMANDS,
  ...ASSETS_COMMANDS,
  ...RECORDS_COMMANDS,
  ...RULES_COMMANDS,
  ...ROLES_COMMANDS,
  ...THEME_COMMANDS,
  ...CODE_BINDINGS_COMMANDS,
  ...DATABASE_COMMANDS,
  ...ORG_TEAMS_COMMANDS,
  ...APIS_CONNECTIONS_COMMANDS,
];
