import type { AuthContext } from "@flamingo/protocol";
import { isAuthenticatedOrgMember } from "@flamingo/core";
import type { LiveSocketAuthDependencies, SocketAuthAccessor, WsAttachment } from "./types.ts";

export type SocketAuthStoreDependencies = Pick<
  LiveSocketAuthDependencies,
  "sql" | "getWebSockets" | "socketAuthColumn"
>;

/** Persists and caches hibernating LiveQuery socket callers in `_live_sockets`. */
export class SocketAuthStore implements SocketAuthAccessor {
  private readonly socketAuthCache = new Map<string, AuthContext>();

  constructor(private readonly deps: SocketAuthStoreDependencies) {}

  /** The signed-in org member a socket authenticated as (`null` if missing/invalid). */
  socketAuth(att: WsAttachment): AuthContext | null {
    const cached = this.socketAuthCache.get(att.socketId);
    if (cached) return cached;
    const row = this.deps.sql
      .exec<{ auth_json: SqlStorageValue }>("SELECT auth_json FROM _live_sockets WHERE socket_id = ?", att.socketId)
      .toArray()[0];
    if (!row) return null;
    const auth = this.deps.socketAuthColumn.decodeJson<AuthContext>(att.socketId, row.auth_json);
    if (!auth || !isAuthenticatedOrgMember(auth) || auth.orgId !== att.orgId) return null;
    this.socketAuthCache.set(att.socketId, auth);
    return auth;
  }

  /**
   * Store a live socket's caller and cache it: when the socket connects, and when its caller
   * changes (a fresh token, new roles or grants).
   */
  storeSocketAuthSync(socketId: string, auth: AuthContext): void {
    this.deps.sql.exec(
      `INSERT INTO _live_sockets (socket_id, auth_json, created_at) VALUES (?, ?, ?)
       ON CONFLICT(socket_id) DO UPDATE SET auth_json = excluded.auth_json`,
      socketId,
      this.deps.socketAuthColumn.encodeJson(socketId, auth),
      Date.now(),
    );
    this.socketAuthCache.set(socketId, auth);
  }

  deleteSocketAuthSync(socketId: string): void {
    this.deps.sql.exec("DELETE FROM _live_sockets WHERE socket_id = ?", socketId);
    this.socketAuthCache.delete(socketId);
  }

  clearCache(): void {
    this.socketAuthCache.clear();
  }

  /** Drop stored callers of sockets that went away without a close event, and sweep expired pending-auth sockets. */
  pruneDeadSocketsSync(): void {
    const now = Date.now();
    const live = new Set<string>();
    for (const ws of this.deps.getWebSockets()) {
      const att = ws.deserializeAttachment() as (WsAttachment & { pendingAuth?: boolean; authDeadlineMs?: number }) | null;
      if (att?.pendingAuth && typeof att.authDeadlineMs === "number" && att.authDeadlineMs <= now) {
        try {
          ws.close(1008, "Authentication timeout");
        } catch {
          // already closed
        }
        continue;
      }
      if (att) live.add(att.socketId);
    }
    for (const { socket_id } of this.deps.sql
      .exec<{ socket_id: string }>("SELECT socket_id FROM _live_sockets")
      .toArray()) {
      if (!live.has(socket_id)) {
        this.deleteSocketAuthSync(socket_id);
      }
    }
  }
}
