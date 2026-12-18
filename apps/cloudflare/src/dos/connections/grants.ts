import {
  FlamingoError,
  isWithinOrgResources,
  narrowGrantedResources,
  type AuthContext,
  type GrantedResource,
  type PageApi,
} from "@flamingo/protocol";
import { inspectConsumer } from "./inspection.ts";
import {
  checkConsumer,
  denied,
  isUserOAuth,
  managementUser,
  personalUser,
} from "./registration.ts";
import {
  dedupeGrantedResources,
  effectiveGrantPolicyKey,
  parseGrantedResources,
  readConnectionRow,
  readViewerResourcesSync,
  replaceResourcesByKind,
  type Connection,
  type ConnectionConsumerInspection,
  type Consumer,
} from "./schema.ts";

export function writeGrantSync(
  sql: SqlStorage,
  params: {
    name: string;
    current: Connection;
    consumer: Consumer;
    automated?: boolean;
    resources?: readonly GrantedResource[];
  },
): { grantKey: string; automated: boolean; resources: GrantedResource[] } {
  const { name, current, consumer, automated, resources } = params;
  if (current.suspended) denied("Resume this connection before granting access.");
  checkConsumer(name, current.registration, consumer);

  const existingRow = sql.exec<{
    generation: string;
    grant_key: string;
    automated: number;
    policy: string;
    resources_json: string;
  }>(
    "SELECT generation, grant_key, automated, policy, resources_json FROM _connection_grants WHERE db = ? AND alias = ? AND name = ?",
    consumer.db, consumer.alias, name,
  ).toArray()[0];

  const finalAutomated =
    automated !== undefined
      ? automated
      : existingRow
        ? Boolean(existingRow.automated)
        : false;
  if (finalAutomated && isUserOAuth(current.registration)) {
    denied("OAuth accounts require personal consent.");
  }

  const finalResources =
    resources !== undefined
      ? dedupeGrantedResources(resources)
      : parseGrantedResources(existingRow?.resources_json);

  const nextPolicyJson = JSON.stringify(consumer.api);
  let policyUnchanged = false;
  if (existingRow && existingRow.generation === consumer.generation) {
    if (existingRow.policy === nextPolicyJson) {
      policyUnchanged = true;
    } else {
      try {
        const prevApi = JSON.parse(existingRow.policy) as PageApi;
        policyUnchanged = effectiveGrantPolicyKey(prevApi) === effectiveGrantPolicyKey(consumer.api);
      } catch {
        policyUnchanged = false;
      }
    }
  }
  const grantKey = policyUnchanged && existingRow ? existingRow.grant_key : crypto.randomUUID();

  sql.exec(
    "INSERT OR REPLACE INTO _connection_grants (db, alias, name, generation, grant_key, automated, policy, resources_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    consumer.db,
    consumer.alias,
    name,
    consumer.generation,
    grantKey,
    Number(finalAutomated),
    nextPolicyJson,
    JSON.stringify(finalResources),
  );
  return { grantKey, automated: finalAutomated, resources: finalResources };
}

export function setGrantResources(
  storage: DurableObjectStorage,
  auth: AuthContext,
  connectionName: string,
  databaseId: string,
  kind: string | undefined,
  resources: readonly GrantedResource[],
  audit?: () => void,
  alias?: string,
): GrantedResource[] {
  const uid = managementUser(auth);
  return storage.transactionSync(() => {
    const sql = storage.sql;
    const current = readConnectionRow(sql, connectionName)?.connection;
    if (!current) denied("Set up this organization connection in Settings before selecting resources.");
    if (current.suspended) denied("Resume this connection before selecting resources.");
    const isAdmin = Boolean(auth.member?.roles.includes("admin"));
    if (!isAdmin && !current.maintainers.includes(uid)) {
      denied("Only an organization admin or connection maintainer can update granted resources.");
    }
    const rows = alias
      ? sql.exec<{ db: string; alias: string; resources_json: string }>(
          "SELECT db, alias, resources_json FROM _connection_grants WHERE name = ? AND db = ? AND alias = ?",
          connectionName, databaseId, alias,
        ).toArray()
      : sql.exec<{ db: string; alias: string; resources_json: string }>(
          "SELECT db, alias, resources_json FROM _connection_grants WHERE name = ? AND db = ?",
          connectionName, databaseId,
        ).toArray();
    if (!rows.length) {
      denied("Approve this connection for the database before selecting resources.");
    }
    let latest: GrantedResource[] = [];
    for (const row of rows) {
      const merged = replaceResourcesByKind(parseGrantedResources(row.resources_json), kind, resources);
      sql.exec(
        "UPDATE _connection_grants SET resources_json = ? WHERE db = ? AND alias = ? AND name = ?",
        JSON.stringify(merged), row.db, row.alias, connectionName,
      );
      latest = merged;
    }
    audit?.();
    return latest;
  });
}

