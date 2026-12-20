import {
  toFlamingoError,
  type AuthContext,
  type ErrorCode,
  type LiveQueryClientFrame,
  type PresenceViewer,
} from "@flamingo/protocol";
import { applyFreshMember, fetchMembersByUid, memberLookupUid } from "./member-refresh.ts";
import { computeInitials, isAuthExpired, sendWsFrame } from "./protocol.ts";
import type { LiveSocketAuthDependencies, SocketAuthAccessor, WsAttachment } from "./types.ts";

export interface PresenceCollectDeps {
  getWebSockets: LiveSocketAuthDependencies["getWebSockets"];
  socketAuth: SocketAuthAccessor["socketAuth"];
  liveAuth(att: WsAttachment): AuthContext;
}

export interface PresenceRefreshDeps extends PresenceCollectDeps {
  env: LiveSocketAuthDependencies["env"];
  getMetaSync: LiveSocketAuthDependencies["getMetaSync"];
  rolesForAuth: LiveSocketAuthDependencies["rolesForAuth"];
  storeSocketAuthSync: SocketAuthAccessor["storeSocketAuthSync"];
}

export interface PresenceFrameDeps extends PresenceRefreshDeps {
  getMetaOrThrow: LiveSocketAuthDependencies["getMetaOrThrow"];
  refreshSocketMemberAuth(att: WsAttachment, databaseId: string): Promise<AuthContext>;
}

export interface RefreshPresenceOptions {
  /** Socket being removed or evicted — excluded from refresh and final broadcast. */
  excludeSocketId?: string;
  /** Caller socket already refreshed in `handlePresenceFrame` — skip duplicate MemberDO lookup. */
  skipRefreshSocketId?: string;
}

type PendingWsAttachment = WsAttachment & { pendingAuth?: boolean };

function closeSocketSafe(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // socket already closed
  }
}

function serializeAttachmentSafe(ws: WebSocket, att: WsAttachment): void {
  try {
    ws.serializeAttachment(att);
  } catch {
    // socket already closed
  }
}

function isExcludedSocket(
  socketId: string,
  excludeSocketIds?: string | ReadonlySet<string>,
): boolean {
  if (!excludeSocketIds) return false;
  return typeof excludeSocketIds === "string"
    ? socketId === excludeSocketIds
    : excludeSocketIds.has(socketId);
}

function canParticipateInPresence(
  deps: PresenceCollectDeps,
  att: PendingWsAttachment,
  nowMs: number,
): boolean {
  if (att.authExpiredNotified || att.grantRevokedNotified || att.pendingAuth) return false;
  const auth = deps.socketAuth(att);
  if (!auth || isAuthExpired(auth, nowMs)) return false;
  try {
    deps.liveAuth(att);
    return true;
  } catch {
    return false;
  }
}

type EvictionKind = "expired" | "revoked" | "unauthenticated";

const EXPIRED_ERROR = {
  code: "TOKEN_EXPIRED" as const,
  message: "Authentication token has expired. Send { op: 'auth', token } with a fresh token to resume.",
};
const REVOKED_ERROR = {
  code: "FORBIDDEN_SCOPE" as const,
  message: "Access to this database has been revoked.",
};
const UNAUTHENTICATED_ERROR = {
  code: "UNAUTHENTICATED" as const,
  message: "Realtime connection requires a signed-in member of this organization.",
};

function evictionKindForCode(code: ErrorCode): EvictionKind {
  if (code === "TOKEN_EXPIRED") return "expired";
  if (code === "FORBIDDEN_SCOPE") return "revoked";
  return "unauthenticated";
}

function evictPresenceSocket(
  ws: WebSocket,
  att: WsAttachment,
  error: { code: ErrorCode; message: string; hint?: string },
  kind: EvictionKind,
): void {
  const alreadyNotified =
    (kind === "expired" && Boolean(att.authExpiredNotified)) ||
    (kind === "revoked" && Boolean(att.grantRevokedNotified));
  if (kind === "expired") att.authExpiredNotified = true;
  if (kind === "revoked") att.grantRevokedNotified = true;
  att.presence = undefined;
  serializeAttachmentSafe(ws, att);
  if (!alreadyNotified) {
    sendWsFrame(ws, {
      op: "error",
      code: error.code,
      message: error.message,
      ...(error.hint ? { hint: error.hint } : {}),
    });
  }
  closeSocketSafe(ws, 1008, error.code);
}

/** Evict a presence socket if already flagged revoked/expired, unauthenticated, or token-expired; returns raw auth if still live. */
function evictIfStaleSync(
  deps: PresenceCollectDeps,
  ws: WebSocket,
  att: PendingWsAttachment,
  nowMs: number,
): AuthContext | null {
  if (att.grantRevokedNotified) {
    evictPresenceSocket(ws, att, REVOKED_ERROR, "revoked");
    return null;
  }
  if (att.authExpiredNotified) {
    evictPresenceSocket(ws, att, EXPIRED_ERROR, "expired");
    return null;
  }
  const raw = att.pendingAuth ? null : deps.socketAuth(att);
  if (!raw) {
    evictPresenceSocket(ws, att, UNAUTHENTICATED_ERROR, "unauthenticated");
    return null;
  }
  if (isAuthExpired(raw, nowMs)) {
    evictPresenceSocket(ws, att, EXPIRED_ERROR, "expired");
    return null;
  }
  return raw;
}

