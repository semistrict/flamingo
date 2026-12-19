import {
  ConnectionNameSchema,
  FlamingoError,
  isPublicHostname,
  PersonalConnectionPlacementSchema,
  PersonalConnectionSecretSchema,
  type PersonalConnectionPlacement,
  type ProviderId,
} from "@flamingo/protocol";
import type { DatabaseKeyring, SealedValue } from "./database-keyring.ts";
import { encodeBasicSecret } from "./connections.ts";

export const PERSONAL_CONNECTION_TABLES = `
  CREATE TABLE IF NOT EXISTS _personal_connections (
    name TEXT PRIMARY KEY,
    preset TEXT,
    hosts_json TEXT NOT NULL,
    placement_json TEXT NOT NULL,
    label TEXT,
    secret_sealed TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _personal_connection_grants (
    name TEXT NOT NULL,
    database_id TEXT NOT NULL,
    api_alias TEXT NOT NULL,
    generation TEXT NOT NULL,
    hosts_json TEXT NOT NULL,
    paths_json TEXT NOT NULL,
    methods_json TEXT NOT NULL,
    granted_at TEXT NOT NULL,
    PRIMARY KEY (name, database_id, api_alias)
  );`;

export interface PersonalConnectionsStoreDeps {
  storage: DurableObjectStorage;
  keys: DatabaseKeyring;
}

export interface StoredPersonalConnectionGrant {
  databaseId: string;
  apiAlias: string;
  generation: string;
  hosts: string[];
  paths: string[];
  methods: string[];
  grantedAt: string;
}

export interface StoredPersonalConnection {
  name: string;
  preset: ProviderId | null;
  hosts: string[];
  placement: PersonalConnectionPlacement;
  label: string | null;
  grants: StoredPersonalConnectionGrant[];
  createdAt: string;
  updatedAt: string;
}

export interface PersonalConnectionGrantTarget {
  databaseId: string;
  apiAlias: string;
  generation: string;
  hosts: string[];
  paths: string[];
  methods: string[];
}

export interface SavePersonalConnectionInput {
  name: string;
  preset?: ProviderId | null;
  hosts: string[];
  placement: PersonalConnectionPlacement;
  label?: string | null;
  secret: string;
  grant?: PersonalConnectionGrantTarget;
}

export interface GrantPersonalConnectionInput extends PersonalConnectionGrantTarget {
  name: string;
}

export interface PersonalConnectionLookupInput extends PersonalConnectionGrantTarget {
  name: string;
}

export interface PersonalConnectionStatusResult {
  hasSaved: boolean;
  savedLabel: string | null;
  hostsMatch: boolean;
  granted: boolean;
  preset: ProviderId | null;
  hosts: string[];
  placement: PersonalConnectionPlacement | null;
}

export interface ResolvedPersonalConnectionCredential {
  name: string;
  preset: ProviderId | null;
  hosts: string[];
  placement: PersonalConnectionPlacement;
  label: string | null;
  secret: string;
}

type ConnectionRow = {
  name: string;
  preset: string | null;
  hosts_json: string;
  placement_json: string;
  label: string | null;
  secret_sealed: string;
  created_at: string;
  updated_at: string;
};

type GrantRow = {
  name: string;
  database_id: string;
  api_alias: string;
  generation: string;
  hosts_json: string;
  paths_json: string;
  methods_json: string;
  granted_at: string;
};

export function normalizePersonalConnectionName(name: string): string {
  const normalized = name.trim().toLowerCase();
  if (!ConnectionNameSchema.safeParse(normalized).success) {
    throw new FlamingoError("INVALID_QUERY", `Invalid personal connection name '${name}'.`);
  }
  return normalized;
}

export function normalizePersonalHosts(hosts: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of hosts) {
    const host = raw.trim().toLowerCase();
    if (!host || seen.has(host)) continue;
    if (!isPublicHostname(host)) {
      throw new FlamingoError("INVALID_QUERY", `Host '${raw}' is not a valid public HTTPS hostname.`);
    }
    seen.add(host);
    out.push(host);
  }
  if (!out.length || out.length > 16) {
    throw new FlamingoError("INVALID_QUERY", "Supply between 1 and 16 public HTTPS hostnames.");
  }
  return out;
}

export function hostsCover(allowedHosts: readonly string[], requestedHosts: readonly string[]): boolean {
  if (!requestedHosts.length) return false;
  const allowed = new Set(allowedHosts.map((h) => h.toLowerCase()));
  return requestedHosts.every((h) => allowed.has(h.toLowerCase()));
}

function canonicalStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function sealContext(name: string): string {
  return "personal-conn/" + name;
}

function parsePlacement(raw: string): PersonalConnectionPlacement {
  return JSON.parse(raw) as PersonalConnectionPlacement;
}