export function removeGrantResource(
  storage: DurableObjectStorage,
  auth: AuthContext,
  input: {
    connectionName: string;
    databaseId: string;
    alias?: string;
    kind: string;
    resourceId: string;
  },
  audit?: () => void,
): GrantedResource[] {
  const uid = managementUser(auth);
  const { connectionName, databaseId, alias, kind, resourceId } = input;
  return storage.transactionSync(() => {
    const sql = storage.sql;
    const current = readConnectionRow(sql, connectionName)?.connection;
    if (!current) denied("Set up this organization connection in Settings before selecting resources.");
    if (current.suspended) denied("Resume this connection before selecting resources.");
    const isAdmin = Boolean(auth.member?.roles.includes("admin"));
    if (!isAdmin && !current.maintainers.includes(uid)) {
      denied("Only an organization admin or connection maintainer can update granted resources.");
    }
    const rows = alias
      ? sql.exec<{ db: string; alias: string; resources_json: string }>(
          "SELECT db, alias, resources_json FROM _connection_grants WHERE name = ? AND db = ? AND alias = ?",
          connectionName, databaseId, alias,
        ).toArray()
      : sql.exec<{ db: string; alias: string; resources_json: string }>(
          "SELECT db, alias, resources_json FROM _connection_grants WHERE name = ? AND db = ?",
          connectionName, databaseId,
        ).toArray();
    if (!rows.length) {
      denied("Approve this connection for the database before selecting resources.");
    }
    let latest: GrantedResource[] = [];
    for (const row of rows) {
      const next = parseGrantedResources(row.resources_json).filter(
        (item) => !(item.kind === kind && item.id === resourceId),
      );
      sql.exec(
        "UPDATE _connection_grants SET resources_json = ? WHERE db = ? AND alias = ? AND name = ?",
        JSON.stringify(next), row.db, row.alias, connectionName,
      );
      latest = next;
    }
    audit?.();
    return latest;
  });
}

export function setViewerResources(
  storage: DurableObjectStorage,
  auth: AuthContext,
  connectionName: string,
  databaseId: string,
  principalId: string,
  kind: string | undefined,
  resources: readonly GrantedResource[],
  alias?: string,
): { viewerResources: GrantedResource[]; resources: GrantedResource[] } {
  const actingForSelf = Boolean(auth.uid && auth.uid === principalId);
  const callerUid = actingForSelf ? personalUser(auth) : managementUser(auth);
  return storage.transactionSync(() => {
    const sql = storage.sql;
    const current = readConnectionRow(sql, connectionName)?.connection;
    if (!current) denied("Set up this organization connection in Settings before selecting resources.");
    if (current.suspended) denied("Resume this connection before selecting resources.");
    if (!actingForSelf) {
      const isAdmin = Boolean(auth.member?.roles.includes("admin"));
      if (!isAdmin && !current.maintainers.includes(callerUid)) {
        denied("You can only update your own resource selections unless you are an organization admin or connection maintainer.");
      }
    }
    const grantRows = alias
      ? sql.exec<{ resources_json: string }>(
          "SELECT resources_json FROM _connection_grants WHERE name = ? AND db = ? AND alias = ?",
          connectionName, databaseId, alias,
        ).toArray()
      : sql.exec<{ resources_json: string }>(
          "SELECT resources_json FROM _connection_grants WHERE name = ? AND db = ?",
          connectionName, databaseId,
        ).toArray();
    if (!grantRows.length) {
      denied("Approve this connection for the database before selecting resources.");
    }
    const orgResources = dedupeGrantedResources(
      grantRows.flatMap((row) => parseGrantedResources(row.resources_json)),
    );
    for (const item of resources) {
      if (!isWithinOrgResources(orgResources, item)) {
        denied(
          `Resource '${item.id}' (${item.kind}) is outside the organization grant ceiling for this database.`,
        );
      }
    }
    const existing = readViewerResourcesSync(sql, connectionName, databaseId, principalId);
    const merged = replaceResourcesByKind(existing, kind, resources);
    if (merged.length === 0) {
      sql.exec(
        "DELETE FROM _conn_viewer_resources WHERE connection_name = ? AND database_id = ? AND principal_id = ?",
        connectionName, databaseId, principalId,
      );
    } else {
      const now = new Date().toISOString();
      sql.exec(
        `INSERT INTO _conn_viewer_resources (connection_name, database_id, principal_id, resources_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(connection_name, database_id, principal_id)
         DO UPDATE SET resources_json = excluded.resources_json, updated_at = excluded.updated_at`,
        connectionName, databaseId, principalId, JSON.stringify(merged), now,
      );
    }
    return {
      viewerResources: merged,
      resources: narrowGrantedResources(orgResources, merged),
    };
  });
}

