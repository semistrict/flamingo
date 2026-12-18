import type { CliCommand } from "../cli-command.ts";
import { SETUP_COMMANDS } from "./workflows/setup.ts";
import { PROJECT_COMMANDS } from "./workflows/project.ts";
import { DOCS_COMMANDS } from "./workflows/docs.ts";
import { PAGES_COMMANDS } from "./workflows/pages.ts";
import { SITES_COMMANDS } from "./workflows/sites.ts";
import { EXTENSIONS_COMMANDS } from "./workflows/extensions.ts";
import { WATCH_COMMANDS } from "./workflows/watch.ts";
import { LOGS_COMMANDS } from "./workflows/logs.ts";
import { ASSETS_COMMANDS } from "./workflows/assets.ts";
import { RECORDS_COMMANDS } from "./workflows/records.ts";
import { RULES_COMMANDS } from "./workflows/rules.ts";
import { THEME_COMMANDS } from "./workflows/theme.ts";

export { formatPagesPushOutput } from "./workflows/pages.ts";
export {
  checkSites,
  type CheckSitesOptions,
  type SiteCheckFailure,
  type SiteCheckLogError,
  type SiteCheckReport,
} from "./workflows/sites.ts";
export { formatLogEntry } from "./workflows/logs.ts";

/**
 * Native CLI workflows: local files & directories, offline embedded documentation & skills,
 * realtime LiveQuery subscriptions & long-polling, and local project/user configuration.
 */
export const WORKFLOW_COMMANDS: readonly CliCommand[] = [
  ...SETUP_COMMANDS,
  ...PROJECT_COMMANDS,
  ...DOCS_COMMANDS,
  ...PAGES_COMMANDS,
  ...SITES_COMMANDS,
  ...EXTENSIONS_COMMANDS,
  ...WATCH_COMMANDS,
  ...LOGS_COMMANDS,
  ...ASSETS_COMMANDS,
  ...RECORDS_COMMANDS,
  ...RULES_COMMANDS,
  ...THEME_COMMANDS,
];
