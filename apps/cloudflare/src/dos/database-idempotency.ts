import { FlamingoError, type AuthContext } from "@flamingo/protocol";
import type { ColumnCodec, DataCodec } from "./data-codec.ts";

export const IDEMPOTENCY_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS _idempotency (
    key TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    response_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
`;

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export interface DatabaseIdempotencyDependencies {
  sql: SqlStorage;
  codec: Pick<DataCodec, "column">;
  scheduleGcSync(runAt: number): void;
}

/**
 * Per-principal idempotency cache (`_idempotency`) sub-store for `DatabaseDO`:
 * scopes keys to principal/session/surface/agent, detects payload conflicts,
 * persists sealed responses with a 24h TTL, and garbage-collects expired rows.
 */
export class DatabaseIdempotencyStore {
  private readonly requestColumn: ColumnCodec;
  private readonly responseColumn: ColumnCodec;

  constructor(private readonly deps: DatabaseIdempotencyDependencies) {
    this.requestColumn = deps.codec.column("_idempotency", "request_hash");
    this.responseColumn = deps.codec.column("_idempotency", "response_json");
  }

  /**
   * The row an idempotency key is stored under: one per principal (user, AgentSession, surface,
   * acting agent), so one caller's key never replays another caller's response.
   */
  private scopedKey(auth: AuthContext, key: string): string {
    return `${JSON.stringify([
      auth.principalType,
      auth.uid ?? "",
      auth.session?.id ?? "",
      auth.surface ?? "",
      auth.actorAgent?.id ?? "",
    ])}:${key}`;
  }

  /**
   * The response stored for `auth`'s retried request, or `null`. `requestHash` is the SHA-256 of
   * the request; it is stored like other content (bound to the principal's row).
   */
  checkSync<T>(auth: AuthContext, key: string, requestHash: string): T | null {
    const storageKey = this.scopedKey(auth, key);
    const row = this.deps.sql
      .exec<{ request_hash: SqlStorageValue; response_json: SqlStorageValue; expires_at: number }>(
        "SELECT request_hash, response_json, expires_at FROM _idempotency WHERE key = ?",
        storageKey,
      )
      .toArray()[0];
    if (!row || row.expires_at < Date.now()) return null;
    if (this.requestColumn.decodeText(storageKey, row.request_hash) !== requestHash) {
      throw new FlamingoError(
        "IDEMPOTENCY_CONFLICT",
        `Idempotency-Key '${key}' was already used with a different request payload.`,
      );
    }
    return this.responseColumn.decodeJson<T>(storageKey, row.response_json)!;
  }

  saveSync(auth: AuthContext, key: string, requestHash: string, response: unknown): void {
    const storageKey = this.scopedKey(auth, key);
    const expiresAt = Date.now() + IDEMPOTENCY_TTL_MS;
    this.deps.sql.exec(
      "INSERT OR REPLACE INTO _idempotency (key, request_hash, response_json, expires_at) VALUES (?, ?, ?, ?)",
      storageKey,
      this.requestColumn.encodeText(storageKey, requestHash),
      this.responseColumn.encodeJson(storageKey, response),
      expiresAt,
    );
    this.deps.scheduleGcSync(expiresAt);
  }

  /** Delete expired idempotency entries, and come back when the next one expires. */
  collectExpiredSync(now: number): void {
    this.deps.sql.exec("DELETE FROM _idempotency WHERE expires_at <= ?", now);
    const next = this.deps.sql.exec<{ at: number | null }>("SELECT MIN(expires_at) AS at FROM _idempotency").one().at;
    if (next !== null) this.deps.scheduleGcSync(next);
  }
}