export function removeViewerResource(
  storage: DurableObjectStorage,
  auth: AuthContext,
  input: {
    connectionName: string;
    databaseId: string;
    principalId: string;
    alias?: string;
    kind: string;
    resourceId: string;
  },
): { viewerResources: GrantedResource[]; resources: GrantedResource[] } {
  const { connectionName, databaseId, principalId, alias, kind, resourceId } = input;
  const actingForSelf = Boolean(auth.uid && auth.uid === principalId);
  const callerUid = actingForSelf ? personalUser(auth) : managementUser(auth);
  return storage.transactionSync(() => {
    const sql = storage.sql;
    const current = readConnectionRow(sql, connectionName)?.connection;
    if (!current) denied("Set up this organization connection in Settings before selecting resources.");
    if (current.suspended) denied("Resume this connection before selecting resources.");
    if (!actingForSelf) {
      const isAdmin = Boolean(auth.member?.roles.includes("admin"));
      if (!isAdmin && !current.maintainers.includes(callerUid)) {
        denied("You can only update your own resource selections unless you are an organization admin or connection maintainer.");
      }
    }
    const grantRows = alias
      ? sql.exec<{ resources_json: string }>(
          "SELECT resources_json FROM _connection_grants WHERE name = ? AND db = ? AND alias = ?",
          connectionName, databaseId, alias,
        ).toArray()
      : sql.exec<{ resources_json: string }>(
          "SELECT resources_json FROM _connection_grants WHERE name = ? AND db = ?",
          connectionName, databaseId,
        ).toArray();
    if (!grantRows.length) {
      denied("Approve this connection for the database before selecting resources.");
    }
    const orgResources = dedupeGrantedResources(
      grantRows.flatMap((row) => parseGrantedResources(row.resources_json)),
    );
    const next = readViewerResourcesSync(sql, connectionName, databaseId, principalId).filter(
      (item) => !(item.kind === kind && item.id === resourceId),
    );
    if (next.length === 0) {
      sql.exec(
        "DELETE FROM _conn_viewer_resources WHERE connection_name = ? AND database_id = ? AND principal_id = ?",
        connectionName, databaseId, principalId,
      );
    } else {
      const now = new Date().toISOString();
      sql.exec(
        `INSERT INTO _conn_viewer_resources (connection_name, database_id, principal_id, resources_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(connection_name, database_id, principal_id)
         DO UPDATE SET resources_json = excluded.resources_json, updated_at = excluded.updated_at`,
        connectionName, databaseId, principalId, JSON.stringify(next), now,
      );
    }
    return {
      viewerResources: next,
      resources: narrowGrantedResources(orgResources, next),
    };
  });
}

/**
 * Team-scale Console/Shell approval policy: allows either an organization admin or a
 * named connection maintainer to approve a database's use of a shared connection.
 * Shares grant-writing semantics with `change({ action: "grant" })` via `writeGrantSync`.
 */
export function approveGrant(
  storage: DurableObjectStorage,
  auth: AuthContext,
  input: { consumer: Consumer; automated?: boolean; resources?: readonly GrantedResource[] },
  audit: (result: { grantKey: string; automated: boolean; resources: GrantedResource[] }) => void,
): {
  connectionName: string;
  grantKey: string;
  automated: boolean;
  resources: GrantedResource[];
  inspection: ConnectionConsumerInspection;
} {
  const uid = managementUser(auth);
  const { consumer, automated, resources } = input;
  if (consumer.api.auth.type !== "connection") {
    throw new FlamingoError("INVALID_QUERY", "This API does not use a shared organization connection.");
  }
  const name = consumer.api.auth.name;
  return storage.transactionSync(() => {
    const sql = storage.sql;
    const current = readConnectionRow(sql, name)?.connection;
    if (!current) denied("Set up this organization connection in Settings before approving access.");
    if (current.suspended) denied("Resume this connection before granting access.");
    const isAdmin = Boolean(auth.member?.roles.includes("admin"));
    if (!isAdmin && !current.maintainers.includes(uid)) {
      denied("Only an organization admin or connection maintainer can approve this connection.");
    }
    const written = writeGrantSync(sql, {
      name,
      current,
      consumer,
      automated,
      resources,
    });
    const nextRevision = crypto.randomUUID();
    sql.exec("UPDATE _connections SET revision = ? WHERE name = ?", nextRevision, name);
    audit(written);
    return {
      connectionName: name,
      grantKey: written.grantKey,
      automated: written.automated,
      resources: written.resources,
      inspection: inspectConsumer(sql, consumer, auth),
    };
  });
}
