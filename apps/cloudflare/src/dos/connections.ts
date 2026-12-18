import {
  ConnectionNameSchema,
  ConnectionRegistrationSchema,
  type ConnectionRegistration,
  FlamingoError,
  GrantedResourceSchema,
  isWithinOrgResources,
  narrowGrantedResources,
  resolveOAuthConfig,
  type AuthContext,
  type GrantedResource,
  type PageApi,
} from "@flamingo/protocol";
import {
  assumeRoleWithWebIdentity,
  buildAwsOidcTrustPolicy,
  parseAwsIamRoleArn,
  validateAwsServiceHost,
  type AwsTemporaryCredentials,
} from "@flamingo/core";
import { DatabaseKeyring, KEY_TABLES_SQL, type SealedValue } from "./database-keyring.ts";
import { orgMemberOnly } from "../auth.ts";
import { requestTokens, toBase64Utf8 } from "../oauth-tokens.ts";
import { workloadConnectionSubject } from "../workload-identity.ts";
import type { Env } from "../env.ts";

const CLIENT_TOKEN_REFRESH_MARGIN_MS = 60_000;
/** Safe default TTL (5 minutes) when an OAuth `client_credentials` response omits `expires_in`. */
const CLIENT_TOKEN_DEFAULT_TTL_MS = 300_000;
const AWS_STS_REFRESH_MARGIN_MS = 120_000;
const AWS_STS_SCOPE_KEY = "__aws_sts__";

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

function replaceResourcesByKind(
  existing: readonly GrantedResource[],
  kind: string | undefined,
  next: readonly GrantedResource[],
): GrantedResource[] {
  if (kind === undefined) return dedupeGrantedResources(next);
  return dedupeGrantedResources([...existing.filter((item) => item.kind !== kind), ...next]);
}

