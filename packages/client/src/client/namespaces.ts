import type {
  ActiveRulesBundle,
  AuditLogQueryInput,
  AuditLogQueryResponse,
  CheckpointRecord,
  CreateSiteInput,
  SiteFolder,
  SiteMeta,
  SiteSummary,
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
    /** Create a new isolated site in this organization. */
    createSite: (input: CreateSiteInput): Promise<SiteMeta> =>
      transport.withOrg((org) => org.createSite(input)),
    deleteSite: (input: {
      siteId: string;
      confirmSiteId: string;
    }): Promise<{ deleted: true; siteId: string }> =>
      transport.withOrg((org) => org.deleteSite(input)),
    renameSite: (input: { siteId: string; name: string }): Promise<SiteMeta> =>
      transport.withOrg((org) => org.renameSite(input)),
    siteSummary: (siteId: string): Promise<SiteSummary> =>
      transport.withOrg((org) => org.siteSummary({ siteId })),
    createFolder: (input: { name: string }): Promise<SiteFolder> =>
      transport.withOrg((org) => org.createFolder(input)),
    renameFolder: (input: { folderId: string; name: string }): Promise<SiteFolder> =>
      transport.withOrg((org) => org.renameFolder(input)),
    deleteFolder: (input: { folderId: string }): Promise<{ deleted: true; folderId: string }> =>
      transport.withOrg((org) => org.deleteFolder(input)),
    moveSite: (input: { siteId: string; folderId: string | null }): Promise<SiteMeta> =>
      transport.withOrg((org) => org.moveSite(input)),
    moveSites: (input: {
      siteIds: string[];
      folderId: string | null;
    }): Promise<{ moved: SiteMeta[]; folderId: string | null }> =>
      transport.withOrg((org) => org.moveSites(input)),
    auditLog: (input?: AuditLogQueryInput): Promise<AuditLogQueryResponse> =>
      transport.withOrg((org) => org.auditLog(input)),
    usageReport: (siteId?: string): Promise<UsageReport> =>
      transport.withOrg((org) => org.usageReport(siteId ? { siteId } : undefined)),
  };
}

export function createAdminNamespace(transport: FlamingoTransport) {
  return {
    rulesGet: (): Promise<ActiveRulesBundle> => transport.withDatabase((db) => db.admin().rulesGet()),
    rulesTest: (input: RulesTestInput) => transport.withDatabase((db) => db.admin().rulesTest(input)),
    securityAudit: (): Promise<SecurityAuditReport> =>
      transport.withDatabase((db) => db.admin().securityAudit()),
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
