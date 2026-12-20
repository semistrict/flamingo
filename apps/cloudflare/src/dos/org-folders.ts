import type {
  AuditActor,
  DatabaseFolder,
  DatabaseMeta,
  FolderRoleGrant,
  InheritedRoleGrant,
  OrgDefaultDbAccess,
} from "@flamingo/protocol";
import {
  createFolder,
  deleteFolder,
  getFolder,
  listFoldersSync,
  renameFolder,
} from "./folders/crud.ts";
import {
  dispatchInheritedRoleSync,
  drainInheritedRoleSyncOutbox,
  enqueueAllDatabasesInheritedRoleSyncSync,
  enqueueInheritedRoleSyncSync,
  getEffectiveInheritedRolesForDatabaseSync,
  getInheritedRolesForDatabaseSync,
  hasPendingInheritedRoleSync,
  syncDatabaseNowOrRetry,
} from "./folders/inherited-sync.ts";
import { moveDatabase, moveDatabases } from "./folders/move.ts";
import { listFolderRoles, revokeDeletedTeam, revokeDeletedTeamSync, setFolderRole } from "./folders/roles.ts";
import {
  assertFolderExistsSync,
  createOrgFoldersRuntimeState,
  findFolderByIdSync,
  INHERITED_ROLE_SYNC_BATCH_LIMIT,
  type OrgFolderRow,
  type OrgFoldersDependencies,
  type OrgFoldersRuntimeState,
} from "./folders/types.ts";

export {
  FOLDER_TABLES_SQL,
  type OrgFolderRow,
  type OrgFoldersDependencies,
} from "./folders/types.ts";

/**
 * Org-local database folder store (`_folders`) and database-to-folder move coordinator.
 * Keeps every mutation atomic inside `transactionSync()` and mirrors cross-DO audit/activity
 * notifications only after the SQLite transaction commits.
 */
export class OrgFoldersStore {
  private readonly state: OrgFoldersRuntimeState = createOrgFoldersRuntimeState();

  constructor(private readonly deps: OrgFoldersDependencies) {}

  findByIdSync(folderId: string): OrgFolderRow | null {
    return findFolderByIdSync(this.deps.sql, folderId);
  }

  assertExistsSync(folderId: string): OrgFolderRow {
    return assertFolderExistsSync(this.deps.sql, folderId);
  }

  listSync(
    orgId: string,
    visibleDatabaseFolderIds?: ReadonlySet<string | null | undefined> | null,
  ): DatabaseFolder[] {
    return listFoldersSync(this.deps.sql, orgId, visibleDatabaseFolderIds);
  }

  getFolder(folderId: string): DatabaseFolder | null {
    return getFolder(this.deps, folderId);
  }

  listFolders(): DatabaseFolder[] {
    return this.listSync(this.deps.getOrgId());
  }

  listFolderRoles(folderId: string): FolderRoleGrant[] {
    return listFolderRoles(this.deps.sql, folderId);
  }

  getEffectiveInheritedRolesForDatabaseSync(
    folderId: string | null,
    defaultDbAccess: OrgDefaultDbAccess,
  ): InheritedRoleGrant[] {
    return getEffectiveInheritedRolesForDatabaseSync(this.deps.sql, folderId, defaultDbAccess);
  }

  getInheritedRolesForDatabaseSync(
    databaseId: string,
  ): { generation: number; grants: InheritedRoleGrant[] } {
    return getInheritedRolesForDatabaseSync(this.deps, databaseId);
  }

  enqueueInheritedRoleSyncSync(databaseIds: readonly string[], nowMs = Date.now()): number {
    return enqueueInheritedRoleSyncSync(this.deps.sql, databaseIds, nowMs);
  }

  enqueueAllDatabasesInheritedRoleSyncSync(nowMs = Date.now()): number {
    return enqueueAllDatabasesInheritedRoleSyncSync(this.deps.sql, nowMs);
  }

  hasPendingInheritedRoleSync(): boolean {
    return hasPendingInheritedRoleSync(this.deps.sql);
  }

  async dispatchInheritedRoleSync(enqueuedCount: number): Promise<void> {
    return dispatchInheritedRoleSync(this.deps, this.state, enqueuedCount);
  }

  async syncDatabaseNowOrRetry(databaseId: string): Promise<void> {
    return syncDatabaseNowOrRetry(this.deps, databaseId);
  }

  async drainInheritedRoleSyncOutbox(
    batchLimit = INHERITED_ROLE_SYNC_BATCH_LIMIT,
  ): Promise<{ synced: number; failed: number; remaining: boolean }> {
    return drainInheritedRoleSyncOutbox(this.deps, this.state, batchLimit);
  }

  async setFolderRole(input: {
    folderId: string;
    principalId: string;
    roles: string[];
    actor?: AuditActor | null;
  }): Promise<{ folderId: string; principalId: string; roles: string[] }> {
    return setFolderRole(this.deps, this.state, input);
  }

  revokeDeletedTeamSync(teamId: string, nowMs = Date.now()): number {
    return revokeDeletedTeamSync(this.deps, teamId, nowMs);
  }

  async revokeDeletedTeam(teamId: string): Promise<void> {
    return revokeDeletedTeam(this.deps, this.state, teamId);
  }

  createFolder(input: { name: string; actor?: AuditActor | null }): DatabaseFolder {
    return createFolder(this.deps, input);
  }

  async renameFolder(input: {
    folderId: string;
    name: string;
    actor?: AuditActor | null;
  }): Promise<DatabaseFolder> {
    return renameFolder(this.deps, this.state, input);
  }

  async deleteFolder(input: {
    folderId: string;
    actor?: AuditActor | null;
  }): Promise<{ deleted: true; folderId: string }> {
    return deleteFolder(this.deps, this.state, input);
  }

  async moveDatabase(input: {
    databaseId: string;
    folderId: string | null;
    actor?: AuditActor | null;
  }): Promise<DatabaseMeta> {
    return moveDatabase(this.deps, this.state, input);
  }

  async moveDatabases(input: {
    databaseIds: string[];
    folderId: string | null;
    actor?: AuditActor | null;
  }): Promise<{ moved: DatabaseMeta[]; folderId: string | null }> {
    return moveDatabases(this.deps, this.state, input);
  }
}