function effectiveGrantPolicyKey(api: PageApi): string {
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

export function denied(message = "This connection needs a current grant from its maintainer."): never {
  throw new FlamingoError("FORBIDDEN_SCOPE", message);
}

export function isManagementUserAuth(auth: AuthContext): boolean {
  if (auth.isGuest || auth.member?.isGuest || auth.member?.roles.includes("guest")) return false;
  return Boolean(
    auth.uid && auth.member && auth.principalType === "user" && !auth.agent && !auth.bindingId &&
    !auth.roleSimulation && !auth.claims?.act && !auth.extensionId && !auth.session &&
    (!auth.actorAgent || auth.scopes.includes("connections:manage")),
  );
}

export function isPersonalUserAuth(auth: AuthContext): boolean {
  return Boolean(
    auth.uid && auth.member && auth.principalType === "user" && !auth.agent && !auth.actorAgent &&
    !auth.bindingId && !auth.roleSimulation && !auth.claims?.act && !auth.session,
  );
}

export function managementUser(auth: AuthContext): string {
  return accountUser(orgMemberOnly(auth));
}

/** Personal account cleanup also permits explicitly authorized delegated logins. */
export function accountUser(auth: AuthContext): string {
  if (!auth.uid || !auth.member || auth.principalType !== "user" || auth.agent || auth.bindingId ||
      auth.roleSimulation || auth.claims?.act || auth.extensionId || auth.session ||
      (auth.actorAgent && !auth.scopes.includes("connections:manage"))) {
    return denied("Use a user login authorized to manage connections.");
  }
  return auth.uid;
}

export function personalUser(auth: AuthContext): string {
  if (!auth.uid || !auth.member || auth.principalType !== "user" || auth.agent || auth.actorAgent ||
      auth.bindingId || auth.roleSimulation || auth.claims?.act || auth.session) {
    return denied("Use a signed-in personal session to authorize this account.");
  }
  return auth.uid;
}

export function isOAuth(reg: Registration) {
  return reg.kind === "oauth2";
}

export function isClientCredentials(
  reg: Registration,
): reg is Extract<Registration, { kind: "oauth2" }> & { grantType: "client_credentials" } {
  return reg.kind === "oauth2" && reg.grantType === "client_credentials";
}

export function isUserOAuth(reg: Registration): boolean {
  return reg.kind === "oauth2" && reg.grantType !== "client_credentials";
}

export function isAwsOidc(
  reg: Registration,
): reg is Extract<Registration, { kind: "aws_oidc" }> {
  return reg.kind === "aws_oidc";
}

export function buildAwsRoleSessionName(connectionName: string): string {
  const sanitized = `flamingo-${connectionName}`.replace(/[^\w+=,.@-]/g, "-").slice(0, 64);
  return sanitized.length >= 2 ? sanitized : "flamingo";
}

export function buildAwsOidcSummary(
  orgId: string,
  instanceId: string,
  registration: Extract<Registration, { kind: "aws_oidc" }>,
  issuer: string,
): AwsOidcSummary {
  const normalizedIssuer = issuer.trim().replace(/\/+$/, "");
  const subject = workloadConnectionSubject(orgId, instanceId);
  const audience = registration.audience;
  const parsedRole = parseAwsIamRoleArn(registration.roleArn);
  let trustPolicyJson = "";
  if (normalizedIssuer.startsWith("https://")) {
    try {
      const policy = buildAwsOidcTrustPolicy({
        issuer: normalizedIssuer,
        subject,
        audience,
        ...(parsedRole ? { accountId: parsedRole.accountId, partition: parsedRole.partition } : {}),
      });
      trustPolicyJson = JSON.stringify(policy, null, 2);
    } catch {
      trustPolicyJson = "";
    }
  }
  return { issuer: normalizedIssuer, subject, audience, trustPolicyJson };
}

/** Encode a sealed `basic` secret (`username:password` or JSON `{ username, password }`) per RFC 7617. */
export function encodeBasicSecret(secret: string): string {
  if (secret.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(secret);
    } catch {
      throw new FlamingoError("INVALID_QUERY", "Basic auth secret JSON is malformed.");
    }
    if (
      parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).username === "string" &&
      typeof (parsed as Record<string, unknown>).password === "string"
    ) {
      const { username, password } = parsed as { username: string; password: string };
      if (/[\r\n\0:]/.test(username) || /[\r\n\0]/.test(password)) {
        throw new FlamingoError("INVALID_QUERY", "Basic auth username cannot contain ':' or control characters.");
      }
      if (!username && !password) {
        throw new FlamingoError("INVALID_QUERY", "Supply a username or password for HTTP Basic auth.");
      }
      return toBase64Utf8(`${username}:${password}`);
    }
    throw new FlamingoError("INVALID_QUERY", "Basic auth secret JSON must contain string username and password fields.");
  }
  if (/[\r\n\0]/.test(secret)) {
    throw new FlamingoError("INVALID_QUERY", "Basic auth secret cannot contain control characters.");
  }
  return toBase64Utf8(secret.includes(":") ? secret : `${secret}:`);
}

/** Parse and strictly validate a sealed `headers` JSON object against the registered header allowlist. */
export function parseHeadersSecret(fields: readonly string[], secret: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw new FlamingoError("INVALID_QUERY", "Multi-header secret must be a JSON object mapping each registered header to its value.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new FlamingoError("INVALID_QUERY", "Multi-header secret must be a JSON object.");
  }
  const raw = parsed as Record<string, unknown>;
  const allowed = new Set(fields);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new FlamingoError("INVALID_QUERY", `Unexpected header '${key}' in multi-header secret.`);
    }
  }
  const out: Record<string, string> = {};
  for (const field of fields) {
    const value = raw[field];
    if (typeof value !== "string" || !value || /[\r\n\0]/.test(value)) {
      throw new FlamingoError("INVALID_QUERY", `Header '${field}' must have a non-empty single-line string value.`);
    }
    out[field] = value;
  }
  return out;
}

export function validateConnectionSecret(registration: Registration, secret?: string): void {
  if (isAwsOidc(registration)) {
    if (secret !== undefined && secret.length > 0) {
      throw new FlamingoError("INVALID_QUERY", "Keyless AWS OIDC connections do not accept a static secret.");
    }
    return;
  }
  if (secret === undefined || secret.length === 0) {
    throw new FlamingoError("INVALID_QUERY", "Supply a credential secret for this connection.");
  }
  if (registration.kind === "basic") {
    encodeBasicSecret(secret);
  } else if (registration.kind === "headers") {
    parseHeadersSecret(registration.fields, secret);
  }
}