/** Validate `liveAuth` for a presence socket, evicting it on failure. Returns true if valid. */
function verifyLiveAuthOrEvict(deps: PresenceCollectDeps, ws: WebSocket, att: WsAttachment): boolean {
  try {
    deps.liveAuth(att);
    return true;
  } catch (err) {
    const flg = toFlamingoError(err);
    evictPresenceSocket(
      ws,
      att,
      { code: flg.code, message: flg.message, hint: flg.hint },
      evictionKindForCode(flg.code),
    );
    return false;
  }
}

function collectPresenceSync(
  deps: PresenceCollectDeps,
  excludeSocketIds?: string | ReadonlySet<string>,
): {
  viewers: PresenceViewer[];
  targets: Array<{ ws: WebSocket; selfId: string }>;
} {
  const byId = new Map<string, PresenceViewer>();
  const targets: Array<{ ws: WebSocket; selfId: string }> = [];
  const nowMs = Date.now();

  for (const sock of deps.getWebSockets()) {
    const att = sock.deserializeAttachment() as PendingWsAttachment | null;
    if (!att?.presence) continue;
    if (isExcludedSocket(att.socketId, excludeSocketIds)) continue;
    if (!canParticipateInPresence(deps, att, nowMs)) continue;
    targets.push({ ws: sock, selfId: att.presence.id });

    const existing = byId.get(att.presence.id);
    if (existing) {
      existing.tabs += 1;
      if (att.presence.joinedAt < existing.joinedAt) {
        existing.joinedAt = att.presence.joinedAt;
      }
      existing.page = att.presence.page;
    } else {
      byId.set(att.presence.id, {
        id: att.presence.id,
        uid: att.presence.uid,
        name: att.presence.name,
        initials: att.presence.initials,
        page: att.presence.page,
        tabs: 1,
        joinedAt: att.presence.joinedAt,
      });
    }
  }

  const viewers = [...byId.values()].sort(
    (a, b) => a.joinedAt - b.joinedAt || a.name.localeCompare(b.name),
  );
  return { viewers, targets };
}

export function listPresenceSync(deps: PresenceCollectDeps): PresenceViewer[] {
  return collectPresenceSync(deps).viewers;
}

export function broadcastPresence(
  deps: PresenceCollectDeps,
  excludeSocketIds?: string | ReadonlySet<string>,
): void {
  const { viewers, targets } = collectPresenceSync(deps, excludeSocketIds);
  if (targets.length === 0) return;
  for (const target of targets) {
    sendWsFrame(target.ws, {
      op: "presence",
      viewers,
      selfId: target.selfId,
    });
  }
}

/**
 * Re-verify all active presence sockets against token expiry and MemberDO grants in one batch,
 * evicting any expired or revoked viewers before broadcasting the updated viewer list.
 */
