import {
  ConnectionRegistrationSchema,
  type ConnectionRegistration,
  FlamingoError,
  GrantedResourceSchema,
  type GrantedResource,
  type PageApi,
} from "@flamingo/protocol";
import type { AwsTemporaryCredentials } from "@flamingo/core";
import { DatabaseKeyring, KEY_TABLES_SQL, type SealedValue } from "../database-keyring.ts";
import type { Env } from "../../env.ts";

export const CONNECTION_TABLES = KEY_TABLES_SQL + `
  CREATE TABLE IF NOT EXISTS _connections (
    name TEXT PRIMARY KEY, registration TEXT NOT NULL, maintainers TEXT NOT NULL,
    credential TEXT NOT NULL, suspended INTEGER NOT NULL, revision TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _connection_grants (
    db TEXT NOT NULL, alias TEXT NOT NULL, name TEXT NOT NULL, generation TEXT NOT NULL,
    grant_key TEXT NOT NULL, automated INTEGER NOT NULL, policy TEXT NOT NULL,
    resources_json TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY(db, alias)
  );
  CREATE TABLE IF NOT EXISTS _conn_viewer_resources (
    connection_name TEXT NOT NULL,
    database_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    resources_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (connection_name, database_id, principal_id)
  );
  CREATE TABLE IF NOT EXISTS _connection_tokens (
    name TEXT NOT NULL, scope_key TEXT NOT NULL, revision TEXT NOT NULL,
    token TEXT NOT NULL, expires_at INTEGER,
    PRIMARY KEY(name, scope_key)
  );`;

// Use the platform envelope keyring in a separate namespace from any database.
export function connectionKeys(storage: DurableObjectStorage, env: Env, orgId: string, member?: string) {
  return new DatabaseKeyring({
    sql: storage.sql, transactionSync: (fn) => storage.transactionSync(fn),
    scope: () => ({ orgId, databaseId: member ? "connection/member/" + member : "connection/org" }),
    masterSecret: env.SECRETS_KEY,
  });
}

export type Registration = ConnectionRegistration;

// Existing registrations predate the distinction between authentication type and preset.
export function registrationFrom(input: unknown): Registration {
  if (input && typeof input === "object" && "kind" in input && (input.kind === "google" || input.kind === "github")) {
    const { field, ...legacy } = input as { kind: string; field?: unknown };
    input = { ...legacy, kind: "oauth2", preset: legacy.kind, clientId: field };
  }
  const result = ConnectionRegistrationSchema.safeParse(input);
  if (!result.success) throw new FlamingoError("INVALID_QUERY", result.error.issues[0]!.message);
  return { ...result.data, hosts: result.data.hosts ?? [result.data.host] };
}

export interface AwsOidcSummary {
  issuer: string;
  subject: string;
  audience: string;
  trustPolicyJson: string;
}

export interface AwsOidcDeps {
  orgId: string;
  issuer: () => string | null;
  mintToken: (input: { issuer: string; subject: string; audience: string }) => Promise<string>;
}

export interface Consumer {
  db: string;
  alias: string;
  generation: string;
  api: PageApi;
}

export interface Connection {
  name: string;
  instanceId?: string;
  registration: Registration;
  maintainers: string[];
  suspended: boolean;
  revision: string;
  awsOidc?: AwsOidcSummary;
}

export type Change =
  | { action: "create"; registration: Registration; secret?: string }
  | { action: "rotate"; secret: string }
  | { action: "maintainers"; members: string[] }
  | { action: "grant"; consumer: Consumer; automated: boolean; resources?: GrantedResource[] }
  | { action: "revoke"; grant: string }
  | { action: "suspend" | "resume" | "delete" };

export interface ConnectionConsumerInspection {
  alias: string;
  connectionName: string;
  exists: boolean;
  suspended: boolean;
  hasGrant: boolean;
  canResolve: boolean;
  automated: boolean;
  isUserOAuth: boolean;
  registration: Registration | null;
  maintainers: string[];
  grantKey: string | null;
  instance: string | null;
  orgResources: GrantedResource[];
  viewerResources: GrantedResource[];
  resources: GrantedResource[];
}

