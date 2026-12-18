import {
  AuditLogQuerySchema,
  FlamingoError,
  type AuditAction,
  type AuditActor,
  type AuditLogEntry,
  type AuditLogQueryInput,
  type AuditLogQueryResponse,
  type AuditResourceType,
} from "@flamingo/protocol";
import type { DataCodec } from "./data-codec.ts";

// Both actors use the same table, with different index names in existing databases.
function auditSchema(index: "idx_db_audit_log" | "idx_audit_log"): string {
  return `
    CREATE TABLE IF NOT EXISTS _audit_log (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      resource_name TEXT,
      actor_id TEXT,
      actor_type TEXT NOT NULL,
      actor_name TEXT,
      agent_id TEXT,
      agent_name TEXT,
      agent_kind TEXT,
      session_id TEXT,
      source TEXT,
      actor_json TEXT NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ${index}_ts ON _audit_log (ts DESC, id DESC);
    CREATE INDEX IF NOT EXISTS ${index}_action ON _audit_log (action, ts DESC, id DESC);
    CREATE INDEX IF NOT EXISTS ${index}_resource ON _audit_log (resource_id, ts DESC, id DESC);
    CREATE INDEX IF NOT EXISTS ${index}_actor ON _audit_log (actor_id, ts DESC, id DESC);
  `;
}

export const DATABASE_AUDIT_SQL = auditSchema("idx_db_audit_log");
export const ORG_AUDIT_SQL = auditSchema("idx_audit_log");

export interface AuditEntryInput {
  action: AuditAction;
  resourceType: AuditResourceType;
  resourceId: string;
  resourceName?: string | null;
  actor: AuditActor;
  details?: Record<string, unknown>;
  nowIso?: string;
}

type AuditRow = {
  id: string;
  action: AuditAction;
  resource_type: AuditResourceType;
  resource_id: string;
  resource_name: SqlStorageValue;
  actor_json: SqlStorageValue;
  details_json: SqlStorageValue;
  created_at: string;
  ts: number;
};

interface AuditColumns {
  encodeText(column: "resource_name" | "actor_name" | "agent_name", id: string, value: string | null): SqlStorageValue;
  encodeJson(column: "actor_json" | "details_json", id: string, value: unknown): SqlStorageValue;
  decode(row: AuditRow): Pick<AuditLogEntry, "resourceName" | "actor" | "details">;
}

export const orgAuditColumns: AuditColumns = {
  encodeText: (_column, _id, value) => value,
  encodeJson: (_column, _id, value) => JSON.stringify(value),
  decode: (row) => ({
    resourceName: row.resource_name as string | null,
    actor: JSON.parse(row.actor_json as string) as AuditActor,
    details: JSON.parse(row.details_json as string) as Record<string, unknown>,
  }),
};

/** Only database audit rows may contain legacy sealed columns. */
export function databaseAuditColumns(codec: DataCodec): AuditColumns {
  const columns = {
    resource_name: codec.column("_audit_log", "resource_name"),
    actor_name: codec.column("_audit_log", "actor_name"),
    agent_name: codec.column("_audit_log", "agent_name"),
    actor_json: codec.column("_audit_log", "actor_json"),
    details_json: codec.column("_audit_log", "details_json"),
  };
  return {
    encodeText: (column, id, value) => columns[column].encodeText(id, value),
    encodeJson: (column, id, value) => columns[column].encodeJson(id, value),
    decode: (row) => ({
      resourceName: columns.resource_name.decodeText(row.id, row.resource_name),
      actor: columns.actor_json.decodeJson<AuditActor>(row.id, row.actor_json)!,
      details: columns.details_json.decodeJson<Record<string, unknown>>(row.id, row.details_json) ?? {},
    }),
  };
}

/** The caller owns authorization and the transaction containing each audit write. */
export class AuditLogStore {
  constructor(
    private readonly sql: SqlStorage,
    private readonly createId: (ts: number) => string,
    private readonly columns: AuditColumns,
  ) {}

