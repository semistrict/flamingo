import {
  FlamingoError,
  toFlamingoError,
  type AuthContext,
  type LiveQueryClientFrame,
  type MemberContext,
} from "@flamingo/protocol";
import { isAuthenticatedOrgMember } from "@flamingo/core";
import { assertDatabaseGrant, assertGuestGrant, currentMember, resolveAuthContext } from "../../auth.ts";
import { isEmbedCredential } from "../../embed/credential.ts";
import { resolveEmbedAuth } from "../../embed/grants.ts";
import { applyFreshMember, memberLookupUid } from "./member-refresh.ts";
import { authOkFrame, isAuthExpired, sendWsFrame } from "./protocol.ts";
import type { LiveSocketAuthDependencies, SocketAuthAccessor, WsAttachment } from "./types.ts";

export type LiveAuthDeps = Pick<LiveSocketAuthDependencies, "getMetaSync" | "hydrateAuth" | "rolesForAuth">;
export type RefreshSocketAuthDeps = Pick<
  LiveSocketAuthDependencies,
  "env" | "getMetaSync" | "hydrateAuth" | "rolesForAuth"
>;
export type DispatchAuthDeps = Pick<LiveSocketAuthDependencies, "hydrateAuth" | "rolesForAuth">;
export type AuthFrameDeps = Pick<LiveSocketAuthDependencies, "env" | "getMetaOrThrow">;

/**
 * A socket's caller as of now: current database roles, token expiry, database grant, and
 * AgentSession binding (a long-lived connection must not keep revoked roles or expired tokens).
 */
export function liveAuth(deps: LiveAuthDeps, store: SocketAuthAccessor, att: WsAttachment): AuthContext {
  const auth = store.socketAuth(att);
  if (!auth) {
    throw new FlamingoError(
      "UNAUTHENTICATED",
      "Realtime connection requires a signed-in member of this organization.",
    );
  }
  if (isAuthExpired(auth)) {
    throw new FlamingoError(
      "TOKEN_EXPIRED",
      "Authentication token has expired. Send { op: 'auth', token } with a fresh token to resume.",
    );
  }
  const meta = deps.getMetaSync();
  if (meta) {
    assertDatabaseGrant(auth, meta.databaseId);
    if (auth.isGuest) assertGuestGrant(auth.member, deps.rolesForAuth(auth), meta.databaseId);
  }
  return deps.hydrateAuth(auth);
}

/** Re-verify a live socket's token expiry, org membership, roles, and database grant via MemberDO. */
export async function refreshSocketMemberAuth(
  deps: RefreshSocketAuthDeps,
  store: SocketAuthAccessor,
  att: WsAttachment,
  databaseId: string,
): Promise<AuthContext> {
  const raw = store.socketAuth(att);
  if (!raw) {
    throw new FlamingoError(
      "UNAUTHENTICATED",
      "Realtime connection requires a signed-in member of this organization.",
    );
  }
  if (isAuthExpired(raw)) {
    throw new FlamingoError(
      "TOKEN_EXPIRED",
      "Authentication token has expired. Send { op: 'auth', token } with a fresh token to resume.",
    );
  }
  const lookupUid = memberLookupUid(raw);
  if (lookupUid || raw.roleSimulation) {
    const freshMember = lookupUid ? await currentMember(deps.env, raw.orgId, lookupUid) : null;
    const checked = applyFreshMember(raw, freshMember, databaseId, (auth) => deps.rolesForAuth(auth));
    if (!checked.ok) throw checked.error;
    if (checked.changed) {
      store.storeSocketAuthSync(att.socketId, checked.auth);
    }
  }
  return liveAuth(deps, store, att);
}

function deserializeAttachmentSafe(ws: WebSocket): WsAttachment | null {
  try {
    return ws.deserializeAttachment() as WsAttachment | null;
  } catch {
    return null;
  }
}

function serializeAttachmentSafe(ws: WebSocket, att: WsAttachment): void {
  try {
    ws.serializeAttachment(att);
  } catch {
    // socket already closed
  }
}

/** Resolve a target socket's hydrated caller during a dispatch wave, notifying once on expiry/revocation. */
export function resolveDispatchAuth(
  deps: DispatchAuthDeps,
  store: SocketAuthAccessor,
  target: { ws: WebSocket; att: WsAttachment },
  memberByUid: ReadonlyMap<string, MemberContext | null>,
  databaseId: string,
  nowMs: number,
  onPresenceCleared?: () => void,
): AuthContext | null {
  // L3: Re-read the latest attachment after awaiting `fetchMembersByUid` so concurrent presence updates are never clobbered.
  const latest = deserializeAttachmentSafe(target.ws);
  if (!latest || latest.socketId !== target.att.socketId) return null;
  target.att = latest;

  const rawSubAuth = store.socketAuth(latest);
  if (!rawSubAuth) return null;
  if (isAuthExpired(rawSubAuth, nowMs)) {
    const hadPresence = Boolean(latest.presence);
    if (hadPresence) {
      latest.presence = undefined;
    }
    if (!latest.authExpiredNotified) {
      latest.authExpiredNotified = true;
      serializeAttachmentSafe(target.ws, latest);
      sendWsFrame(target.ws, {
        op: "error",
        code: "TOKEN_EXPIRED",
        message: "Authentication token has expired. Send { op: 'auth', token } with a fresh token to resume.",
      });
    } else if (hadPresence) {
      serializeAttachmentSafe(target.ws, latest);
    }
    if (hadPresence) onPresenceCleared?.();
    return null;
  }
  const lookupUid = memberLookupUid(rawSubAuth);
  if (lookupUid && !memberByUid.has(lookupUid)) {
    // Transient MemberDO/OrgDO lookup failure: fail closed for this wave without sending a false revocation frame.
    return null;
  }
  const refreshed = applyFreshMember(
    rawSubAuth,
    lookupUid ? (memberByUid.get(lookupUid) ?? null) : null,
    databaseId,
    (auth) => deps.rolesForAuth(auth),
  );
  if (!refreshed.ok) {
    const hadPresence = Boolean(latest.presence);
    if (hadPresence) {
      latest.presence = undefined;
    }
    if (!latest.grantRevokedNotified) {
      latest.grantRevokedNotified = true;
      serializeAttachmentSafe(target.ws, latest);
      sendWsFrame(target.ws, {
        op: "error",
        code: refreshed.error.code,
        message: refreshed.error.message,
        hint: refreshed.error.hint,
      });
    } else if (hadPresence) {
      serializeAttachmentSafe(target.ws, latest);
    }
    if (hadPresence) onPresenceCleared?.();
    return null;
  }
  if (refreshed.changed) {
    store.storeSocketAuthSync(latest.socketId, refreshed.auth);
  }
  if (latest.grantRevokedNotified) {
    latest.grantRevokedNotified = false;
    serializeAttachmentSafe(target.ws, latest);
  }
  return deps.hydrateAuth(refreshed.auth);
}