export interface MaintainedGrantConsumer {
  connectionName: string;
  alias: string;
  generation: string;
  isUserOAuth: boolean;
  registration: Registration;
  api: PageApi | null;
}

export type DiscoveryCredentialResult =
  | { kind: "aws_oidc"; registration: Extract<Registration, { kind: "aws_oidc" }>; credentials: AwsTemporaryCredentials }
  | { kind: "bearer"; registration: Extract<Registration, { kind: "oauth2" }>; token: string }
  | { kind: "secret"; registration: Registration; secret: string };

export interface StoredConnection {
  connection: Connection;
  instance: string | undefined;
  sealed: SealedValue;
}

export interface InstalledGrantMatch {
  grant: { name: string; grant_key: string; automated: number; policy: string; resources_json: string };
  connection: Connection;
  instance: string | undefined;
}

export function parseGrantedResources(raw: string | null | undefined): GrantedResource[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: GrantedResource[] = [];
    for (const item of parsed) {
      const result = GrantedResourceSchema.safeParse(item);
      if (result.success) out.push(result.data);
    }
    return dedupeGrantedResources(out);
  } catch {
    return [];
  }
}

export function dedupeGrantedResources(items: readonly GrantedResource[]): GrantedResource[] {
  const seen = new Set<string>();
  const out: GrantedResource[] = [];
  for (const item of items) {
    const key = `${item.kind}\0${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function replaceResourcesByKind(
  existing: readonly GrantedResource[],
  kind: string | undefined,
  next: readonly GrantedResource[],
): GrantedResource[] {
  if (kind === undefined) return dedupeGrantedResources(next);
  return dedupeGrantedResources([...existing.filter((item) => item.kind !== kind), ...next]);
}

export function effectiveGrantPolicyKey(api: PageApi): string {
  const auth = api.auth;
  return JSON.stringify({
    hosts: api.hosts,
    methods: api.methods,
    paths: api.paths,
    auth:
      auth.type === "connection"
        ? {
            type: auth.type,
            name: auth.name,
            scopes: auth.scopes,
            tools: auth.tools,
            ...(auth.allowedOperations?.length ? { allowedOperations: auth.allowedOperations } : {}),
          }
        : auth,
  });
}

export function readConnectionRow(sql: SqlStorage, name: string): StoredConnection | null {
  const row = sql.exec<{ name: string; registration: string; maintainers: string; credential: string; suspended: number; revision: string }>(
    "SELECT * FROM _connections WHERE name = ?", name,
  ).toArray()[0];
  if (!row) return null;
  // Legacy rows stored the registration directly. New instances fence off personal
  // accounts and OIDC subjects from earlier connections that used the same name.
  const stored = JSON.parse(row.registration);
  const instance: string | undefined = stored.instance;
  const connection: Connection = {
    name,
    ...(instance ? { instanceId: instance } : {}),
    registration: registrationFrom(stored.registration ?? stored),
    maintainers: JSON.parse(row.maintainers),
    suspended: !!row.suspended,
    revision: row.revision,
  };
  return { connection, instance, sealed: JSON.parse(row.credential) as SealedValue };
}

export function readViewerResourcesSync(
  sql: SqlStorage,
  connectionName: string,
  databaseId: string,
  principalId: string,
): GrantedResource[] {
  const row = sql.exec<{ resources_json: string }>(
    "SELECT resources_json FROM _conn_viewer_resources WHERE connection_name = ? AND database_id = ? AND principal_id = ?",
    connectionName, databaseId, principalId,
  ).toArray()[0];
  return parseGrantedResources(row?.resources_json);
}

export function installedGrant(sql: SqlStorage, consumer: Consumer): InstalledGrantMatch | null {
  const grant = sql.exec<{ name: string; grant_key: string; automated: number; policy: string; resources_json: string }>(
    "SELECT name, grant_key, automated, policy, resources_json FROM _connection_grants WHERE db = ? AND alias = ? AND generation = ?",
    consumer.db, consumer.alias, consumer.generation,
  ).toArray()[0];
  if (!grant || grant.policy !== JSON.stringify(consumer.api)) return null;
  const current = readConnectionRow(sql, grant.name);
  if (!current || current.connection.suspended) return null;
  return { grant, connection: current.connection, instance: current.instance };
}
