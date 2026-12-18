import {
  narrowGrantedResources,
  type AuthContext,
  type PageApi,
} from "@flamingo/protocol";
import {
  buildAwsOidcSummary,
  isAwsOidc,
  isManagementUserAuth,
  isPersonalUserAuth,
  isUserOAuth,
  managementUser,
  personalUser,
} from "./registration.ts";
import {
  installedGrant,
  parseGrantedResources,
  readConnectionRow,
  readViewerResourcesSync,
  type AwsOidcDeps,
  type ConnectionConsumerInspection,
  type Consumer,
  type MaintainedGrantConsumer,
} from "./schema.ts";

export function listConnections(
  sql: SqlStorage,
  auth: AuthContext,
  awsOidc?: AwsOidcDeps,
  issuerOverride?: string,
) {
  const uid = managementUser(auth);
  const resolvedIssuer = (issuerOverride ?? awsOidc?.issuer() ?? "").trim().replace(/\/+$/, "");
  return sql.exec<{ name: string }>("SELECT name FROM _connections ORDER BY name").toArray().flatMap(({ name }) => {
    const { connection, instance } = readConnectionRow(sql, name)!;
    const manages = connection.maintainers.includes(uid);
    if (!manages && !auth.member?.roles.includes("admin")) return [];
    const grants = sql.exec<{
      db: string; alias: string; generation: string; grant_key: string; automated: number; policy: string; resources_json: string;
    }>(
      "SELECT db, alias, generation, grant_key, automated, policy, resources_json FROM _connection_grants WHERE name = ?", name,
    ).toArray().map(({ resources_json, ...grant }) => ({
      ...grant,
      resources: parseGrantedResources(resources_json),
    }));
    const awsSummary = isAwsOidc(connection.registration) && instance && awsOidc
      ? buildAwsOidcSummary(awsOidc.orgId, instance, connection.registration, resolvedIssuer)
      : undefined;
    return [{ ...connection, ...(awsSummary ? { awsOidc: awsSummary } : {}), manages, grants }];
  });
}

// Only report availability for declarations the caller can already see.
export function pendingConsumers(sql: SqlStorage, consumers: Consumer[]) {
  return consumers.flatMap((consumer) => {
    const spec = consumer.api.auth;
    if (spec.type !== "connection") return [];
    const grant = sql.exec<{ policy: string }>(
      "SELECT policy FROM _connection_grants WHERE name = ? AND db = ? AND alias = ? AND generation = ?",
      spec.name, consumer.db, consumer.alias, consumer.generation,
    ).toArray()[0];
    if (grant?.policy === JSON.stringify(consumer.api)) return [];
    return [{ ...consumer, name: spec.name, scopes: spec.scopes, tools: spec.tools, registered: !!readConnectionRow(sql, spec.name) }];
  });
}

export function findMaintainedGrantConsumer(
  sql: SqlStorage,
  auth: AuthContext,
  databaseId: string,
  alias: string,
): MaintainedGrantConsumer | null {
  if (!isManagementUserAuth(auth) || !auth.uid) return null;
  const grant = sql.exec<{
    name: string;
    alias: string;
    generation: string;
    policy: string;
  }>(
    "SELECT name, alias, generation, policy FROM _connection_grants WHERE db = ? AND alias = ?",
    databaseId, alias,
  ).toArray()[0];
  if (!grant) return null;
  const stored = readConnectionRow(sql, grant.name);
  if (!stored || stored.connection.suspended) return null;
  const { connection } = stored;
  const isAdmin = Boolean(auth.member?.roles.includes("admin"));
  if (!isAdmin && !connection.maintainers.includes(auth.uid)) return null;
  let api: PageApi | null = null;
  try {
    api = JSON.parse(grant.policy) as PageApi;
  } catch {
    api = null;
  }
  return {
    connectionName: connection.name,
    alias: grant.alias,
    generation: grant.generation,
    isUserOAuth: isUserOAuth(connection.registration),
    registration: connection.registration,
    api,
  };
}

