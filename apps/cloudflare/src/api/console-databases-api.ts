import type { Env } from "../env.ts";
import {
  handleConsoleDatabasePagesRequest,
  type ConsoleDatabasePagesResponse,
  type ConsolePageSummary,
} from "./console-pages-api.ts";
import {
  resolveOrgMembersForSession,
  type ResolvedOrgMember,
  type ResolvedTeamDetails,
  type ResolvedTeamMember,
} from "./console-teams-api.ts";
import { requireConsoleDbOwner } from "./console-databases/auth.ts";
import {
  handleConsoleDatabasesCrudRequest,
  type ConsoleDatabaseSlugResponse,
} from "./console-databases/crud.ts";
import {
  handleConsoleBindingsAndCodeRequest,
  inspectStoredBindings,
  type ConsoleBindingInfo,
  type ConsoleCodeExecuteResponse,
  type ConsoleDatabaseBindingsResponse,
} from "./console-databases/bindings-code.ts";
import {
  handleConsoleLogsAndFoldersRequest,
  handleConsoleRolesRequest,
  type DatabaseShareState,
  type FolderShareState,
  type ResolvedInheritedRoleGrant,
  type ResolvedRoleGrant,
} from "./console-databases/roles-logs.ts";

export type {
  ConsoleBindingInfo,
  ConsoleCodeExecuteResponse,
  ConsoleDatabaseBindingsResponse,
  ConsoleDatabasePagesResponse,
  ConsoleDatabaseSlugResponse,
  ConsolePageSummary,
  DatabaseShareState,
  FolderShareState,
  ResolvedInheritedRoleGrant,
  ResolvedOrgMember,
  ResolvedRoleGrant,
  ResolvedTeamDetails,
  ResolvedTeamMember,
};

export {
  handleConsoleLogsAndFoldersRequest,
  inspectStoredBindings,
  requireConsoleDbOwner,
  resolveOrgMembersForSession,
};

export async function handleConsoleDatabasesRequest(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  return (
    (await handleConsoleDatabasesCrudRequest(request, env, url)) ??
    (await handleConsoleDatabasePagesRequest(request, env, url, requireConsoleDbOwner)) ??
    (await handleConsoleBindingsAndCodeRequest(request, env, url)) ??
    (await handleConsoleRolesRequest(request, env, url))
  );
}
