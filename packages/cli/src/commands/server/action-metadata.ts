import type { FlamingoCommandName } from "@flamingo/commands";
import type { CliCommandCategory } from "../../cli-command.ts";
import type { ServerCommandSpec } from "./types.ts";

export const OVERRIDDEN_COMMANDS: ReadonlySet<string> = new Set<FlamingoCommandName>([
  "docs_get",
  "logs_read",
  "assets_write",
  "records_get",
  "inbox_read",
]);

/**
 * Curated `toolName:action` pairs already completely covered by a richer native workflow
 * under an idiomatic verb (still inspectable via `flamingo schema <toolName>`).
 * Maps each shadowed `toolName:action` to its canonical workflow CLI path.
 */
export const SHADOWED_ACTION_ALIASES: Readonly<Record<string, string>> = {
  "comments_manage:create": "comments post",
  "bindings_manage:remove": "bindings delete",
  "rules_inspect:get": "rules status",
  "rules_inspect:roles": "roles list",
  "rules_manage:set_roles": "roles set",
};

export const SHADOWED_ACTIONS: ReadonlySet<string> = new Set(Object.keys(SHADOWED_ACTION_ALIASES));

/** Curated concise summaries for expanded `toolName:action` subcommands. */
export const ACTION_SUMMARIES: Readonly<Record<string, string>> = {
  "org_manage:set_theme": "Set or reset the organization's default page theme",
  "teams_manage:create": "Create a new organization team",
  "teams_manage:update": "Update an organization team's name or description",
  "teams_manage:delete": "Delete an organization team",
  "teams_manage:add_member": "Add an organization member to a team",
  "teams_manage:remove_member": "Remove a member from an organization team",
  "teams_manage:set_member_role": "Update a team member's role (member or maintainer)",
  "inbox_manage:notify": "Post an unread notification to an inbox",
  "inbox_manage:mark_read": "Mark inbox events as read",
  "inbox_manage:archive": "Archive inbox events",
  "inbox_manage:star": "Star a database in your workspace",
  "inbox_manage:unstar": "Remove a database from your workspace stars",
  "inbox_manage:mute": "Mute notifications for a database",
  "inbox_manage:unmute": "Unmute notifications for a database",
  "database_manage:create": "Create a new isolated database",
  "database_manage:clone": "Clone an existing database",
  "database_manage:update": "Update database metadata, folder assignment, or template settings",
  "database_manage:delete": "Permanently delete a database",
  "database_manage:checkpoint": "Save a database restore checkpoint",
  "database_manage:rollback": "Restore a database to a previous checkpoint",
  "database_manage:record_deploy": "Record the Git commit SHA deployed to a database",
  "database_manage:folder_create": "Create a shared database folder",
  "database_manage:folder_rename": "Rename a shared database folder",
  "database_manage:folder_delete": "Delete a shared database folder (unfiles its databases)",
  "rules_inspect:plan": "Validate draft Security Rules and index settings without applying",
  "rules_inspect:test": "Simulate a Security Rules check for a method and path",
  "rules_inspect:audit": "Audit active Security Rules for errors and overly broad access",
  "rules_manage:apply": "Apply Security Rules and index settings to a database",
  "pages_manage:list": "List hosted pages in flamingo:pages",
  "pages_manage:get": "Fetch a single hosted page",
  "pages_manage:create": "Create a new hosted page in flamingo:pages",
  "pages_manage:update": "Update a hosted page's content, title, or slug",
  "pages_manage:delete": "Delete a hosted page from flamingo:pages",
  "comments_manage:list": "List comment threads in flamingo:comments",
  "comments_manage:get": "Fetch a single comment thread",
  "comments_manage:reply": "Reply to an existing comment thread",
  "comments_manage:resolve": "Mark a comment thread as resolved",
  "comments_manage:reopen": "Reopen a resolved comment thread",
  "comments_manage:delete": "Delete a comment thread or reply",
  "browser_tabs:list": "List open preview browser tabs",
  "browser_tabs:new": "Open a new preview browser tab",
  "browser_tabs:select": "Switch to a preview browser tab by index",
  "browser_tabs:close": "Close a preview browser tab",
  "apis_manage:list": "List installed outside APIs in flamingo:apis",
  "apis_manage:install": "Install or update an outside API declaration in flamingo:apis",
  "apis_manage:remove": "Uninstall an outside API from flamingo:apis",
  "apis_manage:request_secret": "Mint a one-time link for a database owner to enter a secret",
  "connections_manage:create": "Create an organization API connection",
  "connections_manage:rotate": "Rotate an API connection's stored credential",
  "connections_manage:maintainers": "Update the maintainer list for an API connection",
  "connections_manage:grant": "Approve a database's access request for an API connection",
  "connections_manage:revoke": "Revoke an active database grant on an API connection",
  "connections_manage:suspend": "Suspend traffic through an API connection",
  "connections_manage:resume": "Resume a suspended API connection",
  "connections_manage:delete": "Permanently delete a retired API connection",
  "connections_manage:test": "Run a safe read-only connectivity probe on an API connection",
  "connections_manage:disconnect": "Disconnect your personal OAuth account across all databases",
  "connections_manage:disconnect_here": "Disconnect your personal OAuth account for one database",
  "connections_manage:discover": "Discover OIDC/OAuth metadata for a custom API issuer",
  "bindings_manage:list": "List installed stored bindings in flamingo:bindings",
  "bindings_manage:get": "Fetch a stored binding's definition and source",
  "bindings_manage:install": "Install or replace a stored binding in flamingo:bindings",
  "view_edit:start": "Start a live text edit preview on a shared page element",
  "view_edit:set": "Replace the active shared edit draft with text",
  "view_edit:append": "Append text to the active shared edit draft",
  "view_edit:finish": "Finish and keep the live edit preview in the shared tab",
  "view_edit:cancel": "Cancel and discard the unfinished live edit preview",
  "sessions_manage:create": "Create a new agent session",
  "sessions_manage:get": "Inspect an agent session by ID",
  "sessions_manage:add_participant": "Add a human participant to an agent session",
  "sessions_manage:remove_participant": "Remove a human participant from an agent session",
  "sessions_manage:close": "Close an active agent session",
};