function placementsEqual(a: PersonalConnectionPlacement, b: PersonalConnectionPlacement): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "header" && b.kind === "header") {
    return a.field === b.field && (a.valuePrefix ?? undefined) === (b.valuePrefix ?? undefined);
  }
  if (a.kind === "query" && b.kind === "query") {
    return a.field === b.field && (a.valuePrefix ?? undefined) === (b.valuePrefix ?? undefined);
  }
  return true;
}

function parseStringArray(raw: string): string[] {
  return JSON.parse(raw) as string[];
}

function grantMatchesTarget(grant: GrantRow, target: PersonalConnectionGrantTarget): boolean {
  const reqHosts = canonicalStrings(target.hosts.map((h) => h.trim().toLowerCase()));
  const reqPaths = canonicalStrings(target.paths);
  const reqMethods = canonicalStrings(target.methods);
  return (
    grant.generation === target.generation &&
    grant.hosts_json === JSON.stringify(reqHosts) &&
    grant.paths_json === JSON.stringify(reqPaths) &&
    grant.methods_json === JSON.stringify(reqMethods)
  );
}

/**
 * Per-user encrypted personal connections (PATs / API keys) sub-store inside `MemberDO`.
 * Every database grant is explicitly approved and pinned to `(databaseId, apiAlias, generation, hosts, paths, methods)`.
 */
export class PersonalConnectionsStore {
  private readonly storage: DurableObjectStorage;
  private readonly keys: DatabaseKeyring;

  constructor(deps: PersonalConnectionsStoreDeps) {
    this.storage = deps.storage;
    this.keys = deps.keys;
  }

  private readConnection(name: string): ConnectionRow | null {
    return (
      this.storage.sql
        .exec<ConnectionRow>(
          `SELECT name, preset, hosts_json, placement_json, label, secret_sealed, created_at, updated_at
           FROM _personal_connections WHERE name = ?`,
          name,
        )
        .toArray()[0] ?? null
    );
  }

  private readGrantsFor(name: string): GrantRow[] {
    return this.storage.sql
      .exec<GrantRow>(
        `SELECT name, database_id, api_alias, generation, hosts_json, paths_json, methods_json, granted_at
         FROM _personal_connection_grants WHERE name = ? ORDER BY granted_at DESC`,
        name,
      )
      .toArray();
  }

  private readGrant(name: string, databaseId: string, apiAlias: string): GrantRow | null {
    return (
      this.storage.sql
        .exec<GrantRow>(
          `SELECT name, database_id, api_alias, generation, hosts_json, paths_json, methods_json, granted_at
           FROM _personal_connection_grants WHERE name = ? AND database_id = ? AND api_alias = ?`,
          name,
          databaseId,
          apiAlias,
        )
        .toArray()[0] ?? null
    );
  }

