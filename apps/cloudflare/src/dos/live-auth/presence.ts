import {
  toFlamingoError,
  type AuthContext,
  type ErrorCode,
  type LiveQueryClientFrame,
  type MemberContext,
  type PresenceViewer,
} from "@flamingo/protocol";
import { applyFreshMember, fetchMembersByUid, memberLookupUid } from "./member-refresh.ts";
import { computeInitials, isAuthExpired, sendWsFrame } from "./protocol.ts";
import type { LiveSocketAuthDependencies, SocketAuthAccessor, WsAttachment } from "./types.ts";

export const PRESENCE_RATE_CAPACITY = 8;
export const PRESENCE_RATE_REFILL_PER_SEC = 2;

export interface PresenceRateBucket {
  tokens: number;
  lastRefillMs: number;
}

/** Consume one token from a socket's presence rate-limit bucket; returns false when throttled. */
export function consumePresenceRateToken(
  buckets: Map<string, PresenceRateBucket>,
  socketId: string,
  nowMs = Date.now(),
): boolean {
  const existing = buckets.get(socketId);
  if (!existing) {
    buckets.set(socketId, {
      tokens: PRESENCE_RATE_CAPACITY - 1,
      lastRefillMs: nowMs,
    });
    return true;
  }
  const elapsedSec = Math.max(0, (nowMs - existing.lastRefillMs) / 1000);
  const refilled = Math.min(
    PRESENCE_RATE_CAPACITY,
    existing.tokens + elapsedSec * PRESENCE_RATE_REFILL_PER_SEC,
  );
  if (refilled < 1) {
    existing.tokens = refilled;
    existing.lastRefillMs = nowMs;
    return false;
  }
  existing.tokens = refilled - 1;
  existing.lastRefillMs = nowMs;
  return true;
}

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
  consumePresenceToken(socketId: string): boolean;
  refreshAndBroadcastPresence(opts?: string | RefreshPresenceOptions): Promise<void>;
}

export interface RefreshPresenceOptions {
  /** Socket being removed or evicted — excluded from refresh and final broadcast. */
  excludeSocketId?: string;
  /** Multiple sockets excluded from refresh and final broadcast (e.g. coalesced disconnects). */
  excludeSocketIds?: ReadonlySet<string>;
  /** Caller socket already refreshed — skip duplicate MemberDO lookup. */
  skipRefreshSocketId?: string;
}

type PendingWsAttachment = WsAttachment & { pendingAuth?: boolean };

interface PresenceCandidate {
  ws: WebSocket;
  socketId: string;
  lookupUid: string | null;
}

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