export function checkConsumer(name: string, registration: Registration, consumer: Consumer) {
  const { hosts, auth, methods } = consumer.api;
  if (!hosts.length || auth.type !== "connection" || auth.name !== name) denied();
  if (isAwsOidc(registration)) {
    for (const host of hosts) {
      try {
        validateAwsServiceHost(host, registration.region, registration.services);
      } catch (err) {
        denied(err instanceof FlamingoError ? err.message : undefined);
      }
    }
  } else {
    const allowed = registration.hosts ?? [registration.host];
    if (!hosts.every(host => allowed.includes(host))) denied();
  }
  if (!isOAuth(registration) && auth.scopes.length) denied("Only OAuth connections accept scopes.");
  if (auth.tools.length && (methods.length !== 1 || methods[0] !== "POST")) denied("MCP tools require POST only.");
  if (auth.allowedOperations?.some(rule => rule.hosts?.some(host => !hosts.includes(host)))) {
    denied("Allowed operation rules may only reference hosts declared by the API.");
  }
}

export class ConnectionStore {
  private tokenRefresh = new Map<string, Promise<string>>();
  private awsRefresh = new Map<string, Promise<AwsTemporaryCredentials>>();
  constructor(
    private storage: DurableObjectStorage,
    private keys: DatabaseKeyring,
    private awsOidc?: AwsOidcDeps,
  ) {}