  private formatConnection(row: ConnectionRow, grantRows: GrantRow[]): StoredPersonalConnection {
    return {
      name: row.name,
      preset: (row.preset as ProviderId | null) ?? null,
      hosts: parseStringArray(row.hosts_json),
      placement: parsePlacement(row.placement_json),
      label: row.label,
      grants: grantRows.map((g) => ({
        databaseId: g.database_id,
        apiAlias: g.api_alias,
        generation: g.generation,
        hosts: parseStringArray(g.hosts_json),
        paths: parseStringArray(g.paths_json),
        methods: parseStringArray(g.methods_json),
        grantedAt: g.granted_at,
      })),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  list(): StoredPersonalConnection[] {
    const rows = this.storage.sql
      .exec<ConnectionRow>(
        `SELECT name, preset, hosts_json, placement_json, label, secret_sealed, created_at, updated_at
         FROM _personal_connections ORDER BY updated_at DESC, name ASC`,
      )
      .toArray();
    const allGrants = this.storage.sql
      .exec<GrantRow>(
        `SELECT name, database_id, api_alias, generation, hosts_json, paths_json, methods_json, granted_at
         FROM _personal_connection_grants ORDER BY granted_at DESC`,
      )
      .toArray();
    const grantsByName = new Map<string, GrantRow[]>();
    for (const g of allGrants) {
      const bucket = grantsByName.get(g.name);
      if (bucket) bucket.push(g);
      else grantsByName.set(g.name, [g]);
    }
    return rows.map((row) => this.formatConnection(row, grantsByName.get(row.name) ?? []));
  }

  async save(input: SavePersonalConnectionInput): Promise<StoredPersonalConnection> {
    const name = normalizePersonalConnectionName(input.name);
    const hosts = normalizePersonalHosts(input.hosts);
    const parsedPlacement = PersonalConnectionPlacementSchema.safeParse(input.placement);
    if (!parsedPlacement.success) {
      throw new FlamingoError("INVALID_QUERY", parsedPlacement.error.issues[0]?.message ?? "Invalid credential placement.");
    }
    const placement = parsedPlacement.data;
    const parsedSecret = PersonalConnectionSecretSchema.safeParse(input.secret);
    if (!parsedSecret.success) {
      throw new FlamingoError("INVALID_QUERY", parsedSecret.error.issues[0]?.message ?? "Invalid personal token.");
    }
    const secret = parsedSecret.data;
    if (placement.kind === "basic") {
      encodeBasicSecret(secret);
    }
    if (input.grant) {
      const grantHosts = normalizePersonalHosts(input.grant.hosts);
      if (!hostsCover(hosts, grantHosts)) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Personal connection '${name}' (${hosts.join(", ")}) cannot be granted to hosts: ${grantHosts.join(", ")}.`,
        );
      }
    }

    const label = input.label?.trim() ? input.label.trim().slice(0, 120) : null;
    const sealed = await this.keys.seal("secrets", sealContext(name), secret);
    const now = new Date().toISOString();

    return this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      const existing = this.readConnection(name);
      const createdAt = existing?.created_at ?? now;
      const effectiveLabel = label !== null ? label : (existing?.label ?? null);
      const placementChanged = Boolean(
        existing && !placementsEqual(parsePlacement(existing.placement_json), placement),
      );
      sql.exec(
        `INSERT OR REPLACE INTO _personal_connections
         (name, preset, hosts_json, placement_json, label, secret_sealed, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        name,
        input.preset ?? null,
        JSON.stringify(hosts),
        JSON.stringify(placement),
        effectiveLabel,
        JSON.stringify(sealed),
        createdAt,
        now,
      );

      if (placementChanged) {
        // Credential placement changed (e.g. header -> query or different header): invalidate all prior grants.
        sql.exec(`DELETE FROM _personal_connection_grants WHERE name = ?`, name);
      } else {
        // Remove any existing grants whose pinned hosts are no longer covered by the updated connection hosts.
        for (const existingGrant of this.readGrantsFor(name)) {
          const pinnedHosts = parseStringArray(existingGrant.hosts_json);
          if (!hostsCover(hosts, pinnedHosts)) {
            sql.exec(
              `DELETE FROM _personal_connection_grants WHERE name = ? AND database_id = ? AND api_alias = ?`,
              name,
              existingGrant.database_id,
              existingGrant.api_alias,
            );
          }
        }
      }

      if (input.grant) {
        const grantHosts = canonicalStrings(normalizePersonalHosts(input.grant.hosts));
        const grantPaths = canonicalStrings(input.grant.paths);
        const grantMethods = canonicalStrings(input.grant.methods);
        sql.exec(
          `INSERT OR REPLACE INTO _personal_connection_grants
           (name, database_id, api_alias, generation, hosts_json, paths_json, methods_json, granted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          name,
          input.grant.databaseId,
          input.grant.apiAlias,
          input.grant.generation,
          JSON.stringify(grantHosts),
          JSON.stringify(grantPaths),
          JSON.stringify(grantMethods),
          now,
        );
      }

      const row = this.readConnection(name)!;
      return this.formatConnection(row, this.readGrantsFor(name));
    });
  }

  grant(input: GrantPersonalConnectionInput): { granted: true; name: string; label: string | null } {
    const name = normalizePersonalConnectionName(input.name);
    const reqHosts = canonicalStrings(normalizePersonalHosts(input.hosts));
    const reqPaths = canonicalStrings(input.paths);
    const reqMethods = canonicalStrings(input.methods);
    const now = new Date().toISOString();

    return this.storage.transactionSync(() => {
      const row = this.readConnection(name);
      if (!row) {
        throw new FlamingoError("NOT_FOUND", `No saved personal connection named '${name}'.`, {
          hint: "Enter a personal token or API key first.",
        });
      }
      const allowedHosts = parseStringArray(row.hosts_json);
      if (!hostsCover(allowedHosts, reqHosts)) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Your personal '${name}' connection is pinned to ${allowedHosts.join(", ")} and cannot be granted to ${reqHosts.join(", ")}.`,
        );
      }
      this.storage.sql.exec(
        `INSERT OR REPLACE INTO _personal_connection_grants
         (name, database_id, api_alias, generation, hosts_json, paths_json, methods_json, granted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        name,
        input.databaseId,
        input.apiAlias,
        input.generation,
        JSON.stringify(reqHosts),
        JSON.stringify(reqPaths),
        JSON.stringify(reqMethods),
        now,
      );
      return { granted: true as const, name, label: row.label };
    });
  }

  revokeGrant(name: string, databaseId: string, apiAlias: string): boolean {
    const normalized = name.trim().toLowerCase();
    if (!ConnectionNameSchema.safeParse(normalized).success) return false;
    const res = this.storage.sql.exec(
      `DELETE FROM _personal_connection_grants WHERE name = ? AND database_id = ? AND api_alias = ?`,
      normalized,
      databaseId,
      apiAlias,
    );
    return res.rowsWritten > 0;
  }

  delete(name: string): boolean {
    const normalized = normalizePersonalConnectionName(name);
    return this.storage.transactionSync(() => {
      this.storage.sql.exec(`DELETE FROM _personal_connection_grants WHERE name = ?`, normalized);
      const res = this.storage.sql.exec(`DELETE FROM _personal_connections WHERE name = ?`, normalized);
      return res.rowsWritten > 0;
    });
  }

  getStatus(input: PersonalConnectionLookupInput): PersonalConnectionStatusResult {
    const normalized = input.name.trim().toLowerCase();
    if (!ConnectionNameSchema.safeParse(normalized).success) {
      return {
        hasSaved: false,
        savedLabel: null,
        hostsMatch: false,
        granted: false,
        preset: null,
        hosts: [],
        placement: null,
      };
    }
    const row = this.readConnection(normalized);
    if (!row) {
      return {
        hasSaved: false,
        savedLabel: null,
        hostsMatch: false,
        granted: false,
        preset: null,
        hosts: [],
        placement: null,
      };
    }
    const savedHosts = parseStringArray(row.hosts_json);
    const hostsMatch = hostsCover(savedHosts, input.hosts);
    const grantRow = hostsMatch ? this.readGrant(normalized, input.databaseId, input.apiAlias) : null;
    const granted = Boolean(grantRow && grantMatchesTarget(grantRow, input));
    return {
      hasSaved: true,
      savedLabel: row.label,
      hostsMatch,
      granted,
      preset: (row.preset as ProviderId | null) ?? null,
      hosts: savedHosts,
      placement: parsePlacement(row.placement_json),
    };
  }

  statuses(inputs: readonly PersonalConnectionLookupInput[]): PersonalConnectionStatusResult[] {
    return inputs.map((input) => this.getStatus(input));
  }

  updateLabel(name: string, label: string): void {
    const normalized = normalizePersonalConnectionName(name);
    const trimmed = label.trim().slice(0, 120);
    if (!trimmed) return;
    this.storage.sql.exec(
      `UPDATE _personal_connections SET label = ?, updated_at = ? WHERE name = ?`,
      trimmed,
      new Date().toISOString(),
      normalized,
    );
  }

  async resolveCredential(
    input: PersonalConnectionLookupInput,
  ): Promise<ResolvedPersonalConnectionCredential | null> {
    const normalized = input.name.trim().toLowerCase();
    if (!ConnectionNameSchema.safeParse(normalized).success) return null;
    const row = this.readConnection(normalized);
    if (!row) return null;
    const savedHosts = parseStringArray(row.hosts_json);
    if (!hostsCover(savedHosts, input.hosts)) return null;
    const grantRow = this.readGrant(normalized, input.databaseId, input.apiAlias);
    if (!grantRow || !grantMatchesTarget(grantRow, input)) return null;

    const secret = await this.keys.open("secrets", sealContext(normalized), JSON.parse(row.secret_sealed) as SealedValue);

    // Re-check row & grant after async unseal so concurrent revocations take effect immediately.
    const currentRow = this.readConnection(normalized);
    const currentGrant = currentRow ? this.readGrant(normalized, input.databaseId, input.apiAlias) : null;
    if (
      !currentRow ||
      !currentGrant ||
      !hostsCover(parseStringArray(currentRow.hosts_json), input.hosts) ||
      !grantMatchesTarget(currentGrant, input)
    ) {
      return null;
    }

    return {
      name: normalized,
      preset: (currentRow.preset as ProviderId | null) ?? null,
      hosts: parseStringArray(currentRow.hosts_json),
      placement: parsePlacement(currentRow.placement_json),
      label: currentRow.label,
      secret,
    };
  }

  async testCredential(name: string): Promise<ResolvedPersonalConnectionCredential> {
    const normalized = normalizePersonalConnectionName(name);
    const row = this.readConnection(normalized);
    if (!row) {
      throw new FlamingoError("NOT_FOUND", `Personal connection '${normalized}' not found.`);
    }
    const secret = await this.keys.open("secrets", sealContext(normalized), JSON.parse(row.secret_sealed) as SealedValue);
    return {
      name: normalized,
      preset: (row.preset as ProviderId | null) ?? null,
      hosts: parseStringArray(row.hosts_json),
      placement: parsePlacement(row.placement_json),
      label: row.label,
      secret,
    };
  }
}
