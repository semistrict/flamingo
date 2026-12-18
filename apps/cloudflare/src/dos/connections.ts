import {
  ConnectionNameSchema,
  FlamingoError,
  type AuthContext,
  type GrantedResource,
} from "@flamingo/protocol";
import type { AwsTemporaryCredentials } from "@flamingo/core";
import type { DatabaseKeyring } from "./database-keyring.ts";
import {
  discoveryCredential,
  getAwsCredentials,
  getClientToken,
  openConsumerCredential,
  testAwsCredentials,
  testClientToken,
  testCredential,
  type CredentialStoreDeps,
} from "./connections/credentials.ts";
import {
  approveGrant,
  removeGrantResource,
  removeViewerResource,
  setGrantResources,
  setViewerResources,
  writeGrantSync,
} from "./connections/grants.ts";
import {
  canConnectConsumer,
  findMaintainedGrantConsumer,
  inspectConsumer,
  listConnections,
  pendingConsumers,
  resolveConsumer,
} from "./connections/inspection.ts";
import {
  denied,
  isAwsOidc,
  managementUser,
  validateConnectionSecret,
} from "./connections/registration.ts";
import {
  readConnectionRow,
  registrationFrom,
  type AwsOidcDeps,
  type Change,
  type ConnectionConsumerInspection,
  type Consumer,
  type DiscoveryCredentialResult,
  type MaintainedGrantConsumer,
} from "./connections/schema.ts";

export {
  CONNECTION_TABLES,
  connectionKeys,
  dedupeGrantedResources,
  parseGrantedResources,
  registrationFrom,
  type AwsOidcDeps,
  type AwsOidcSummary,
  type Change,
  type Connection,
  type ConnectionConsumerInspection,
  type Consumer,
  type DiscoveryCredentialResult,
  type MaintainedGrantConsumer,
  type Registration,
} from "./connections/schema.ts";

export {
  accountUser,
  buildAwsOidcSummary,
  buildAwsRoleSessionName,
  checkConsumer,
  denied,
  encodeBasicSecret,
  isAwsOidc,
  isClientCredentials,
  isManagementUserAuth,
  isOAuth,
  isPersonalUserAuth,
  isUserOAuth,
  managementUser,
  parseHeadersSecret,
  personalUser,
  validateConnectionSecret,
} from "./connections/registration.ts";

export class ConnectionStore {
  private tokenRefresh = new Map<string, Promise<string>>();
  private awsRefresh = new Map<string, Promise<AwsTemporaryCredentials>>();
  constructor(
    private storage: DurableObjectStorage,
    private keys: DatabaseKeyring,
    private awsOidc?: AwsOidcDeps,
  ) {}

  private credentialDeps(): CredentialStoreDeps {
    return {
      storage: this.storage,
      keys: this.keys,
      awsOidc: this.awsOidc,
      tokenRefresh: this.tokenRefresh,
      awsRefresh: this.awsRefresh,
    };
  }

  list(auth: AuthContext, issuerOverride?: string) {
    return listConnections(this.storage.sql, auth, this.awsOidc, issuerOverride);
  }

  // Only report availability for declarations the caller can already see.
  pending(consumers: Consumer[]) {
    return pendingConsumers(this.storage.sql, consumers);
  }

