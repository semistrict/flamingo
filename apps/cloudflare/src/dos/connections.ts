import { ConnectionNameSchema, ConnectionRegistrationSchema, type ConnectionRegistration, FlamingoError, type AuthContext, type PageApi } from "@flamingo/protocol";
import { DatabaseKeyring, KEY_TABLES_SQL, type SealedValue } from "./database-keyring.ts";
import { orgMemberOnly } from "../auth.ts";
import type { Env } from "../env.ts";

export const CONNECTION_TABLES = KEY_TABLES_SQL + `
  CREATE TABLE IF NOT EXISTS _connections (
    name TEXT PRIMARY KEY, registration TEXT NOT NULL, maintainers TEXT NOT NULL,
    credential TEXT NOT NULL, suspended INTEGER NOT NULL, revision TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _connection_grants (
    db TEXT NOT NULL, alias TEXT NOT NULL, name TEXT NOT NULL, generation TEXT NOT NULL,
    grant_key TEXT NOT NULL, automated INTEGER NOT NULL, policy TEXT NOT NULL,
    PRIMARY KEY(db, alias)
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

export interface Consumer {
  db: string;
  alias: string;
  generation: string;
  api: PageApi;
}
export interface Connection {
  name: string;
  registration: Registration;
  maintainers: string[];
  suspended: boolean;
  revision: string;
}
export type Change =
  | { action: "create"; registration: Registration; secret: string }
  | { action: "rotate"; secret: string }
  | { action: "maintainers"; members: string[] }
  | { action: "grant"; consumer: Consumer; automated: boolean }
  | { action: "revoke"; grant: string }
  | { action: "suspend" | "resume" | "delete" };

export function denied(message = "This connection needs a current grant from its maintainer."): never {
  throw new FlamingoError("FORBIDDEN_SCOPE", message);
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

export function checkConsumer(name: string, registration: Registration, consumer: Consumer) {
  const { hosts, auth, methods } = consumer.api;
  const allowed = registration.hosts ?? [registration.host];
  if (!hosts.length || !hosts.every(host => allowed.includes(host)) || auth.type !== "connection" || auth.name !== name) denied();
  if (!isOAuth(registration) && auth.scopes.length) denied("Only OAuth connections accept scopes.");
  if (auth.tools.length && (methods.length !== 1 || methods[0] !== "POST")) denied("MCP tools require POST only.");
}

export class ConnectionStore {
  constructor(private storage: DurableObjectStorage, private keys: DatabaseKeyring) {}

  private read(name: string) {
    const row = this.storage.sql.exec<{ name: string; registration: string; maintainers: string; credential: string; suspended: number; revision: string }>(
      "SELECT * FROM _connections WHERE name = ?", name,
    ).toArray()[0];
    if (!row) return null;
    // Legacy rows stored the registration directly. New instances fence off personal
    // accounts from earlier connections that used the same name.
    const stored = JSON.parse(row.registration);
    const instance: string | undefined = stored.instance;
    const connection: Connection = {
      name, registration: registrationFrom(stored.registration ?? stored), maintainers: JSON.parse(row.maintainers),
      suspended: !!row.suspended, revision: row.revision,
    };
    return { connection, instance, sealed: JSON.parse(row.credential) as SealedValue };
  }

  list(auth: AuthContext) {
    const uid = managementUser(auth);
    return this.storage.sql.exec<{ name: string }>("SELECT name FROM _connections ORDER BY name").toArray().flatMap(({ name }) => {
      const { connection } = this.read(name)!;
      const manages = connection.maintainers.includes(uid);
      if (!manages && !auth.member?.roles.includes("admin")) return [];
      const grants = this.storage.sql.exec<{ db: string; alias: string; generation: string; grant_key: string; automated: number; policy: string }>(
        "SELECT db, alias, generation, grant_key, automated, policy FROM _connection_grants WHERE name = ?", name,
      ).toArray();
      return [{ ...connection, manages, grants }];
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
    const sealed = "secret" in change ? await this.keys.seal("secrets", "connection/" + name, change.secret) : null;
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
            sql.exec("DELETE FROM _connection_grants WHERE name = ?", name);
            sql.exec("DELETE FROM _connections WHERE name = ?", name);
            return audit();
          case "rotate":
            sql.exec("UPDATE _connections SET credential = ? WHERE name = ?", JSON.stringify(sealed), name);
            break;
          case "maintainers":
            if (!change.members.length || change.members.length > 32) denied("Keep between one and 32 maintainers.");
            sql.exec("UPDATE _connections SET maintainers = ? WHERE name = ?", JSON.stringify(change.members), name);
            break;
          case "suspend":
          case "resume":
            sql.exec("UPDATE _connections SET suspended = ? WHERE name = ?", Number(change.action === "suspend"), name);
            break;
          case "grant": {
            const c = change.consumer;
            if (current.suspended) denied("Resume this connection before granting access.");
            checkConsumer(name, current.registration, c);
            if (change.automated && isOAuth(current.registration)) denied("OAuth accounts require personal consent.");
            sql.exec("INSERT OR REPLACE INTO _connection_grants VALUES (?, ?, ?, ?, ?, ?, ?)",
              c.db, c.alias, name, c.generation, crypto.randomUUID(), Number(change.automated), JSON.stringify(c.api));
            break;
          }
          case "revoke":
            if (!sql.exec("DELETE FROM _connection_grants WHERE name = ? AND grant_key = ?", name, change.grant).rowsWritten) {
              denied("Grant no longer exists. Refresh Connections.");
            }
            break;
        }
        sql.exec("UPDATE _connections SET revision = ? WHERE name = ?", next, name);
      }
      audit();
    });
  }

  private installedGrant(consumer: Consumer) {
    const grant = this.storage.sql.exec<{ name: string; grant_key: string; automated: number; policy: string }>(
      "SELECT name, grant_key, automated, policy FROM _connection_grants WHERE db = ? AND alias = ? AND generation = ?",
      consumer.db, consumer.alias, consumer.generation,
    ).toArray()[0];
    if (!grant || grant.policy !== JSON.stringify(consumer.api)) return null;
    const current = this.read(grant.name);
    if (!current || current.connection.suspended) return null;
    return { grant, connection: current.connection, instance: current.instance };
  }

  canConnect(consumer: Consumer) {
    const match = this.installedGrant(consumer);
    return !!match && isOAuth(match.connection.registration);
  }

  resolve(consumer: Consumer, auth: AuthContext) {
    if (auth.roleSimulation || auth.claims?.act) return null;
    const match = this.installedGrant(consumer);
    if (!match) return null;
    const { grant, connection } = match;
    const { registration, name, revision } = connection;
    if (isOAuth(registration) || !grant.automated) {
      if (!auth.personalSession) return null;
      personalUser(auth);
    }
    return { registration, name, revision, instance: match.instance, key: grant.grant_key, maintainers: connection.maintainers };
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
}