export async function refreshAndBroadcastPresence(
  deps: PresenceRefreshDeps,
  opts?: string | RefreshPresenceOptions,
): Promise<void> {
  const excludeSocketId = typeof opts === "string" ? opts : opts?.excludeSocketId;
  const skipRefreshSocketId = typeof opts === "string" ? undefined : opts?.skipRefreshSocketId;

  const meta = deps.getMetaSync();
  const nowMs = Date.now();
  const excludedForWave = new Set<string>();
  if (excludeSocketId) excludedForWave.add(excludeSocketId);

  const candidates: Array<{ ws: WebSocket; socketId: string; lookupUid: string | null }> = [];
  const lookups = new Map<string, { orgId: string; uid: string }>();

  for (const sock of deps.getWebSockets()) {
    const att = sock.deserializeAttachment() as PendingWsAttachment | null;
    if (!att?.presence) continue;
    if (excludeSocketId && att.socketId === excludeSocketId) continue;

    const raw = evictIfStaleSync(deps, sock, att, nowMs);
    if (!raw) {
      excludedForWave.add(att.socketId);
      continue;
    }

    if (skipRefreshSocketId && att.socketId === skipRefreshSocketId) {
      continue;
    }

    const lookupUid = memberLookupUid(raw);
    if (lookupUid) {
      lookups.set(lookupUid, { orgId: raw.orgId, uid: lookupUid });
      candidates.push({ ws: sock, socketId: att.socketId, lookupUid });
    } else if (raw.roleSimulation) {
      candidates.push({ ws: sock, socketId: att.socketId, lookupUid: null });
    } else if (!verifyLiveAuthOrEvict(deps, sock, att)) {
      excludedForWave.add(att.socketId);
    }
  }

  if (meta && candidates.length > 0) {
    const memberByUid = lookups.size > 0 ? await fetchMembersByUid(deps.env, lookups) : new Map();
    const afterFetchNowMs = Date.now();

    for (const candidate of candidates) {
      let latestAtt: PendingWsAttachment | null = null;
      try {
        latestAtt = candidate.ws.deserializeAttachment() as PendingWsAttachment | null;
      } catch {
        excludedForWave.add(candidate.socketId);
        continue;
      }
      if (!latestAtt?.presence) continue;

      const latestRaw = evictIfStaleSync(deps, candidate.ws, latestAtt, afterFetchNowMs);
      if (!latestRaw) {
        excludedForWave.add(latestAtt.socketId);
        continue;
      }

      const latestLookupUid = memberLookupUid(latestRaw);
      if (latestLookupUid && !memberByUid.has(latestLookupUid)) {
        // Transient MemberDO/OrgDO lookup failure: fail closed for this broadcast wave without false revocation.
        excludedForWave.add(latestAtt.socketId);
        continue;
      }

      const checked = applyFreshMember(
        latestRaw,
        latestLookupUid ? (memberByUid.get(latestLookupUid) ?? null) : null,
        meta.databaseId,
        (auth) => deps.rolesForAuth(auth),
      );
      if (!checked.ok) {
        evictPresenceSocket(
          candidate.ws,
          latestAtt,
          { code: checked.error.code, message: checked.error.message, hint: checked.error.hint },
          "revoked",
        );
        excludedForWave.add(latestAtt.socketId);
        continue;
      }
      if (checked.changed) {
        deps.storeSocketAuthSync(latestAtt.socketId, checked.auth);
      }
      if (!verifyLiveAuthOrEvict(deps, candidate.ws, latestAtt)) {
        excludedForWave.add(latestAtt.socketId);
      }
    }
  }

  broadcastPresence(deps, excludedForWave.size > 0 ? excludedForWave : undefined);
}

/** Handle an `op: "presence"` frame: refresh caller, update attachment presence, and broadcast. */
export async function handlePresenceFrame(
  deps: PresenceFrameDeps,
  ws: WebSocket,
  attachment: WsAttachment,
  frame: Extract<LiveQueryClientFrame, { op: "presence" }>,
): Promise<void> {
  let auth: AuthContext;
  try {
    auth = await deps.refreshSocketMemberAuth(attachment, deps.getMetaOrThrow().databaseId);
  } catch (err) {
    const flg = toFlamingoError(err);
    const latest = (ws.deserializeAttachment() as WsAttachment | null) ?? attachment;
    const hadPresence = Boolean(latest.presence);
    const isAuthFailure =
      flg.code === "TOKEN_EXPIRED" ||
      flg.code === "FORBIDDEN_SCOPE" ||
      flg.code === "UNAUTHENTICATED";
    if (isAuthFailure) {
      if (flg.code === "TOKEN_EXPIRED") latest.authExpiredNotified = true;
      if (flg.code === "FORBIDDEN_SCOPE") latest.grantRevokedNotified = true;
      latest.presence = undefined;
      serializeAttachmentSafe(ws, latest);
    }
    sendWsFrame(ws, { op: "error", code: flg.code, message: flg.message, hint: flg.hint });
    if (isAuthFailure) {
      closeSocketSafe(ws, 1008, flg.code);
      if (hadPresence) {
        broadcastPresence(deps, latest.socketId);
      }
    }
    return;
  }

  if (typeof ws.readyState === "number" && ws.readyState !== 1) return;
  const latest = (ws.deserializeAttachment() as WsAttachment | null) ?? attachment;

  const claimName =
    typeof auth.claims.name === "string" && auth.claims.name.trim()
      ? auth.claims.name.trim()
      : typeof auth.claims.preferred_username === "string" &&
          auth.claims.preferred_username.trim()
        ? auth.claims.preferred_username.trim()
        : null;
  const clientName =
    typeof frame.name === "string" && frame.name.trim()
      ? frame.name.trim().slice(0, 80)
      : null;
  const fallbackId = auth.uid
    ? auth.uid.length > 18
      ? `${auth.uid.slice(0, 12)}…`
      : auth.uid
    : "Guest";
  const displayName = (claimName ?? clientName ?? fallbackId).slice(0, 80);
  const presenceId = auth.uid ?? latest.socketId;
  const page =
    typeof frame.page === "string" && frame.page.trim()
      ? frame.page.trim().slice(0, 512)
      : "/";

  latest.presence = {
    id: presenceId,
    uid: auth.uid,
    name: displayName,
    initials: computeInitials(displayName),
    page,
    joinedAt: latest.presence?.joinedAt ?? Date.now(),
  };
  serializeAttachmentSafe(ws, latest);
  await refreshAndBroadcastPresence(deps, { skipRefreshSocketId: latest.socketId });
}