function deserializeAttachmentSafe(ws: WebSocket): PendingWsAttachment | null {
  try {
    return ws.deserializeAttachment() as PendingWsAttachment | null;
  } catch {
    return null;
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
  opts?: { forceSendError?: boolean },
): void {
  const alreadyNotified =
    (kind === "expired" && Boolean(att.authExpiredNotified)) ||
    (kind === "revoked" && Boolean(att.grantRevokedNotified));
  if (kind === "expired") att.authExpiredNotified = true;
  if (kind === "revoked") att.grantRevokedNotified = true;
  att.presence = undefined;
  serializeAttachmentSafe(ws, att);
  if (!alreadyNotified || opts?.forceSendError) {
    sendWsFrame(ws, {
      op: "error",
      code: error.code,
      message: error.message,
      ...(error.hint ? { hint: error.hint } : {}),
    });
  }
  // Keep expired sockets open so clients can refresh their token in place via `{ op: "auth", token }`.
  if (kind !== "expired") {
    closeSocketSafe(ws, 1008, error.code);
  }
}

/** Evict a presence socket if already flagged revoked/expired, unauthenticated, or token-expired; returns raw auth if still live. */
function evictIfStaleSync(
  deps: PresenceCollectDeps,
  ws: WebSocket,
  att: PendingWsAttachment,
  nowMs: number,
  opts?: { forceSendError?: boolean },
): AuthContext | null {
  if (att.grantRevokedNotified) {
    evictPresenceSocket(ws, att, REVOKED_ERROR, "revoked", opts);
    return null;
  }
  if (att.authExpiredNotified) {
    evictPresenceSocket(ws, att, EXPIRED_ERROR, "expired", opts);
    return null;
  }
  const raw = att.pendingAuth ? null : deps.socketAuth(att);
  if (!raw) {
    evictPresenceSocket(ws, att, UNAUTHENTICATED_ERROR, "unauthenticated", opts);
    return null;
  }
  if (isAuthExpired(raw, nowMs)) {
    evictPresenceSocket(ws, att, EXPIRED_ERROR, "expired", opts);
    return null;
  }
  return raw;
}

/** Validate `liveAuth` for a presence socket, evicting it on failure. Returns true if valid. */
function verifyLiveAuthOrEvict(
  deps: PresenceCollectDeps,
  ws: WebSocket,
  att: WsAttachment,
  opts?: { forceSendError?: boolean },
): boolean {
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
      opts,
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
    const att = deserializeAttachmentSafe(sock);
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

function collectPresenceCandidates(
  deps: PresenceRefreshDeps,
  nowMs: number,
  excludedForWave: Set<string>,
  skipRefreshSocketId?: string,
): {
  candidates: PresenceCandidate[];
  lookups: Map<string, { orgId: string; uid: string }>;
} {
  const candidates: PresenceCandidate[] = [];
  const lookups = new Map<string, { orgId: string; uid: string }>();

  for (const sock of deps.getWebSockets()) {
    const att = deserializeAttachmentSafe(sock);
    if (!att?.presence) continue;
    if (excludedForWave.has(att.socketId)) continue;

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

  return { candidates, lookups };
}

function reconcilePresenceCandidates(
  deps: PresenceRefreshDeps,
  databaseId: string,
  candidates: readonly PresenceCandidate[],
  memberByUid: ReadonlyMap<string, MemberContext | null>,
  excludedForWave: Set<string>,
  afterFetchNowMs: number,
): void {
  for (const candidate of candidates) {
    const latestAtt = deserializeAttachmentSafe(candidate.ws);
    if (!latestAtt) {
      excludedForWave.add(candidate.socketId);
      continue;
    }
    if (!latestAtt.presence) continue;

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
      databaseId,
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

export function listPresenceSync(
  deps: PresenceCollectDeps,
  excludeSocketIds?: string | ReadonlySet<string>,
): PresenceViewer[] {
  return collectPresenceSync(deps, excludeSocketIds).viewers;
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
 * Re-verify all active presence sockets against token expiry and MemberDO grants in one parallel
 * batch, evicting any expired or revoked viewers. Returns socket IDs excluded for this wave.
 */
export async function refreshPresenceSockets(
  deps: PresenceRefreshDeps,
  opts?: string | RefreshPresenceOptions,
): Promise<Set<string>> {
  const excludeSocketId = typeof opts === "string" ? opts : opts?.excludeSocketId;
  const excludeSocketIds = typeof opts === "string" ? undefined : opts?.excludeSocketIds;
  const skipRefreshSocketId = typeof opts === "string" ? undefined : opts?.skipRefreshSocketId;

  const meta = deps.getMetaSync();
  const nowMs = Date.now();
  const excludedForWave = new Set<string>();
  if (excludeSocketId) excludedForWave.add(excludeSocketId);
  if (excludeSocketIds) {
    for (const id of excludeSocketIds) excludedForWave.add(id);
  }

  const { candidates, lookups } = collectPresenceCandidates(
    deps,
    nowMs,
    excludedForWave,
    skipRefreshSocketId,
  );

  if (meta && candidates.length > 0) {
    const memberByUid = lookups.size > 0 ? await fetchMembersByUid(deps.env, lookups) : new Map();
    reconcilePresenceCandidates(
      deps,
      meta.databaseId,
      candidates,
      memberByUid,
      excludedForWave,
      Date.now(),
    );
  }

  return excludedForWave;
}

/**
 * Re-verify all active presence sockets against token expiry and MemberDO grants in one batch,
 * evicting any expired or revoked viewers before broadcasting the updated viewer list.
 */
export async function refreshAndBroadcastPresence(
  deps: PresenceRefreshDeps,
  opts?: string | RefreshPresenceOptions,
): Promise<void> {
  const excludedForWave = await refreshPresenceSockets(deps, opts);
  broadcastPresence(deps, excludedForWave.size > 0 ? excludedForWave : undefined);
}

/**
 * Handle an `op: "presence"` frame: rate-limit bursts, verify caller + all active presence
 * sockets in ONE parallel MemberDO batch (1 DO RTT total), re-check principal after await,
 * update presence, and broadcast.
 */
export async function handlePresenceFrame(
  deps: PresenceFrameDeps,
  ws: WebSocket,
  attachment: WsAttachment,
  frame: Extract<LiveQueryClientFrame, { op: "presence" }>,
): Promise<void> {
  if (!deps.consumePresenceToken(attachment.socketId)) {
    sendWsFrame(ws, {
      op: "error",
      code: "RATE_LIMITED",
      message: "Too many presence updates. Slow down and retry shortly.",
    });
    return;
  }

  const meta = deps.getMetaOrThrow();
  const nowMs = Date.now();
  const callerAtt = deserializeAttachmentSafe(ws) ?? (attachment as PendingWsAttachment);
  const callerHadPresenceBefore = Boolean(callerAtt.presence);

  const callerRaw = evictIfStaleSync(deps, ws, callerAtt, nowMs, { forceSendError: true });
  if (!callerRaw) {
    if (callerHadPresenceBefore) {
      await deps.refreshAndBroadcastPresence(callerAtt.socketId);
    }
    return;
  }

  const callerSocketId = callerAtt.socketId;
  const callerUid = callerRaw.uid;
  const callerPrincipalType = callerRaw.principalType;

  // Batch caller AND all other active presence sockets into ONE parallel MemberDO lookup (1 RTT total).
  const excludedForWave = new Set<string>([callerSocketId]);
  const { candidates: otherCandidates, lookups } = collectPresenceCandidates(
    deps,
    nowMs,
    excludedForWave,
  );
  excludedForWave.delete(callerSocketId);

  const callerLookupUid = memberLookupUid(callerRaw);
  if (callerLookupUid) {
    lookups.set(callerLookupUid, { orgId: callerRaw.orgId, uid: callerLookupUid });
  }

  const memberByUid = lookups.size > 0 ? await fetchMembersByUid(deps.env, lookups) : new Map();
  const afterFetchNowMs = Date.now();

  if (typeof ws.readyState === "number" && ws.readyState !== 1) return;

  // L2: Re-read attachment and stored auth after await; abort if socket or principal changed.
  const latest = deserializeAttachmentSafe(ws);
  const latestRaw = latest && !latest.pendingAuth ? deps.socketAuth(latest) : null;
  if (
    !latest ||
    latest.socketId !== callerSocketId ||
    !latestRaw ||
    latestRaw.uid !== callerUid ||
    latestRaw.principalType !== callerPrincipalType
  ) {
    return;
  }

  const hadPresenceNow = Boolean(latest.presence);

  const liveCallerRaw = evictIfStaleSync(deps, ws, latest, afterFetchNowMs, { forceSendError: true });
  if (!liveCallerRaw) {
    excludedForWave.add(latest.socketId);
    if (hadPresenceNow) {
      reconcilePresenceCandidates(deps, meta.databaseId, otherCandidates, memberByUid, excludedForWave, afterFetchNowMs);
      broadcastPresence(deps, excludedForWave);
    }
    return;
  }

  const latestLookupUid = memberLookupUid(liveCallerRaw);
  if (latestLookupUid && !memberByUid.has(latestLookupUid)) {
    sendWsFrame(ws, {
      op: "error",
      code: "INTERNAL_ERROR",
      message: "Unable to verify membership right now. Retry shortly.",
    });
    return;
  }

  if (latestLookupUid || liveCallerRaw.roleSimulation) {
    const checked = applyFreshMember(
      liveCallerRaw,
      latestLookupUid ? (memberByUid.get(latestLookupUid) ?? null) : null,
      meta.databaseId,
      (auth) => deps.rolesForAuth(auth),
    );
    if (!checked.ok) {
      evictPresenceSocket(
        ws,
        latest,
        { code: checked.error.code, message: checked.error.message, hint: checked.error.hint },
        "revoked",
        { forceSendError: true },
      );
      excludedForWave.add(latest.socketId);
      if (hadPresenceNow) {
        reconcilePresenceCandidates(deps, meta.databaseId, otherCandidates, memberByUid, excludedForWave, afterFetchNowMs);
        broadcastPresence(deps, excludedForWave);
      }
      return;
    }
    if (checked.changed) {
      deps.storeSocketAuthSync(latest.socketId, checked.auth);
    }
  }

  let auth: AuthContext;
  try {
    auth = deps.liveAuth(latest);
  } catch (err) {
    const flg = toFlamingoError(err);
    evictPresenceSocket(
      ws,
      latest,
      { code: flg.code, message: flg.message, hint: flg.hint },
      evictionKindForCode(flg.code),
      { forceSendError: true },
    );
    excludedForWave.add(latest.socketId);
    if (hadPresenceNow) {
      reconcilePresenceCandidates(deps, meta.databaseId, otherCandidates, memberByUid, excludedForWave, afterFetchNowMs);
      broadcastPresence(deps, excludedForWave);
    }
    return;
  }

  if (latest.socketId !== callerSocketId || auth.uid !== callerUid) return;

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
    joinedAt: latest.presence?.joinedAt ?? afterFetchNowMs,
  };
  serializeAttachmentSafe(ws, latest);

  reconcilePresenceCandidates(
    deps,
    meta.databaseId,
    otherCandidates,
    memberByUid,
    excludedForWave,
    afterFetchNowMs,
  );
  broadcastPresence(deps, excludedForWave.size > 0 ? excludedForWave : undefined);
}
