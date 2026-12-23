import type { AuditActor, AuthContext, InboxDetailValue } from "@flamingo/protocol";
import { isHumanPrincipalId } from "../activity.ts";
import type { AuditLogStore } from "./audit-log.ts";
import {
  accountUser,
  denied,
  managementUser,
  type Change,
  type ConnectionConsumerInspection,
  type ConnectionStore,
  type Consumer,
  type MaintainedGrantConsumer,
} from "./connections.ts";

const CONNECTION_ACCESS_REQUEST_COOLDOWN_MS = 5 * 60 * 1000;

export const CONN_ACCESS_REQUESTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _conn_access_requests (
    requester_uid TEXT NOT NULL,
    database_id TEXT NOT NULL,
    api_id TEXT NOT NULL,
    last_requested_at INTEGER NOT NULL,
    PRIMARY KEY (requester_uid, database_id, api_id)
  );
`;

export function migrateLegacyConnectionGrantsSync(sql: SqlStorage): void {
  const grantCols = new Set(
    sql
      .exec<{ name: string }>("PRAGMA table_info(_connection_grants)")
      .toArray()
      .map((c) => c.name),
  );
  if (grantCols.has("resources_json")) {
    // Fail closed any legacy grant narrowed to specific resources so admins must re-approve under full-grant semantics.
    sql.exec(
      "DELETE FROM _connection_grants WHERE resources_json IS NOT NULL AND TRIM(resources_json) != '' AND TRIM(resources_json) != '[]'",
    );
    sql.exec("UPDATE _connection_grants SET resources_json = '[]'");
  }
  sql.exec("DROP TABLE IF EXISTS _conn_viewer_resources");
}

export interface OrgConnectionMetaRow {
  org_id: string;
  bouncer_org_id: string | null;
  app_origin: string | null;
}

export interface ApproveConnectionGrantResult {
  connectionName: string;
  grantKey: string;
  automated: boolean;
  inspection: ConnectionConsumerInspection;
}

export interface RequestConnectionAccessInput {
  databaseId: string;
  databaseTitle: string;
  apiId: string;
  connectionName: string;
  providerId?: string | null;
  requesterLabel: string;
  reason?: string | null;
  extraAdminUserIds?: string[];
  origin?: string;
}

export interface OrgConnectionsDependencies {
  /** Durable Object SQLite & transaction primitives only (never full ctx or OrgDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Audit log sub-store. */
  audit: Pick<AuditLogStore, "recordSync">;
  /** Narrow OrgDO metadata, ConnectionStore factory, workload issuer, and cross-DO/Bouncer callbacks. */
  getMetaOrNull(): Pick<OrgConnectionMetaRow, "app_origin"> | null;
  getMetaOrThrow(): OrgConnectionMetaRow;
  createConnectionStore(orgId: string, resolveWorkloadIssuer: () => string | null): ConnectionStore;
  resolveWorkloadIssuer(appOrigin: string | null | undefined, requestOrigin?: string): string | null;
  publicOrigin(): string | undefined;
  getMember(orgId: string, uid: string): Promise<{ principalType: string; roles: string[] } | null>;
  listBouncerOrgMembers(
    origin: string,
    bouncerOrgId: string,
  ): Promise<{ members: Array<{ status: string; roles: string[]; flamingoUserId: string | null }> }>;
  appendMemberInboxEvent(
    orgId: string,
    uid: string,
    event: {
      kind: "connection.manage";
      databaseId: string;
      databaseName: string;
      title: string;
      body: string;
      href: string;
      actor: AuditActor;
      details: Record<string, InboxDetailValue>;
      dedupeKey: string;
      markRead: boolean;
    },
  ): Promise<unknown>;
}

/**
 * Organization external-connections facade and access-request rate-limiter (`_conn_access_requests`)
 * for `OrgDO`. Mediates `ConnectionStore`, workload-identity issuer resolution, maintainer validation,
 * connection audit entries, and member inbox notifications behind explicit narrow dependencies.
 */
export class OrgConnectionsFacade {
  private store?: ConnectionStore;

  constructor(private readonly deps: OrgConnectionsDependencies) {}

  private resolveWorkloadIssuer(requestOrigin?: string): string | null {
    return this.deps.resolveWorkloadIssuer(this.deps.getMetaOrNull()?.app_origin, requestOrigin);
  }

  private connectionStore(): ConnectionStore {
    const { org_id } = this.deps.getMetaOrThrow();
    return (this.store ??= this.deps.createConnectionStore(org_id, () => this.resolveWorkloadIssuer()));
  }

  private directory(auth: AuthContext): ConnectionStore {
    const { org_id } = this.deps.getMetaOrThrow();
    if (auth.orgId !== org_id) denied();
    return this.connectionStore();
  }

  async getWorkloadIdentityIssuer(requestOrigin?: string): Promise<string | null> {
    return this.resolveWorkloadIssuer(requestOrigin);
  }

  async listConnections(auth: AuthContext, origin?: string) {
    return this.directory(auth).list(auth, this.resolveWorkloadIssuer(origin) ?? undefined);
  }

  async accountGrant(auth: AuthContext, name: string, databaseId: string, alias: string) {
    accountUser(auth);
    if (auth.orgId !== this.deps.getMetaOrThrow().org_id) denied();
    const grant = this.deps.sql
      .exec<{ grant_key: string }>(
        "SELECT grant_key FROM _connection_grants WHERE name = ? AND db = ? AND alias = ?",
        name,
        databaseId,
        alias,
      )
      .toArray()[0];
    if (!grant) denied("No current database grant.");
    return grant.grant_key;
  }

  async pendingConnections(auth: AuthContext, consumers: Consumer[]) {
    managementUser(auth);
    return this.directory(auth).pending(consumers);
  }

  async changeConnection(auth: AuthContext, name: string, revision: string, change: Change, actor?: AuditActor) {
    managementUser(auth);
    if (change.action === "maintainers") {
      if (change.members.length > 32) denied();
      await Promise.all(
        change.members.map(async (uid) => {
          const member = await this.deps.getMember(auth.orgId, uid);
          if (member?.principalType !== "user" || member.roles.includes("guest")) {
            denied("Choose existing non-guest human organization members.");
          }
        }),
      );
    }
    await this.directory(auth).change(auth, name, revision, change, () => {
      this.deps.audit.recordSync({
        action: "connection.manage",
        resourceType: "api",
        resourceId: name,
        actor: actor ?? { id: auth.uid, type: "user", source: "console" },
        details: {
          action: change.action,
          ...(change.action === "grant"
            ? { db: change.consumer.db, alias: change.consumer.alias, automated: change.automated }
            : {}),
          ...(change.action === "maintainers" ? { members: change.members } : {}),
          ...(change.action === "revoke" ? { grant: change.grant } : {}),
        },
      });
    });
  }

  async canConnect(auth: AuthContext, consumer: Consumer) {
    return this.directory(auth).canConnect(consumer);
  }

  async resolveConnection(consumer: Consumer, auth: AuthContext) {
    return this.directory(auth).resolve(consumer, auth);
  }

  async testConnectionCredential(auth: AuthContext, name: string, revision?: string) {
    return this.directory(auth).testCredential(auth, name, revision);
  }

  async testConnectionClientToken(auth: AuthContext, name: string, revision?: string, forceRefresh = false) {
    return this.directory(auth).testClientToken(auth, name, revision, forceRefresh);
  }

  async testConnectionAwsCredentials(auth: AuthContext, name: string, revision?: string, origin?: string) {
    return this.directory(auth).testAwsCredentials(
      auth,
      name,
      revision,
      this.resolveWorkloadIssuer(origin) ?? undefined,
    );
  }

  async connectionCredential(consumer: Consumer, auth: AuthContext, key: string, revision: string) {
    return this.directory(auth).credential(consumer, auth, key, revision);
  }

  async connectionClientToken(
    consumer: Consumer,
    auth: AuthContext,
    key: string,
    revision: string,
    scopes: readonly string[],
    forceRefresh = false,
  ) {
    return this.directory(auth).clientToken(consumer, auth, key, revision, scopes, forceRefresh);
  }

  async connectionAwsCredentials(
    consumer: Consumer,
    auth: AuthContext,
    key: string,
    revision: string,
    origin?: string,
  ) {
    return this.directory(auth).awsCredentials(
      consumer,
      auth,
      key,
      revision,
      this.resolveWorkloadIssuer(origin) ?? undefined,
    );
  }

  clearConnectionGrantsSync(databaseId: string): void {
    this.deps.sql.exec("DELETE FROM _connection_grants WHERE db = ?", databaseId);
    this.deps.sql.exec("DELETE FROM _conn_access_requests WHERE database_id = ?", databaseId);
  }

  async clearConnectionGrants(databaseId: string): Promise<void> {
    this.deps.transactionSync(() => this.clearConnectionGrantsSync(databaseId));
  }

  async inspectConnectionsForConsumers(
    consumers: Consumer[],
    auth: AuthContext,
  ): Promise<ConnectionConsumerInspection[]> {
    return this.directory(auth).inspectConsumers(consumers, auth);
  }

  async findMaintainedGrantConsumer(
    auth: AuthContext,
    databaseId: string,
    alias: string,
  ): Promise<MaintainedGrantConsumer | null> {
    if (auth.orgId !== this.deps.getMetaOrThrow().org_id) return null;
    return this.connectionStore().findMaintainedGrantConsumer(auth, databaseId, alias);
  }

  async approveConnectionGrant(
    auth: AuthContext,
    input: { consumer: Consumer; automated?: boolean },
    actor?: AuditActor,
  ): Promise<ApproveConnectionGrantResult> {
    return this.directory(auth).approveGrant(auth, input, (result) => {
      this.deps.audit.recordSync({
        action: "connection.manage",
        resourceType: "api",
        resourceId: input.consumer.api.auth.type === "connection" ? input.consumer.api.auth.name : input.consumer.alias,
        actor: actor ?? { id: auth.uid, type: "user", source: "api" },
        details: {
          action: "grant",
          db: input.consumer.db,
          alias: input.consumer.alias,
          automated: result.automated,
        },
      });
    });
  }

  async requestConnectionAccess(
    auth: AuthContext,
    input: RequestConnectionAccessInput,
  ): Promise<{ notifiedCount: number; rateLimited?: boolean }> {
    const meta = this.deps.getMetaOrThrow();
    const orgId = meta.org_id;
    if (auth.orgId !== orgId) denied();
    if (
      auth.isGuest ||
      auth.member?.isGuest ||
      auth.member?.roles.includes("guest") ||
      !auth.uid ||
      auth.principalType !== "user" ||
      auth.agent ||
      auth.bindingId ||
      auth.roleSimulation ||
      auth.claims?.act
    ) {
      denied("Sign in as an organization member to request connection access.");
    }
    const requesterUid = auth.uid;
    const nowMs = Date.now();
    const throttled = this.deps.transactionSync(() => {
      const existing = this.deps.sql
        .exec<{ last_requested_at: number }>(
          "SELECT last_requested_at FROM _conn_access_requests WHERE requester_uid = ? AND database_id = ? AND api_id = ?",
          requesterUid,
          input.databaseId,
          input.apiId,
        )
        .toArray()[0];
      if (existing && nowMs - existing.last_requested_at < CONNECTION_ACCESS_REQUEST_COOLDOWN_MS) {
        return true;
      }
      this.deps.sql.exec(
        `INSERT INTO _conn_access_requests (requester_uid, database_id, api_id, last_requested_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(requester_uid, database_id, api_id)
         DO UPDATE SET last_requested_at = excluded.last_requested_at`,
        requesterUid,
        input.databaseId,
        input.apiId,
        nowMs,
      );
      return false;
    });
    if (throttled) {
      return { notifiedCount: 0, rateLimited: true };
    }

    const store = this.connectionStore();
    const recipients = new Set<string>();

    for (const uid of store.maintainersOf(input.connectionName)) {
      if (isHumanPrincipalId(uid)) recipients.add(uid);
    }
    if (input.extraAdminUserIds !== undefined) {
      for (const uid of input.extraAdminUserIds) {
        if (isHumanPrincipalId(uid)) recipients.add(uid);
      }
    } else if (meta.bouncer_org_id) {
      const origin = (input.origin ?? meta.app_origin ?? this.deps.publicOrigin() ?? "").trim().replace(/\/+$/, "");
      if (origin) {
        try {
          const { members } = await this.deps.listBouncerOrgMembers(origin, meta.bouncer_org_id);
          for (const member of members) {
            if (member.status === "active" && member.roles.includes("admin") && isHumanPrincipalId(member.flamingoUserId)) {
              recipients.add(member.flamingoUserId);
            }
          }
        } catch {
          // Best-effort: connection maintainers are still notified when Bouncer is unavailable.
        }
      }
    }

    if (recipients.size > 1 && recipients.has(requesterUid)) {
      recipients.delete(requesterUid);
    }

    const dbTitle = input.databaseTitle.trim() || "this database";
    const requesterLabel = input.requesterLabel.trim() || "A team member";
    const targetLabel = input.connectionName || input.providerId || input.apiId;
    const reasonText = input.reason?.trim() || "";
    const title = `${requesterLabel} requested ${targetLabel} access for ${dbTitle}`.slice(0, 160);
    const body = (reasonText || `Review and approve ${targetLabel} for ${dbTitle} in Connections settings.`).slice(0, 1000);
    const actor: AuditActor = {
      id: requesterUid,
      type: "user",
      name: requesterLabel,
      source: "api",
    };

    const recipientList = [...recipients].slice(0, 25);
    const deliveries = await Promise.allSettled(
      recipientList.map((uid) =>
        this.deps.appendMemberInboxEvent(orgId, uid, {
          kind: "connection.manage",
          databaseId: input.databaseId,
          databaseName: dbTitle,
          title,
          body,
          href: "/console/settings/connections",
          actor,
          details: {
            apiId: input.apiId,
            connectionName: input.connectionName,
            ...(input.providerId ? { providerId: input.providerId } : {}),
          },
          dedupeKey: `conn-request:${input.databaseId}:${input.apiId}:${requesterUid}`,
          markRead: false,
        }),
      ),
    );
    const notifiedCount = deliveries.filter((d) => d.status === "fulfilled").length;

    this.deps.transactionSync(() => {
      this.deps.audit.recordSync({
        action: "connection.manage",
        resourceType: "api",
        resourceId: input.connectionName || input.apiId,
        actor,
        details: {
          action: "request_access",
          db: input.databaseId,
          alias: input.apiId,
          notifiedCount,
        },
      });
    });

    return { notifiedCount };
  }
}