const fieldsSet = (...names: string[]): ReadonlySet<string> => new Set(names);

/**
 * Per-action field allowlist for every bundled action-dispatched MCP tool so each expanded
 * subcommand's `--help` and `schema` only expose fields that actually apply to that action.
 */
export const ACTION_ALLOWED_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  "org_manage:set_theme": fieldsSet("theme"),

  "teams_manage:create": fieldsSet("slug", "name", "description", "color", "external"),
  "teams_manage:update": fieldsSet("teamId", "slug", "name", "description", "color", "external"),
  "teams_manage:delete": fieldsSet("teamId"),
  "teams_manage:add_member": fieldsSet("teamId", "userId", "role"),
  "teams_manage:remove_member": fieldsSet("teamId", "userId"),
  "teams_manage:set_member_role": fieldsSet("teamId", "userId", "role"),

  "inbox_manage:notify": fieldsSet("title", "body", "databaseId", "href", "recipientUserId", "dedupeKey"),
  "inbox_manage:mark_read": fieldsSet("eventId", "upToSeq", "all", "unread", "databaseId", "kinds"),
  "inbox_manage:archive": fieldsSet("eventId", "archived", "allRead", "databaseId", "kinds"),
  "inbox_manage:star": fieldsSet("databaseId"),
  "inbox_manage:unstar": fieldsSet("databaseId"),
  "inbox_manage:mute": fieldsSet("databaseId"),
  "inbox_manage:unmute": fieldsSet("databaseId"),

  "database_manage:create": fieldsSet("name", "id", "template", "folderId"),
  "database_manage:clone": fieldsSet("databaseId", "name", "id", "folderId"),
  "database_manage:update": fieldsSet("databaseId", "databaseIds", "name", "slug", "folderId", "template"),
  "database_manage:delete": fieldsSet("databaseId", "confirmDatabaseId"),
  "database_manage:checkpoint": fieldsSet("databaseId", "label"),
  "database_manage:rollback": fieldsSet("databaseId", "checkpointId"),
  "database_manage:record_deploy": fieldsSet("databaseId", "commit", "ref", "allowNonDescendant"),
  "database_manage:folder_create": fieldsSet("name"),
  "database_manage:folder_rename": fieldsSet("folderId", "name"),
  "database_manage:folder_delete": fieldsSet("folderId"),

  "rules_inspect:get": fieldsSet("databaseId"),
  "rules_inspect:plan": fieldsSet("databaseId", "bundle"),
  "rules_inspect:test": fieldsSet("databaseId", "method", "path", "rules", "auth", "resource", "requestData"),
  "rules_inspect:audit": fieldsSet("databaseId"),
  "rules_inspect:roles": fieldsSet("databaseId"),

  "rules_manage:apply": fieldsSet("databaseId", "bundle", "idempotencyKey"),
  "rules_manage:set_roles": fieldsSet("databaseId", "principalId", "roles"),

  "pages_manage:list": fieldsSet("databaseId"),
  "pages_manage:get": fieldsSet("databaseId", "id", "route", "slug"),
  "pages_manage:create": fieldsSet(
    "databaseId",
    "id",
    "title",
    "slug",
    "route",
    "body",
    "assetId",
    "contentType",
    "cacheControl",
    "spaFallback",
    "hideChrome",
    "theme",
    "ignoreHtmlErrors",
  ),
  "pages_manage:update": fieldsSet(
    "databaseId",
    "id",
    "targetRoute",
    "targetSlug",
    "title",
    "slug",
    "route",
    "body",
    "assetId",
    "contentType",
    "cacheControl",
    "spaFallback",
    "hideChrome",
    "theme",
    "ifVersion",
    "ignoreHtmlErrors",
  ),
  "pages_manage:delete": fieldsSet("databaseId", "id", "route", "slug"),

  "comments_manage:list": fieldsSet("databaseId", "route", "status", "mention", "limit"),
  "comments_manage:get": fieldsSet("databaseId", "threadId"),
  "comments_manage:create": fieldsSet("databaseId", "route", "body", "quote"),
  "comments_manage:reply": fieldsSet("databaseId", "threadId", "body"),
  "comments_manage:resolve": fieldsSet("databaseId", "threadId"),
  "comments_manage:reopen": fieldsSet("databaseId", "threadId"),
  "comments_manage:delete": fieldsSet("databaseId", "threadId", "replyId"),

  "browser_tabs:list": fieldsSet("sessionId"),
  "browser_tabs:new": fieldsSet("sessionId", "databaseId", "route", "html", "url", "asRoles", "asUser"),
  "browser_tabs:select": fieldsSet("sessionId", "index"),
  "browser_tabs:close": fieldsSet("sessionId", "index"),

  "apis_manage:list": fieldsSet("databaseId"),
  "apis_manage:install": fieldsSet("databaseId", "id", "api"),
  "apis_manage:remove": fieldsSet("databaseId", "id"),
  "apis_manage:request_secret": fieldsSet("databaseId", "path", "field", "label"),

  "connections_manage:create": fieldsSet("name", "registration", "secret", "preset", "authMode", "clientId"),
  "connections_manage:rotate": fieldsSet("name", "revision", "secret"),
  "connections_manage:maintainers": fieldsSet("name", "revision", "members"),
  "connections_manage:grant": fieldsSet("name", "revision", "databaseId", "api", "generation", "automated"),
  "connections_manage:revoke": fieldsSet("name", "revision", "grant"),
  "connections_manage:suspend": fieldsSet("name", "revision"),
  "connections_manage:resume": fieldsSet("name", "revision"),
  "connections_manage:delete": fieldsSet("name", "revision"),
  "connections_manage:test": fieldsSet("name", "revision"),
  "connections_manage:disconnect": fieldsSet("name"),
  "connections_manage:disconnect_here": fieldsSet("name", "databaseId", "api"),
  "connections_manage:discover": fieldsSet("issuer"),

  "bindings_manage:list": fieldsSet("databaseId"),
  "bindings_manage:get": fieldsSet("databaseId", "name"),
  "bindings_manage:install": fieldsSet("databaseId", "name", "binding"),
  "bindings_manage:remove": fieldsSet("databaseId", "name"),

  "view_edit:start": fieldsSet("databaseId", "name", "ref", "selector"),
  "view_edit:set": fieldsSet("databaseId", "name", "text", "stream"),
  "view_edit:append": fieldsSet("databaseId", "name", "text"),
  "view_edit:finish": fieldsSet("databaseId", "name"),
  "view_edit:cancel": fieldsSet("databaseId", "name"),

  "sessions_manage:create": fieldsSet("databaseId", "sessionId", "agentId", "participants", "metadata"),
  "sessions_manage:get": fieldsSet("databaseId", "sessionId"),
  "sessions_manage:add_participant": fieldsSet("databaseId", "sessionId", "participantId"),
  "sessions_manage:remove_participant": fieldsSet("databaseId", "sessionId", "participantId"),
  "sessions_manage:close": fieldsSet("databaseId", "sessionId"),
};