/** Whom a credential sent over a socket stands for: an embedded page's viewer, or a token's principal. */
async function resolveSocketCredential(
  deps: AuthFrameDeps,
  { origin, token, sessionId, agentName }: { origin?: string; token: string; sessionId?: string; agentName?: string },
): Promise<AuthContext> {
  const { orgId, databaseId } = deps.getMetaOrThrow();
  const cleanAgentName = typeof agentName === "string" ? agentName.trim().slice(0, 80) : "";
  const agentHint = cleanAgentName
    ? { name: cleanAgentName, kind: "coding" as const, explicit: true }
    : undefined;
  return isEmbedCredential(token)
    ? resolveEmbedAuth(deps.env, token, { orgId, databaseId })
    : resolveAuthContext(deps.env, {
        orgId,
        databaseId,
        token,
        origin,
        sessionId,
        ...(agentHint ? { agentHint } : {}),
      });
}

/**
 * The caller an `op: "auth"` frame names, once they may follow this database: whether it is a
 * socket's first credential or a fresh one for a caller it already has.
 */
export async function authenticateSocket(
  deps: AuthFrameDeps,
  { origin, frame, sessionId }: {
    origin?: string;
    frame: Extract<LiveQueryClientFrame, { op: "auth" }>;
    /** The session named when the socket was opened, unless the frame names one. */
    sessionId?: string;
  },
): Promise<AuthContext> {
  const meta = deps.getMetaOrThrow();
  const token = typeof frame.token === "string" ? frame.token.trim() : "";
  if (!token) throw new FlamingoError("UNAUTHENTICATED", "Missing bearer credential.");
  const auth = await resolveSocketCredential(deps, {
    origin,
    token,
    sessionId: frame.sessionId ?? sessionId,
    agentName: frame.agentName,
  });
  if (!isAuthenticatedOrgMember(auth) || auth.orgId !== meta.orgId) {
    throw new FlamingoError(
      "UNAUTHENTICATED",
      "Realtime connection requires a signed-in member of this organization.",
    );
  }
  assertDatabaseGrant(auth, meta.databaseId);
  if (!auth.scopes.includes("*") && !auth.scopes.includes("data:read")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'data:read' scope.", {
      details: { requiredScope: "data:read" },
    });
  }
  return auth;
}

/** Handle an `op: "auth"` frame, invoking `onPrincipalSwap` if the authenticated principal changed. */
export async function handleAuthFrame(
  deps: AuthFrameDeps,
  store: SocketAuthAccessor,
  ws: WebSocket,
  attachment: WsAttachment,
  frame: Extract<LiveQueryClientFrame, { op: "auth" }>,
  onPrincipalSwap: (socketId: string) => void,
  onPresenceCleared?: () => void,
): Promise<void> {
  try {
    const freshAuth = await authenticateSocket(deps, { origin: attachment.origin, frame });
    const latest = deserializeAttachmentSafe(ws);
    if (!latest || latest.socketId !== attachment.socketId) return;
    const existingAuth = store.socketAuth(latest);
    const hadPresence = Boolean(latest.presence);
    let presenceCleared = false;
    if (
      existingAuth &&
      (existingAuth.uid !== freshAuth.uid ||
        existingAuth.principalType !== freshAuth.principalType ||
        (existingAuth.actorAgent?.id ?? null) !== (freshAuth.actorAgent?.id ?? null))
    ) {
      // Changing principal or active agent on a live socket must never inherit prior subscriptions or presence.
      onPrincipalSwap(latest.socketId);
      if (hadPresence) {
        latest.presence = undefined;
        presenceCleared = true;
      }
    }
    store.storeSocketAuthSync(latest.socketId, freshAuth);
    latest.authExpiredNotified = false;
    latest.grantRevokedNotified = false;
    serializeAttachmentSafe(ws, latest);
    sendWsFrame(ws, authOkFrame(freshAuth));
    if (presenceCleared) onPresenceCleared?.();
  } catch (err) {
    const flg = toFlamingoError(err);
    sendWsFrame(ws, {
      op: "error",
      code: flg.code,
      message: flg.message,
      hint: flg.hint,
    });
  }
}