  async change(auth: AuthContext, name: string, revision: string, change: Change, audit: () => void) {
    const uid = managementUser(auth);
    let secretToSeal: string | null = null;
    if (change.action === "create") {
      const registration = registrationFrom(change.registration);
      validateConnectionSecret(registration, change.secret);
      secretToSeal = isAwsOidc(registration) ? "" : change.secret!;
    } else if (change.action === "rotate") {
      const existing = readConnectionRow(this.storage.sql, name)?.connection;
      if (existing) {
        if (isAwsOidc(existing.registration)) {
          throw new FlamingoError("INVALID_QUERY", "Keyless AWS OIDC connections do not have a static secret to rotate.");
        }
        validateConnectionSecret(existing.registration, change.secret);
      }
      secretToSeal = change.secret;
    }
    const sealed = secretToSeal !== null ? await this.keys.seal("secrets", "connection/" + name, secretToSeal) : null;
    this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      const current = readConnectionRow(sql, name)?.connection;
      const next = crypto.randomUUID();
      if (change.action === "create") {
        if (!ConnectionNameSchema.safeParse(name).success) throw new FlamingoError("INVALID_QUERY", "Invalid connection name.");
        const registration = registrationFrom(change.registration);
        if (current) denied("Choose another connection name.");
        sql.exec("INSERT INTO _connections VALUES (?, ?, ?, ?, 0, ?)", name, JSON.stringify({ registration, instance: next }),
          JSON.stringify([uid]), JSON.stringify(sealed), next);
      } else {
        if (!current || current.revision !== revision) denied("Connection changed. Reload the manager.");
        const adminSuspend = change.action === "suspend" && auth.member?.roles.includes("admin");
        if (!adminSuspend && !current.maintainers.includes(uid)) denied("Only a named maintainer may do that.");
        switch (change.action) {
          case "delete":
            sql.exec("DELETE FROM _connection_tokens WHERE name = ?", name);
            sql.exec("DELETE FROM _connection_grants WHERE name = ?", name);
            sql.exec("DELETE FROM _conn_viewer_resources WHERE connection_name = ?", name);
            sql.exec("DELETE FROM _connections WHERE name = ?", name);
            return audit();
          case "rotate":
            if (isAwsOidc(current.registration)) {
              throw new FlamingoError("INVALID_QUERY", "Keyless AWS OIDC connections do not have a static secret to rotate.");
            }
            validateConnectionSecret(current.registration, change.secret);
            sql.exec("DELETE FROM _connection_tokens WHERE name = ?", name);
            sql.exec("UPDATE _connections SET credential = ? WHERE name = ?", JSON.stringify(sealed), name);
            break;
          case "maintainers":
            if (!change.members.length || change.members.length > 32) denied("Keep between one and 32 maintainers.");
            sql.exec("UPDATE _connections SET maintainers = ? WHERE name = ?", JSON.stringify(change.members), name);
            break;
          case "suspend":
          case "resume":
            if (change.action === "suspend") sql.exec("DELETE FROM _connection_tokens WHERE name = ?", name);
            sql.exec("UPDATE _connections SET suspended = ? WHERE name = ?", Number(change.action === "suspend"), name);
            break;
          case "grant": {
            writeGrantSync(sql, {
              name,
              current,
              consumer: change.consumer,
              automated: change.automated,
              resources: change.resources,
            });
            break;
          }
          case "revoke": {
            const revoked = sql.exec<{ db: string }>(
              "SELECT db FROM _connection_grants WHERE name = ? AND grant_key = ?",
              name, change.grant,
            ).toArray()[0];
            if (!revoked) {
              denied("Grant no longer exists. Refresh Connections.");
            }
            sql.exec("DELETE FROM _connection_grants WHERE name = ? AND grant_key = ?", name, change.grant);
            sql.exec(
              "DELETE FROM _conn_viewer_resources WHERE connection_name = ? AND database_id = ?",
              name, revoked.db,
            );
            break;
          }
        }
        sql.exec("UPDATE _connections SET revision = ? WHERE name = ?", next, name);
      }
      audit();
    });
  }

  setGrantResources(
    auth: AuthContext,
    connectionName: string,
    databaseId: string,
    kind: string | undefined,
    resources: readonly GrantedResource[],
    audit?: () => void,
    alias?: string,
  ): GrantedResource[] {
    return setGrantResources(this.storage, auth, connectionName, databaseId, kind, resources, audit, alias);
  }

  removeGrantResource(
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
    return removeGrantResource(this.storage, auth, input, audit);
  }

  findMaintainedGrantConsumer(
    auth: AuthContext,
    databaseId: string,
    alias: string,
  ): MaintainedGrantConsumer | null {
    return findMaintainedGrantConsumer(this.storage.sql, auth, databaseId, alias);
  }

  setViewerResources(
    auth: AuthContext,
    connectionName: string,
    databaseId: string,
    principalId: string,
    kind: string | undefined,
    resources: readonly GrantedResource[],
    alias?: string,
  ): { viewerResources: GrantedResource[]; resources: GrantedResource[] } {
    return setViewerResources(this.storage, auth, connectionName, databaseId, principalId, kind, resources, alias);
  }

  removeViewerResource(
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
    return removeViewerResource(this.storage, auth, input);
  }

  /**
   * Team-scale Console/Shell approval policy: allows either an organization admin or a
   * named connection maintainer to approve a database's use of a shared connection.
   * Shares grant-writing semantics with `change({ action: "grant" })` via `writeGrantSync`.
   */
  approveGrant(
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
    return approveGrant(this.storage, auth, input, audit);
  }

  inspectConsumer(consumer: Consumer, auth: AuthContext): ConnectionConsumerInspection {
    return inspectConsumer(this.storage.sql, consumer, auth);
  }

  inspectConsumers(consumers: readonly Consumer[], auth: AuthContext): ConnectionConsumerInspection[] {
    return consumers.map((consumer) => inspectConsumer(this.storage.sql, consumer, auth));
  }

  maintainersOf(name: string): string[] {
    return readConnectionRow(this.storage.sql, name)?.connection.maintainers ?? [];
  }

  canConnect(consumer: Consumer) {
    return canConnectConsumer(this.storage.sql, consumer);
  }

  resolve(consumer: Consumer, auth: AuthContext) {
    return resolveConsumer(this.storage.sql, consumer, auth);
  }

  async discoveryCredential(
    auth: AuthContext,
    name: string,
    issuerOverride?: string,
  ): Promise<DiscoveryCredentialResult> {
    return discoveryCredential(this.credentialDeps(), auth, name, issuerOverride);
  }

  async testCredential(auth: AuthContext, name: string, revision?: string) {
    return testCredential(this.credentialDeps(), auth, name, revision);
  }

  async credential(consumer: Consumer, auth: AuthContext, key: string, revision: string) {
    return openConsumerCredential(this.credentialDeps(), consumer, auth, key, revision);
  }

  async clientToken(
    consumer: Consumer,
    auth: AuthContext,
    key: string,
    revision: string,
    scopes: readonly string[],
    forceRefresh = false,
  ) {
    return getClientToken(this.credentialDeps(), consumer, auth, key, revision, scopes, forceRefresh);
  }

  async testClientToken(auth: AuthContext, name: string, revision?: string, forceRefresh = false) {
    return testClientToken(this.credentialDeps(), auth, name, revision, forceRefresh);
  }

  async awsCredentials(
    consumer: Consumer,
    auth: AuthContext,
    key: string,
    revision: string,
    issuerOverride?: string,
  ): Promise<AwsTemporaryCredentials> {
    return getAwsCredentials(this.credentialDeps(), consumer, auth, key, revision, issuerOverride);
  }

  async testAwsCredentials(auth: AuthContext, name: string, revision?: string, issuerOverride?: string) {
    return testAwsCredentials(this.credentialDeps(), auth, name, revision, issuerOverride);
  }
}