/** Return the allowed input field names for a bundled `toolName:action`, or `undefined` if unscoped. */
export function allowedFieldsForAction(toolName: string, action: string): ReadonlySet<string> | undefined {
  return ACTION_ALLOWED_FIELDS[`${toolName}:${action}`];
}

export function formatActionSummary(command: ServerCommandSpec, fixedAction: string): string {
  const curated = ACTION_SUMMARIES[`${command.name}:${fixedAction}`];
  if (curated) return curated;
  const label = fixedAction.replaceAll("_", " ").replace(/^[a-z]/, (c) => c.toUpperCase());
  return `${label} (${command.title})`;
}

export const CATEGORY_BY_GROUP: Record<string, CliCommandCategory> = {
  project: "Project Sync (flamingo.jsonc)",
  records: "Records",
  poll: "Realtime Watch",
  rules: "Security Rules & Indexes",
  assets: "Assets",
  apis: "Outside APIs & Secrets",
  connections: "Outside APIs & Secrets",
  code: "Code & Bindings",
  bindings: "Code & Bindings",
  pages: "Hosted Sites (flamingo:pages)",
  comments: "Hosted Sites (flamingo:pages)",
  docs: "Docs & Agent Skills (Offline)",
  logs: "Logs & Errors",
  browser: "Preview Browser",
};