  private read(name: string) {
    const row = this.storage.sql.exec<{ name: string; registration: string; maintainers: string; credential: string; suspended: number; revision: string }>(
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

  list(auth: AuthContext, issuerOverride?: string) {
    const uid = managementUser(auth);
    const resolvedIssuer = (issuerOverride ?? this.awsOidc?.issuer() ?? "").trim().replace(/\/+$/, "");
    return this.storage.sql.exec<{ name: string }>("SELECT name FROM _connections ORDER BY name").toArray().flatMap(({ name }) => {
      const { connection, instance } = this.read(name)!;
      const manages = connection.maintainers.includes(uid);
      if (!manages && !auth.member?.roles.includes("admin")) return [];
      const grants = this.storage.sql.exec<{
        db: string; alias: string; generation: string; grant_key: string; automated: number; policy: string; resources_json: string;
      }>(
        "SELECT db, alias, generation, grant_key, automated, policy, resources_json FROM _connection_grants WHERE name = ?", name,
      ).toArray().map(({ resources_json, ...grant }) => ({
        ...grant,
        resources: parseGrantedResources(resources_json),
      }));
      const awsOidc = isAwsOidc(connection.registration) && instance && this.awsOidc
        ? buildAwsOidcSummary(this.awsOidc.orgId, instance, connection.registration, resolvedIssuer)
        : undefined;
      return [{ ...connection, ...(awsOidc ? { awsOidc } : {}), manages, grants }];
    });
  }

  // Only report availability for declarations the caller can already see.
  pending(consumers: Consumer[]) {
    return consumers.flatMap((consumer) => {
      const spec = consumer.api.auth;
      if (spec.type !== "connection") return [];
      const grant = this.storage.sql.exec<{ policy: string }>(
        "SELECT policy FROM _connection_grants WHERE name = ? AND db = ? AND alias = ? AND generation = ?",
        spec.name, consumer.db, consumer.alias, consumer.generation,
      ).toArray()[0];
      if (grant?.policy === JSON.stringify(consumer.api)) return [];
      return [{ ...consumer, name: spec.name, scopes: spec.scopes, tools: spec.tools, registered: !!this.read(spec.name) }];
    });
  }

  async change(auth: AuthContext, name: string, revision: string, change: Change, audit: () => void) {
    const uid = managementUser(auth);
    let secretToSeal: string | null = null;
    if (change.action === "create") {
      const registration = registrationFrom(change.registration);
      validateConnectionSecret(registration, change.secret);
      secretToSeal = isAwsOidc(registration) ? "" : change.secret!;
    } else if (change.action === "rotate") {
      const existing = this.read(name)?.connection;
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
      const current = this.read(name)?.connection;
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
            this.writeGrantSync({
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

  private writeGrantSync(params: {
    name: string;
    current: Connection;
    consumer: Consumer;
    automated?: boolean;
    resources?: readonly GrantedResource[];
  }): { grantKey: string; automated: boolean; resources: GrantedResource[] } {
    const { name, current, consumer, automated, resources } = params;
    const sql = this.storage.sql;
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

  private installedGrant(consumer: Consumer) {
    const grant = this.storage.sql.exec<{ name: string; grant_key: string; automated: number; policy: string; resources_json: string }>(
      "SELECT name, grant_key, automated, policy, resources_json FROM _connection_grants WHERE db = ? AND alias = ? AND generation = ?",
      consumer.db, consumer.alias, consumer.generation,
    ).toArray()[0];
    if (!grant || grant.policy !== JSON.stringify(consumer.api)) return null;
    const current = this.read(grant.name);
    if (!current || current.connection.suspended) return null;
    return { grant, connection: current.connection, instance: current.instance };
  }

  private readViewerResourcesSync(connectionName: string, databaseId: string, principalId: string): GrantedResource[] {
    const row = this.storage.sql.exec<{ resources_json: string }>(
      "SELECT resources_json FROM _conn_viewer_resources WHERE connection_name = ? AND database_id = ? AND principal_id = ?",
      connectionName, databaseId, principalId,
    ).toArray()[0];
    return parseGrantedResources(row?.resources_json);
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
    const uid = managementUser(auth);
    return this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      const current = this.read(connectionName)?.connection;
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
    const uid = managementUser(auth);
    const { connectionName, databaseId, alias, kind, resourceId } = input;
    return this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      const current = this.read(connectionName)?.connection;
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

  findMaintainedGrantConsumer(
    auth: AuthContext,
    databaseId: string,
    alias: string,
  ): MaintainedGrantConsumer | null {
    if (!isManagementUserAuth(auth) || !auth.uid) return null;
    const grant = this.storage.sql.exec<{
      name: string;
      alias: string;
      generation: string;
      policy: string;
    }>(
      "SELECT name, alias, generation, policy FROM _connection_grants WHERE db = ? AND alias = ?",
      databaseId, alias,
    ).toArray()[0];
    if (!grant) return null;
    const stored = this.read(grant.name);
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

  setViewerResources(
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
    return this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      const current = this.read(connectionName)?.connection;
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
      const existing = this.readViewerResourcesSync(connectionName, databaseId, principalId);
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
    const { connectionName, databaseId, principalId, alias, kind, resourceId } = input;
    const actingForSelf = Boolean(auth.uid && auth.uid === principalId);
    const callerUid = actingForSelf ? personalUser(auth) : managementUser(auth);
    return this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      const current = this.read(connectionName)?.connection;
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
      const next = this.readViewerResourcesSync(connectionName, databaseId, principalId).filter(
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
    const uid = managementUser(auth);
    const { consumer, automated, resources } = input;
    if (consumer.api.auth.type !== "connection") {
      throw new FlamingoError("INVALID_QUERY", "This API does not use a shared organization connection.");
    }
    const name = consumer.api.auth.name;
    return this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      const current = this.read(name)?.connection;
      if (!current) denied("Set up this organization connection in Settings before approving access.");
      if (current.suspended) denied("Resume this connection before granting access.");
      const isAdmin = Boolean(auth.member?.roles.includes("admin"));
      if (!isAdmin && !current.maintainers.includes(uid)) {
        denied("Only an organization admin or connection maintainer can approve this connection.");
      }
      const written = this.writeGrantSync({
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
        inspection: this.inspectConsumer(consumer, auth),
      };
    });
  }

  inspectConsumer(consumer: Consumer, auth: AuthContext): ConnectionConsumerInspection {
    const connectionName = consumer.api.auth.type === "connection" ? consumer.api.auth.name : "";
    const stored = connectionName ? this.read(connectionName) : null;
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
    const match = this.installedGrant(consumer);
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
      ? this.readViewerResourcesSync(connectionName, consumer.db, auth.uid)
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

  inspectConsumers(consumers: readonly Consumer[], auth: AuthContext): ConnectionConsumerInspection[] {
    return consumers.map((consumer) => this.inspectConsumer(consumer, auth));
  }

  maintainersOf(name: string): string[] {
    return this.read(name)?.connection.maintainers ?? [];
  }

  canConnect(consumer: Consumer) {
    const match = this.installedGrant(consumer);
    return !!match && isUserOAuth(match.connection.registration);
  }

  resolve(consumer: Consumer, auth: AuthContext) {
    if (auth.roleSimulation || auth.claims?.act) return null;
    const match = this.installedGrant(consumer);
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
      ? this.readViewerResourcesSync(name, consumer.db, auth.uid)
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

  async discoveryCredential(
    auth: AuthContext,
    name: string,
    issuerOverride?: string,
  ): Promise<DiscoveryCredentialResult> {
    const uid = managementUser(auth);
    const current = this.read(name);
    if (!current) denied("Set up this organization connection in Settings first.");
    const isAdmin = Boolean(auth.member?.roles.includes("admin"));
    if (!isAdmin && !current.connection.maintainers.includes(uid)) {
      denied("Only an organization admin or connection maintainer can browse resources for this connection.");
    }
    const { connection, sealed, instance } = current;
    if (connection.suspended) denied("Resume this connection before browsing resources.");
    if (isAwsOidc(connection.registration)) {
      if (!instance) denied("This AWS OIDC connection is missing its instance identity.");
      const credentials = await this.fetchAwsCredentials(
        name,
        connection.registration,
        instance,
        connection.revision,
        issuerOverride,
      );
      return { kind: "aws_oidc", registration: connection.registration, credentials };
    }
    const secret = await this.keys.open("secrets", "connection/" + name, sealed);
    if (this.read(name)?.connection.revision !== connection.revision) denied();
    if (isClientCredentials(connection.registration)) {
      const token = await this.fetchClientToken(
        name,
        connection.registration,
        connection.revision,
        secret,
        [],
        false,
      );
      return { kind: "bearer", registration: connection.registration, token };
    }
    return { kind: "secret", registration: connection.registration, secret };
  }

  async testCredential(auth: AuthContext, name: string, revision?: string) {
    const uid = managementUser(auth);
    const current = this.read(name);
    if (!current?.connection.maintainers.includes(uid)) denied("Only a named maintainer may test this connection.");
    const { connection, sealed, instance } = current;
    if (connection.suspended) denied("Resume this connection before testing it.");
    if (revision && revision !== connection.revision) denied("Connection changed. Reload the manager.");
    const secret = await this.keys.open("secrets", "connection/" + name, sealed);
    if (this.read(name)?.connection.revision !== connection.revision) denied();
    return { registration: connection.registration, revision: connection.revision, instance, secret };
  }

  async credential(consumer: Consumer, auth: AuthContext, key: string, revision: string) {
    const current = this.resolve(consumer, auth);
    if (!current || current.key !== key || current.revision !== revision) denied();
    const secret = await this.keys.open("secrets", "connection/" + current.name, this.read(current.name)!.sealed);
    if (this.resolve(consumer, auth)?.revision !== revision) denied();
    return secret;
  }

  private async fetchClientToken(
    name: string,
    registration: Extract<Registration, { kind: "oauth2" }>,
    revision: string,
    clientSecret: string,
    requestedScopes: readonly string[],
    forceRefresh = false,
  ): Promise<string> {
    const scopes = requestedScopes.length
      ? [...new Set(requestedScopes)].sort()
      : [...new Set(registration.defaultScopes ?? [])].sort();
    const scopeKey = scopes.join(" ");
    if (forceRefresh) {
      this.storage.sql.exec(
        "DELETE FROM _connection_tokens WHERE name = ? AND scope_key = ? AND revision = ?",
        name, scopeKey, revision,
      );
    } else {
      const cached = this.storage.sql.exec<{ revision: string; token: string; expires_at: number | null }>(
        "SELECT revision, token, expires_at FROM _connection_tokens WHERE name = ? AND scope_key = ?",
        name, scopeKey,
      ).toArray()[0];
      if (
        cached &&
        cached.revision === revision &&
        cached.expires_at !== null &&
        cached.expires_at > Date.now() + CLIENT_TOKEN_REFRESH_MARGIN_MS
      ) {
        const accessToken = await this.keys.open(
          "secrets",
          "connection-token/" + name + "/" + scopeKey,
          JSON.parse(cached.token) as SealedValue,
        );
        const live = this.read(name)?.connection;
        if (live && !live.suspended && live.revision === revision) return accessToken;
      }
    }

    const inflightKey = `${name}\0${scopeKey}\0${revision}\0${forceRefresh ? "refresh" : "get"}`;
    let pending = this.tokenRefresh.get(inflightKey);
    if (!pending) {
      pending = (async () => {
        const config = resolveOAuthConfig(registration);
        const { tokens } = await requestTokens(
          {
            ...config,
            apiId: name,
            principal: "client_credentials",
            binding: revision,
            clientId: registration.clientId,
            clientSecret,
            pkce: false,
          },
          {
            grant_type: "client_credentials",
            ...(scopes.length ? { scope: scopes.join(config.scopeSeparator) } : {}),
          },
          scopes,
        );
        const expiresAt =
          tokens.expiresAt !== null && Number.isFinite(tokens.expiresAt)
            ? tokens.expiresAt
            : Date.now() + CLIENT_TOKEN_DEFAULT_TTL_MS;
        const sealed = await this.keys.seal("secrets", "connection-token/" + name + "/" + scopeKey, tokens.accessToken);
        this.storage.transactionSync(() => {
          const live = this.read(name)?.connection;
          if (!live || live.suspended || live.revision !== revision) return;
          this.storage.sql.exec(
            "INSERT OR REPLACE INTO _connection_tokens VALUES (?, ?, ?, ?, ?)",
            name, scopeKey, revision, JSON.stringify(sealed), expiresAt,
          );
        });
        return tokens.accessToken;
      })().finally(() => this.tokenRefresh.delete(inflightKey));
      this.tokenRefresh.set(inflightKey, pending);
    }
    return pending;
  }

  async clientToken(
    consumer: Consumer,
    auth: AuthContext,
    key: string,
    revision: string,
    scopes: readonly string[],
    forceRefresh = false,
  ) {
    const current = this.resolve(consumer, auth);
    if (!current || current.key !== key || current.revision !== revision || !isClientCredentials(current.registration)) {
      denied();
    }
    const clientSecret = await this.keys.open("secrets", "connection/" + current.name, this.read(current.name)!.sealed);
    if (this.resolve(consumer, auth)?.revision !== revision) denied();
    const token = await this.fetchClientToken(
      current.name,
      current.registration,
      revision,
      clientSecret,
      scopes,
      forceRefresh,
    );
    if (this.resolve(consumer, auth)?.revision !== revision) denied();
    return token;
  }

  async testClientToken(auth: AuthContext, name: string, revision?: string, forceRefresh = false) {
    const plan = await this.testCredential(auth, name, revision);
    if (!isClientCredentials(plan.registration)) denied("This connection does not use client_credentials OAuth.");
    const accessToken = await this.fetchClientToken(
      name,
      plan.registration,
      plan.revision,
      plan.secret,
      [],
      forceRefresh,
    );
    return { registration: plan.registration, revision: plan.revision, accessToken };
  }

  private async fetchAwsCredentials(
    name: string,
    registration: Extract<Registration, { kind: "aws_oidc" }>,
    instance: string,
    revision: string,
    issuerOverride?: string,
  ): Promise<AwsTemporaryCredentials> {
    if (!this.awsOidc) {
      throw new FlamingoError("INTERNAL_ERROR", "Workload identity is not configured on this deployment.");
    }
    const cached = this.storage.sql.exec<{ revision: string; token: string; expires_at: number | null }>(
      "SELECT revision, token, expires_at FROM _connection_tokens WHERE name = ? AND scope_key = ?",
      name, AWS_STS_SCOPE_KEY,
    ).toArray()[0];
    if (
      cached &&
      cached.revision === revision &&
      cached.expires_at !== null &&
      cached.expires_at > Date.now() + AWS_STS_REFRESH_MARGIN_MS
    ) {
      const creds = JSON.parse(
        await this.keys.open(
          "secrets",
          "connection-token/" + name + "/" + AWS_STS_SCOPE_KEY,
          JSON.parse(cached.token) as SealedValue,
        ),
      ) as AwsTemporaryCredentials;
      const live = this.read(name)?.connection;
      if (live && !live.suspended && live.revision === revision) return creds;
    }

    const inflightKey = `${name}\0${instance}\0${revision}`;
    let pending = this.awsRefresh.get(inflightKey);
    if (!pending) {
      const awsOidc = this.awsOidc;
      pending = (async () => {
        const issuer = (issuerOverride ?? awsOidc.issuer() ?? "").trim().replace(/\/+$/, "");
        if (!issuer) {
          throw new FlamingoError("INTERNAL_ERROR", "Workload identity issuer origin is not configured.", {
            hint: "Configure PUBLIC_ORIGIN on the Flamingo Worker so AWS OIDC tokens have a canonical HTTPS issuer.",
          });
        }
        const subject = workloadConnectionSubject(awsOidc.orgId, instance);
        const webIdentityToken = await awsOidc.mintToken({
          issuer,
          subject,
          audience: registration.audience,
        });
        const creds = await assumeRoleWithWebIdentity({
          roleArn: registration.roleArn,
          region: registration.region,
          webIdentityToken,
          roleSessionName: buildAwsRoleSessionName(name),
          durationSeconds: registration.durationSeconds,
        });
        const sealed = await this.keys.seal(
          "secrets",
          "connection-token/" + name + "/" + AWS_STS_SCOPE_KEY,
          JSON.stringify(creds),
        );
        this.storage.transactionSync(() => {
          const live = this.read(name)?.connection;
          if (!live || live.suspended || live.revision !== revision) return;
          this.storage.sql.exec(
            "INSERT OR REPLACE INTO _connection_tokens VALUES (?, ?, ?, ?, ?)",
            name, AWS_STS_SCOPE_KEY, revision, JSON.stringify(sealed), creds.expiresAtMs,
          );
        });
        return creds;
      })().finally(() => this.awsRefresh.delete(inflightKey));
      this.awsRefresh.set(inflightKey, pending);
    }
    return pending;
  }

  async awsCredentials(
    consumer: Consumer,
    auth: AuthContext,
    key: string,
    revision: string,
    issuerOverride?: string,
  ): Promise<AwsTemporaryCredentials> {
    const current = this.resolve(consumer, auth);
    if (!current || current.key !== key || current.revision !== revision || !isAwsOidc(current.registration) || !current.instance) {
      denied();
    }
    const creds = await this.fetchAwsCredentials(
      current.name,
      current.registration,
      current.instance,
      revision,
      issuerOverride,
    );
    if (this.resolve(consumer, auth)?.revision !== revision) denied();
    return creds;
  }

  async testAwsCredentials(auth: AuthContext, name: string, revision?: string, issuerOverride?: string) {
    const uid = managementUser(auth);
    const current = this.read(name);
    if (!current?.connection.maintainers.includes(uid)) denied("Only a named maintainer may test this connection.");
    const { connection, instance } = current;
    if (connection.suspended) denied("Resume this connection before testing it.");
    if (revision && revision !== connection.revision) denied("Connection changed. Reload the manager.");
    if (!isAwsOidc(connection.registration) || !instance) {
      denied("This connection does not use AWS OIDC.");
    }
    const credentials = await this.fetchAwsCredentials(
      name,
      connection.registration,
      instance,
      connection.revision,
      issuerOverride,
    );
    if (this.read(name)?.connection.revision !== connection.revision) denied();
    return { registration: connection.registration, revision: connection.revision, instance, credentials };
  }
}