export function inspectConsumer(
  sql: SqlStorage,
  consumer: Consumer,
  auth: AuthContext,
): ConnectionConsumerInspection {
  const connectionName = consumer.api.auth.type === "connection" ? consumer.api.auth.name : "";
  const stored = connectionName ? readConnectionRow(sql, connectionName) : null;
  if (!stored) {
    return {
      alias: consumer.alias,
      connectionName,
      exists: false,
      suspended: false,
      hasGrant: false,
      canResolve: false,
      automated: false,
      isUserOAuth: false,
      registration: null,
      maintainers: [],
      grantKey: null,
      instance: null,
      orgResources: [],
      viewerResources: [],
      resources: [],
    };
  }
  const { connection, instance } = stored;
  const userOAuth = isUserOAuth(connection.registration);
  if (connection.suspended) {
    return {
      alias: consumer.alias,
      connectionName,
      exists: true,
      suspended: true,
      hasGrant: false,
      canResolve: false,
      automated: false,
      isUserOAuth: userOAuth,
      registration: connection.registration,
      maintainers: connection.maintainers,
      grantKey: null,
      instance: instance ?? null,
      orgResources: [],
      viewerResources: [],
      resources: [],
    };
  }
  const match = installedGrant(sql, consumer);
  if (!match) {
    return {
      alias: consumer.alias,
      connectionName,
      exists: true,
      suspended: false,
      hasGrant: false,
      canResolve: false,
      automated: false,
      isUserOAuth: userOAuth,
      registration: connection.registration,
      maintainers: connection.maintainers,
      grantKey: null,
      instance: instance ?? null,
      orgResources: [],
      viewerResources: [],
      resources: [],
    };
  }
  const { grant } = match;
  const canResolve = !auth.roleSimulation && !auth.claims?.act && (
    (!userOAuth && Boolean(grant.automated)) ||
    (Boolean(auth.personalSession) && isPersonalUserAuth(auth))
  );
  const orgResources = parseGrantedResources(grant.resources_json);
  const viewerResources = userOAuth && auth.uid && !auth.roleSimulation && !auth.claims?.act
    ? readViewerResourcesSync(sql, connectionName, consumer.db, auth.uid)
    : [];
  return {
    alias: consumer.alias,
    connectionName,
    exists: true,
    suspended: false,
    hasGrant: true,
    canResolve,
    automated: Boolean(grant.automated),
    isUserOAuth: userOAuth,
    registration: connection.registration,
    maintainers: connection.maintainers,
    grantKey: grant.grant_key,
    instance: match.instance ?? null,
    orgResources,
    viewerResources,
    resources: narrowGrantedResources(orgResources, viewerResources),
  };
}

export function canConnectConsumer(sql: SqlStorage, consumer: Consumer): boolean {
  const match = installedGrant(sql, consumer);
  return !!match && isUserOAuth(match.connection.registration);
}

export function resolveConsumer(sql: SqlStorage, consumer: Consumer, auth: AuthContext) {
  if (auth.roleSimulation || auth.claims?.act) return null;
  const match = installedGrant(sql, consumer);
  if (!match) return null;
  const { grant, connection } = match;
  const { registration, name, revision } = connection;
  const userOAuth = isUserOAuth(registration);
  if (userOAuth || !grant.automated) {
    if (!auth.personalSession) return null;
    personalUser(auth);
  }
  const orgResources = parseGrantedResources(grant.resources_json);
  const viewerResources = userOAuth && auth.uid
    ? readViewerResourcesSync(sql, name, consumer.db, auth.uid)
    : [];
  return {
    registration,
    name,
    revision,
    instance: match.instance,
    key: grant.grant_key,
    maintainers: connection.maintainers,
    resources: narrowGrantedResources(orgResources, viewerResources),
  };
}
