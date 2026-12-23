import { z } from "zod";
import { MAX_QUERY_LIMIT } from "../limits.ts";
import type { PrincipalType } from "./auth.ts";

/* ----------------------------- Audit Log ----------------------------- */

const AUDIT_ACTIONS = [
  "database.create",
  "database.rename",
  "database.slug",
  "database.move",
  "database.delete",
  "database.clone",
  "database.template.set",
  "database.template.unset",
  "folder.create",
  "folder.rename",
  "folder.delete",
  "folder.role.set",
  "org.access.set",
  "org.theme.set",
  "org.theme.reset",
  "api_key.create",
  "api_key.revoke",
  "agent.register",
  "device_login.create",
  "device_login.revoke",
  "rules.apply",
  "role.set",
  "checkpoint.create",
  "checkpoint.rollback",
  "pages.publish",
  "pages.delete",
  "connection.manage",
  "apis.install",
  "apis.remove",
  "bindings.install",
  "bindings.remove",
  "git.push",
  "git.deploy",
] as const;

const AuditActionSchema = z.enum(AUDIT_ACTIONS);
export type AuditAction = z.infer<typeof AuditActionSchema>;

const AUDIT_RESOURCE_TYPES = [
  "database",
  "folder",
  "org",
  "api_key",
  "device_login",
  "agent",
  "rules",
  "role",
  "checkpoint",
  "page",
  "api",
  "binding",
  "git",
] as const;
const AuditResourceTypeSchema = z.enum(AUDIT_RESOURCE_TYPES);
export type AuditResourceType = z.infer<typeof AuditResourceTypeSchema>;

const AUDIT_SOURCES = ["console", "mcp", "rpc", "api", "system"] as const;
const AuditSourceSchema = z.enum(AUDIT_SOURCES);
export type AuditSource = z.infer<typeof AuditSourceSchema>;

export interface AuditActor {
  id: string | null;
  type: PrincipalType | "system";
  name?: string | null;
  /** Pairwise Bouncer `sub` of the admin acting via RFC 8693 `act` impersonation, when present. */
  impersonatedBy?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  agentKind?: "coding" | "runtime" | null;
  sessionId?: string | null;
  participants?: string[];
  source?: AuditSource;
}

export interface AuditLogEntry {
  id: string;
  orgId: string;
  /** Set on entries from a sharded per-database audit log (or when scoped to one database). */
  databaseId?: string | null;
  action: AuditAction;
  resourceType: AuditResourceType;
  resourceId: string;
  resourceName: string | null;
  actor: AuditActor;
  details: Record<string, unknown>;
  createdAt: string;
  ts: number;
}

export const AuditLogQuerySchema = z.object({
  action: AuditActionSchema.optional(),
  resourceType: AuditResourceTypeSchema.optional(),
  resourceId: z.string().min(1).optional(),
  actorId: z.string().min(1).optional(),
  since: z.string().min(1).optional(),
  until: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(MAX_QUERY_LIMIT).default(50),
  cursor: z.string().min(1).nullable().optional(),
});
export type AuditLogQueryInput = z.input<typeof AuditLogQuerySchema>;

export interface AuditLogQueryResponse {
  entries: AuditLogEntry[];
  nextCursor: string | null;
}
