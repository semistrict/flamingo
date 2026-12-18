import {
  FlamingoError,
  type AuthContext,
  type PageApi,
} from "@flamingo/protocol";
import { inspectConsumer } from "./inspection.ts";
import {
  checkConsumer,
  denied,
  isUserOAuth,
  managementUser,
} from "./registration.ts";
import {
  effectiveGrantPolicyKey,
  readConnectionRow,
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
  },
): { grantKey: string; automated: boolean } {
  const { name, current, consumer, automated } = params;
  if (current.suspended) denied("Resume this connection before granting access.");
  checkConsumer(name, current.registration, consumer);

  const existingRow = sql.exec<{
    generation: string;
    grant_key: string;
    automated: number;
    policy: string;
  }>(
    "SELECT generation, grant_key, automated, policy FROM _connection_grants WHERE db = ? AND alias = ? AND name = ?",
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
    "INSERT OR REPLACE INTO _connection_grants (db, alias, name, generation, grant_key, automated, policy, resources_json) VALUES (?, ?, ?, ?, ?, ?, ?, '[]')",
    consumer.db,
    consumer.alias,
    name,
    consumer.generation,
    grantKey,
    Number(finalAutomated),
    nextPolicyJson,
  );
  return { grantKey, automated: finalAutomated };
}

/**
 * Team-scale Console/Shell approval policy: allows either an organization admin or a
 * named connection maintainer to approve a database's use of a shared connection.
 * Shares grant-writing semantics with `change({ action: "grant" })` via `writeGrantSync`.
 */
export function approveGrant(
  storage: DurableObjectStorage,
  auth: AuthContext,
  input: { consumer: Consumer; automated?: boolean },
  audit: (result: { grantKey: string; automated: boolean }) => void,
): {
  connectionName: string;
  grantKey: string;
  automated: boolean;
  inspection: ConnectionConsumerInspection;
} {
  const uid = managementUser(auth);
  const { consumer, automated } = input;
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
    });
    const nextRevision = crypto.randomUUID();
    sql.exec("UPDATE _connections SET revision = ? WHERE name = ?", nextRevision, name);
    audit(written);
    return {
      connectionName: name,
      grantKey: written.grantKey,
      automated: written.automated,
      inspection: inspectConsumer(sql, consumer, auth),
    };
  });
}
