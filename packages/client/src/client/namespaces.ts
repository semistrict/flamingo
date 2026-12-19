import type {
  ActiveRulesBundle,
  AgentSessionRecord,
  AuditLogQueryInput,
  AuditLogQueryResponse,
  CheckpointRecord,
  CloneDatabaseInput,
  ClonedDatabase,
  CreateDatabaseInput,
  DatabaseFolder,
  DatabaseMeta,
  DatabaseRulesBundle,
  DatabaseSummary,
  DatabaseTemplateInfo,
  DatabaseTemplateInput,
  LogsQueryInput,
  LogsQueryResponse,
  LogsWatchInput,
  LogsWatchResponse,
  OrgOverview,
  RulesTestInput,
  SecurityAuditReport,
  UsageReport,
} from "@flamingo/protocol";
import type { FlamingoTransport } from "../transport.ts";

export function createOrgNamespace(transport: FlamingoTransport) {
  return {
    overview: (): Promise<OrgOverview> => transport.withOrg((org) => org.overview()),
    /** Create a database; `template` (featured slug or `orgId/databaseId`) copies a template into it. */
    createDatabase: (input: CreateDatabaseInput): Promise<DatabaseMeta> =>
      transport.withOrg((org) => org.createDatabase(input)),
    /** Copy a database you develop into a new one in this organization (rules, documents, files). */
    cloneDatabase: (input: CloneDatabaseInput): Promise<ClonedDatabase> =>
      transport.withOrg((org) => org.cloneDatabase(input)),
    listTemplates: (): Promise<DatabaseTemplateInfo[]> => transport.withOrg((org) => org.listTemplates()),
    deleteDatabase: (input: {
      databaseId: string;
      confirmDatabaseId: string;
    }): Promise<{ deleted: true; databaseId: string }> =>
      transport.withOrg((org) => org.deleteDatabase(input)),
    renameDatabase: (input: { databaseId: string; name: string }): Promise<DatabaseMeta> =>
      transport.withOrg((org) => org.renameDatabase(input)),
    databaseSummary: (databaseId: string): Promise<DatabaseSummary> =>
      transport.withOrg((org) => org.databaseSummary({ databaseId })),
    createFolder: (input: { name: string }): Promise<DatabaseFolder> =>
      transport.withOrg((org) => org.createFolder(input)),
    renameFolder: (input: { folderId: string; name: string }): Promise<DatabaseFolder> =>
      transport.withOrg((org) => org.renameFolder(input)),
    deleteFolder: (input: { folderId: string }): Promise<{ deleted: true; folderId: string }> =>
      transport.withOrg((org) => org.deleteFolder(input)),
    moveDatabase: (input: { databaseId: string; folderId: string | null }): Promise<DatabaseMeta> =>
      transport.withOrg((org) => org.moveDatabase(input)),
    moveDatabases: (input: {
      databaseIds: string[];
      folderId: string | null;
    }): Promise<{ moved: DatabaseMeta[]; folderId: string | null }> =>
      transport.withOrg((org) => org.moveDatabases(input)),
    auditLog: (input?: AuditLogQueryInput): Promise<AuditLogQueryResponse> =>
      transport.withOrg((org) => org.auditLog(input)),
    usageReport: (databaseId?: string): Promise<UsageReport> =>
      transport.withOrg((org) => org.usageReport(databaseId ? { databaseId } : undefined)),
  };
}

export function createAdminNamespace(transport: FlamingoTransport) {
  return {
    rulesGet: (): Promise<ActiveRulesBundle> => transport.withDatabase((db) => db.admin().rulesGet()),
    rulesPlan: (bundle: DatabaseRulesBundle) =>
      transport.withDatabase((db) => db.admin().rulesPlan(bundle)),
    rulesApply: (bundle: DatabaseRulesBundle, opts?: { idempotencyKey?: string }) =>
      transport.withDatabase((db) => db.admin().rulesApply(bundle, opts)),
    rulesTest: (input: RulesTestInput) => transport.withDatabase((db) => db.admin().rulesTest(input)),
    securityAudit: (): Promise<SecurityAuditReport> =>
      transport.withDatabase((db) => db.admin().securityAudit()),
    templateGet: (): Promise<DatabaseTemplateInfo | null> =>
      transport.withDatabase((db) => db.admin().templateGet()),
    /** Share this database as an organization template (`null` stops sharing). */
    templateSet: (template: DatabaseTemplateInput | null): Promise<DatabaseTemplateInfo | null> =>
      transport.withDatabase((db) => db.admin().templateSet(template)),
    setRole: (principalId: string, roles: string[]) =>
      transport.withDatabase((db) => db.admin().setRole(principalId, roles)),
    listRoles: () => transport.withDatabase((db) => db.admin().listRoles()),
    checkpoint: (label?: string): Promise<CheckpointRecord> =>
      transport.withDatabase((db) => db.admin().checkpoint(label)),
    rollback: (checkpointId: string) =>
      transport.withDatabase((db) => db.admin().rollback(checkpointId)),
    auditLog: (input?: AuditLogQueryInput): Promise<AuditLogQueryResponse> =>
      transport.withDatabase((db) => db.admin().auditLog(input)),
    /** This database's log (page console output, failed requests, outside API failures), newest first. */
    logs: (input?: LogsQueryInput): Promise<LogsQueryResponse> =>
      transport.withDatabase((db) => db.admin().logs(input)),
    /** Follow the log: entries after `afterSeq`, waiting up to `timeoutMs` for one. */
    watchLogs: (input?: LogsWatchInput): Promise<LogsWatchResponse> =>
      transport.withDatabase((db) => db.admin().watchLogs(input)),
  };
}

export function createSessionsNamespace(transport: FlamingoTransport) {
  return {
    create: (input: {
      id?: string;
      agentId: string;
      participants?: string[];
      metadata?: Record<string, unknown>;
    }): Promise<AgentSessionRecord> =>
      transport.withDatabase((db) =>
        db.createSession({
          id: input.id,
          agentId: input.agentId,
          participants: input.participants ?? [],
          metadata: input.metadata ?? {},
        }),
      ),
    get: (sessionId: string): Promise<AgentSessionRecord> =>
      transport.withDatabase((db) => db.getSession(sessionId)),
    addParticipant: (sessionId: string, participantId: string): Promise<AgentSessionRecord> =>
      transport.withDatabase((db) => db.addSessionParticipant(sessionId, participantId)),
    removeParticipant: (sessionId: string, participantId: string): Promise<AgentSessionRecord> =>
      transport.withDatabase((db) => db.removeSessionParticipant(sessionId, participantId)),
    close: (sessionId: string): Promise<AgentSessionRecord> =>
      transport.withDatabase((db) => db.closeSession(sessionId)),
  };
}