  recordSync(entry: AuditEntryInput): void {
    const ts = entry.nowIso ? Date.parse(entry.nowIso) || Date.now() : Date.now();
    const createdAt = entry.nowIso ?? new Date(ts).toISOString();
    const id = this.createId(ts);
    const actor: AuditActor = {
      id: entry.actor.id ?? null,
      type: entry.actor.type ?? "system",
      ...(entry.actor.name ? { name: entry.actor.name } : {}),
      ...(entry.actor.agentId ? { agentId: entry.actor.agentId } : {}),
      ...(entry.actor.agentName ? { agentName: entry.actor.agentName } : {}),
      ...(entry.actor.agentKind ? { agentKind: entry.actor.agentKind } : {}),
      ...(entry.actor.sessionId ? { sessionId: entry.actor.sessionId } : {}),
      ...(entry.actor.participants?.length ? { participants: entry.actor.participants } : {}),
      ...(entry.actor.source ? { source: entry.actor.source } : {}),
    };
    this.sql.exec(
      `INSERT INTO _audit_log
       (id, action, resource_type, resource_id, resource_name, actor_id, actor_type, actor_name, agent_id, agent_name, agent_kind, session_id, source, actor_json, details_json, created_at, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      entry.action,
      entry.resourceType,
      entry.resourceId,
      this.columns.encodeText("resource_name", id, entry.resourceName ?? null),
      actor.id,
      actor.type,
      this.columns.encodeText("actor_name", id, actor.name ?? null),
      actor.agentId ?? null,
      this.columns.encodeText("agent_name", id, actor.agentName ?? null),
      actor.agentKind ?? null,
      actor.sessionId ?? null,
      actor.source ?? null,
      this.columns.encodeJson("actor_json", id, actor),
      this.columns.encodeJson("details_json", id, entry.details ?? {}),
      createdAt,
      ts,
    );
  }

  querySync(scope: { orgId: string; databaseId?: string }, input?: AuditLogQueryInput): AuditLogQueryResponse {
    const parsed = AuditLogQuerySchema.safeParse(input ?? {});
    if (!parsed.success) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid audit log query: ${parsed.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; ")}`,
      );
    }
    const q = parsed.data;
    const where: string[] = [];
    const params: SqlStorageValue[] = [];

    if (q.action) {
      where.push("action = ?");
      params.push(q.action);
    }
    if (q.resourceType) {
      where.push("resource_type = ?");
      params.push(q.resourceType);
    }
    if (q.resourceId) {
      where.push("resource_id = ?");
      params.push(q.resourceId);
    }
    if (q.actorId) {
      where.push("(actor_id = ? OR agent_id = ?)");
      params.push(q.actorId, q.actorId);
    }
    if (q.since) {
      const sinceMs = Date.parse(q.since);
      if (Number.isNaN(sinceMs)) {
        throw new FlamingoError("INVALID_QUERY", "'since' must be a valid ISO timestamp.");
      }
      where.push("ts >= ?");
      params.push(sinceMs);
    }
    if (q.until) {
      const untilMs = Date.parse(q.until);
      if (Number.isNaN(untilMs)) {
        throw new FlamingoError("INVALID_QUERY", "'until' must be a valid ISO timestamp.");
      }
      where.push("ts <= ?");
      params.push(untilMs);
    }
    if (q.cursor) {
      const sep = q.cursor.indexOf(":");
      const cursorTs = sep > 0 ? Number(q.cursor.slice(0, sep)) : NaN;
      const cursorId = sep > 0 ? q.cursor.slice(sep + 1) : "";
      if (!Number.isFinite(cursorTs) || !cursorId) {
        throw new FlamingoError("INVALID_QUERY", "Invalid audit log cursor.");
      }
      where.push("(ts < ? OR (ts = ? AND id < ?))");
      params.push(cursorTs, cursorTs, cursorId);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const limitPlusOne = q.limit + 1;
    const rows = this.sql
      .exec<AuditRow>(
        `SELECT id, action, resource_type, resource_id, resource_name, actor_json, details_json, created_at, ts
         FROM _audit_log
         ${whereSql}
         ORDER BY ts DESC, id DESC
         LIMIT ?`,
        ...params,
        limitPlusOne,
      )
      .toArray();

    const hasMore = rows.length > q.limit;
    const slice = hasMore ? rows.slice(0, q.limit) : rows;
    const last = slice[slice.length - 1];
    return {
      entries: slice.map((r) => ({
        id: r.id,
        ...scope,
        action: r.action,
        resourceType: r.resource_type,
        resourceId: r.resource_id,
        ...this.columns.decode(r),
        createdAt: r.created_at,
        ts: Number(r.ts),
      })),
      nextCursor: hasMore && last ? `${last.ts}:${last.id}` : null,
    };
  }
}
