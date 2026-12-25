import type { FlamingoCommandName } from "@flamingo/commands";
import type { CliCommandCategory } from "../../cli-command.ts";
import type { ServerCommandSpec } from "./types.ts";

export const OVERRIDDEN_COMMANDS: ReadonlySet<string> = new Set<FlamingoCommandName>([
  "docs_get",
  "logs_read",
  "assets_write",
  "records_get",
  "inbox_read",
  "roles_manage",
]);

/**
 * Curated `toolName:action` pairs already completely covered by a richer native workflow
 * under an idiomatic verb (still inspectable via `flamingo schema <toolName>`).
 * Maps each shadowed `toolName:action` to its canonical workflow CLI path.
 */
export const SHADOWED_ACTION_ALIASES: Readonly<Record<string, string>> = {
  "comments_manage:create": "comments post",
  "rules_inspect:get": "rules status",
  "roles_manage:list": "roles list",
  "roles_manage:set": "roles set",
};

export const SHADOWED_ACTIONS: ReadonlySet<string> = new Set(Object.keys(SHADOWED_ACTION_ALIASES));

/** Curated concise summaries for expanded `toolName:action` subcommands. */
export const ACTION_SUMMARIES: Readonly<Record<string, string>> = {
  "org_manage:set_theme": "Set or reset the organization's default site theme",
  "teams_manage:create": "Create a new organization team",
  "teams_manage:update": "Update an organization team's name or description",
  "teams_manage:delete": "Delete an organization team",
  "teams_manage:add_member": "Add an organization member to a team",
  "teams_manage:remove_member": "Remove a member from an organization team",
  "teams_manage:set_member_role": "Update a team member's role (member or maintainer)",
  "inbox_manage:notify": "Post an unread notification to an inbox",
  "inbox_manage:mark_read": "Mark inbox events as read",
  "inbox_manage:archive": "Archive inbox events",
  "inbox_manage:star": "Star a site in your workspace",
  "inbox_manage:unstar": "Remove a site from your workspace stars",
  "inbox_manage:mute": "Mute notifications for a site",
  "inbox_manage:unmute": "Unmute notifications for a site",
  "site_manage:create": "Create a new isolated site",
  "site_manage:update": "Update site metadata or folder assignment",
  "site_manage:delete": "Permanently delete a site",
  "site_manage:checkpoint": "Save a site database restore checkpoint",
  "site_manage:rollback": "Restore a site database to a previous checkpoint",
  "site_manage:publish_build": "Put a stored build of a site live again, without building",
  "site_manage:set_preview": "Make a screenshot the site's preview image in the Console",
  "site_manage:folder_create": "Create a shared site folder",
  "site_manage:folder_rename": "Rename a shared site folder",
  "site_manage:folder_delete": "Delete a shared site folder (unfiles its sites)",
  "rules_inspect:test": "Simulate a Security Rules check for a method and path",
  "rules_inspect:audit": "Audit active Security Rules for errors and overly broad access",
  "roles_manage:list": "List site-scoped roles granted to principals",
  "roles_manage:set": "Grant or replace site-scoped roles for a principal",
  "comments_manage:list": "List comment threads in flamingo:comments",
  "comments_manage:get": "Fetch a single comment thread",
  "comments_manage:reply": "Reply to an existing comment thread",
  "comments_manage:resolve": "Mark a comment thread as resolved",
  "comments_manage:reopen": "Reopen a resolved comment thread",
  "comments_manage:delete": "Delete a comment thread or reply",
  "apis_manage:list": "List deployed outside APIs and their connection status",
  "apis_manage:request_secret": "Mint a one-time link for a site owner to enter a secret",
  "connections_manage:create": "Create an organization API connection",
  "connections_manage:rotate": "Rotate an API connection's stored credential",
  "connections_manage:maintainers": "Update the maintainer list for an API connection",
  "connections_manage:grant": "Approve a site's access request for an API connection",
  "connections_manage:revoke": "Revoke an active site grant on an API connection",
  "connections_manage:suspend": "Suspend traffic through an API connection",
  "connections_manage:resume": "Resume a suspended API connection",
  "connections_manage:delete": "Permanently delete a retired API connection",
  "connections_manage:test": "Run a safe read-only connectivity probe on an API connection",
  "connections_manage:disconnect": "Disconnect your personal OAuth account across all sites",
  "connections_manage:disconnect_here": "Disconnect your personal OAuth account for one site",
  "connections_manage:discover": "Discover OIDC/OAuth metadata for a custom API issuer",
  "bindings_manage:list": "List deployed stored bindings",
  "bindings_manage:get": "Fetch a stored binding's definition and source",
  "bindings_manage:triggers": "List triggers, and how they are doing",
  "view_edit:start": "Start a live text edit preview on a shared site element",
  "view_edit:set": "Replace the active shared edit draft with text",
  "view_edit:append": "Append text to the active shared edit draft",
  "view_edit:finish": "Finish and keep the live edit preview in the shared tab",
  "view_edit:cancel": "Cancel and discard the unfinished live edit preview",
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

  "inbox_manage:notify": fieldsSet("title", "body", "siteId", "href", "recipientUserId", "dedupeKey"),
  "inbox_manage:mark_read": fieldsSet("eventId", "upToSeq", "all", "unread", "siteId", "kinds"),
  "inbox_manage:archive": fieldsSet("eventId", "archived", "allRead", "siteId", "kinds"),
  "inbox_manage:star": fieldsSet("siteId"),
  "inbox_manage:unstar": fieldsSet("siteId"),
  "inbox_manage:mute": fieldsSet("siteId"),
  "inbox_manage:unmute": fieldsSet("siteId"),

  "site_manage:create": fieldsSet("name", "id", "template", "folderId"),
  "site_manage:update": fieldsSet("siteId", "siteIds", "name", "slug", "folderId"),
  "site_manage:delete": fieldsSet("siteId", "confirmSiteId"),
  "site_manage:checkpoint": fieldsSet("siteId", "label"),
  "site_manage:rollback": fieldsSet("siteId", "checkpointId"),
  "site_manage:publish_build": fieldsSet("siteId", "buildId"),
  "site_manage:set_preview": fieldsSet("siteId", "contentBase64"),
  "site_manage:folder_create": fieldsSet("name"),
  "site_manage:folder_rename": fieldsSet("folderId", "name"),
  "site_manage:folder_delete": fieldsSet("folderId"),

  "rules_inspect:get": fieldsSet("siteId"),
  "rules_inspect:test": fieldsSet("siteId", "method", "path", "rules", "auth", "resource", "requestData"),
  "rules_inspect:audit": fieldsSet("siteId"),

  "roles_manage:list": fieldsSet("siteId"),
  "roles_manage:set": fieldsSet("siteId", "principalId", "roles"),

  "comments_manage:list": fieldsSet("siteId", "route", "status", "mention", "mine", "limit"),
  "comments_manage:get": fieldsSet("siteId", "threadId"),
  "comments_manage:create": fieldsSet("siteId", "route", "body", "quote"),
  "comments_manage:reply": fieldsSet("siteId", "threadId", "body"),
  "comments_manage:resolve": fieldsSet("siteId", "threadId"),
  "comments_manage:reopen": fieldsSet("siteId", "threadId"),
  "comments_manage:delete": fieldsSet("siteId", "threadId", "replyId"),

  "apis_manage:list": fieldsSet("siteId"),
  "apis_manage:request_secret": fieldsSet("siteId", "path", "field", "label"),

  "connections_manage:create": fieldsSet("name", "registration", "secret", "preset", "authMode", "clientId"),
  "connections_manage:rotate": fieldsSet("name", "revision", "secret"),
  "connections_manage:maintainers": fieldsSet("name", "revision", "members"),
  "connections_manage:grant": fieldsSet("name", "revision", "siteId", "api", "generation", "automated"),
  "connections_manage:revoke": fieldsSet("name", "revision", "grant"),
  "connections_manage:suspend": fieldsSet("name", "revision"),
  "connections_manage:resume": fieldsSet("name", "revision"),
  "connections_manage:delete": fieldsSet("name", "revision"),
  "connections_manage:test": fieldsSet("name", "revision"),
  "connections_manage:disconnect": fieldsSet("name"),
  "connections_manage:disconnect_here": fieldsSet("name", "siteId", "api"),
  "connections_manage:discover": fieldsSet("issuer"),

  "bindings_manage:list": fieldsSet("siteId"),
  "bindings_manage:get": fieldsSet("siteId", "name"),
  "bindings_manage:triggers": fieldsSet("siteId"),

  "view_edit:start": fieldsSet("siteId", "name", "ref", "selector"),
  "view_edit:set": fieldsSet("siteId", "name", "text", "stream"),
  "view_edit:append": fieldsSet("siteId", "name", "text"),
  "view_edit:finish": fieldsSet("siteId", "name"),
  "view_edit:cancel": fieldsSet("siteId", "name"),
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
  roles: "Security Rules & Indexes",
  assets: "Assets",
  apis: "Outside APIs & Secrets",
  connections: "Outside APIs & Secrets",
  code: "Code & Bindings",
  bindings: "Code & Bindings",
  site: "Hosted Sites",
  comments: "Hosted Sites",
  docs: "Docs & Agent Skills (Offline)",
  logs: "Logs & Errors",
};
