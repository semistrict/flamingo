import { siteNotFound } from "@flamingo/protocol";
import type { DbMeta } from "./types.ts";

export function getMetaValue(sql: SqlStorage, key: string): string | null {
  const row = sql
    .exec<{ v: string }>("SELECT v FROM _meta WHERE k = ?", key)
    .toArray()[0];
  return row?.v ?? null;
}

export function setMetaValue(sql: SqlStorage, key: string, value: string): void {
  sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES (?, ?)", key, value);
}

export function deleteMetaValue(sql: SqlStorage, key: string): void {
  sql.exec("DELETE FROM _meta WHERE k = ?", key);
}

export function remainingOpsSync(
  sql: SqlStorage,
  resetsAt: string | null = getMetaValue(sql, "quota_resets_at"),
): number {
  return resetsAt && Date.parse(resetsAt) > Date.now()
    ? Number(getMetaValue(sql, "quota_ops_remaining") ?? "0")
    : 0;
}

/** Storage quota is cumulative across billing periods and never expires at `quota_resets_at`. */
export function remainingStorageBytesSync(sql: SqlStorage): number {
  return Math.max(0, Number(getMetaValue(sql, "quota_storage_remaining") ?? "0"));
}

export function getMetaSync(sql: SqlStorage): DbMeta | null {
  if (!getMetaValue(sql, "org_id") || !getMetaValue(sql, "database_id")) return null;
  return getMetaOrThrow(sql);
}

export function getMetaOrThrow(sql: SqlStorage): DbMeta {
  const orgId = getMetaValue(sql, "org_id");
  const databaseId = getMetaValue(sql, "database_id");
  if (!orgId || !databaseId) {
    // A Durable Object exists for any ID a caller makes up; only creating a site sets it up.
    throw siteNotFound();
  }
  const quotaResetsAt = getMetaValue(sql, "quota_resets_at") ?? new Date().toISOString();
  return {
    orgId,
    databaseId,
    name: getMetaValue(sql, "name") ?? databaseId,
    ownerId: getMetaValue(sql, "owner_id") || null,
    seq: Number(getMetaValue(sql, "seq") ?? "0"),
    quotaOpsRemaining: remainingOpsSync(sql, quotaResetsAt),
    quotaStorageRemaining: remainingStorageBytesSync(sql),
    quotaHardLimit: getMetaValue(sql, "quota_hard_limit") !== "0",
    quotaResetsAt,
    rulesVersion: Number(getMetaValue(sql, "rules_version") ?? "1"),
  };
}
