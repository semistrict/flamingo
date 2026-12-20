import {
  doNames,
  FilterOperatorSchema,
  FlamingoError,
  QueryWhereSchema,
  toFlamingoError,
  type AuthContext,
  type LiveQueryClientFrame,
  type LiveQueryServerFrame,
  type MemberContext,
  type MemberTeamSummary,
  type PresenceViewer,
  type QueryWhere,
} from "@flamingo/protocol";
import { isAuthenticatedOrgMember, isDatabaseOwner } from "@flamingo/core";
import type { Env } from "../env.ts";
import { assertDatabaseGrant, assertGuestGrant, currentMember, refreshedMember, resolveAuthContext } from "../auth.ts";
import type { ColumnCodec } from "./data-codec.ts";
import type { ViewAttachment } from "./page-views.ts";

export interface WsPresence {
  id: string;
  uid: string | null;
  name: string;
  initials: string;
  page: string;
  joinedAt: number;
}

/** Hibernation-safe socket state (attachments are capped at 2 KiB; the caller lives in `_live_sockets`). */
export interface WsAttachment extends ViewAttachment {
  socketId: string;
  orgId: string;
  connectedAt: number;
  origin?: string;
  presence?: WsPresence;
  authExpiredNotified?: boolean;
  grantRevokedNotified?: boolean;
}

export interface LiveSocketAuthDependencies {
  sql: SqlStorage;
  getWebSockets(): WebSocket[];
  env: Env;
  socketAuthColumn: ColumnCodec;
  getMetaSync(): { orgId: string; databaseId: string } | null;
  getMetaOrThrow(): { orgId: string; databaseId: string };
  hydrateAuth(auth: AuthContext): AuthContext;
  rolesForAuth(auth: AuthContext): string[];
  getPrincipalRolesSync(principalId: string, teamIds?: string[]): string[];
}

/** Whether a caller's verified token has passed its expiration timestamp. */
export function isAuthExpired(auth: AuthContext, nowMs = Date.now()): boolean {
  const expMs =
    typeof auth.expiresAt === "number" && Number.isFinite(auth.expiresAt)
      ? auth.expiresAt
      : typeof auth.claims?.exp === "number" && Number.isFinite(auth.claims.exp)
        ? Math.floor(auth.claims.exp * 1000)
        : null;
  return expMs !== null && expMs <= nowMs;
}

export function sendWsFrame(ws: WebSocket, frame: LiveQueryServerFrame): void {
  try {
    ws.send(JSON.stringify(frame));
  } catch {
    // socket already closed
  }
}

export function computeInitials(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return "?";
  const parts = cleaned.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

const liveOperators = FilterOperatorSchema.strict();

/** The protocol checks the outer clause. Check nested filters even on an empty collection. */
export function validLiveFilter(where?: QueryWhere): boolean {
  const pending = where ? [where] : [];
  while (pending.length) {
    for (const [field, value] of Object.entries(pending.pop()!)) {
      if (field === "$and" || field === "$or") {
        if (!Array.isArray(value)) return false;
        for (const child of value) {
          const clause = QueryWhereSchema.safeParse(child);
          if (!clause.success) return false;
          pending.push(clause.data);
        }
      } else if (!field || field.startsWith("$")) {
        return false;
      } else if (value && typeof value === "object" && !Array.isArray(value)) {
        const keys = Object.keys(value);
        if (keys.length && keys.every((key) => key.startsWith("$")) && !liveOperators.safeParse(value).success) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Manages hibernating LiveQuery WebSocket caller auth (`_live_sockets`), MemberDO grant refreshes,
 * token-expiry checks, and live presence aggregation/broadcasting.
 */
export class LiveSocketAuth {
  private readonly socketAuthCache = new Map<string, AuthContext>();

  constructor(private readonly deps: LiveSocketAuthDependencies) {}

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

  /** Which principal's MemberDO must be checked when refreshing live membership/grants. */
  memberLookupUid(raw: AuthContext): string | null {
    if (raw.roleSimulation) {
      if (raw.roleSimulation.authorizedByPrincipalType === "service") return null;
      return raw.roleSimulation.authorizedByUid || null;
    }
    if (raw.principalType === "service" || !raw.uid) return null;
    return raw.uid;
  }

  /** Batch-fetch latest MemberDO states and OrgDO teams in parallel, isolating per-lookup failures. */
  async fetchMembersByUid(
    lookups: ReadonlyMap<string, { orgId: string; uid: string }>,
  ): Promise<Map<string, MemberContext | null>> {
    const memberByUid = new Map<string, MemberContext | null>();
    if (lookups.size === 0) return memberByUid;

    const entries = [...lookups.values()];
    const uidsByOrg = new Map<string, string[]>();
    for (const { orgId, uid } of entries) {
      let uids = uidsByOrg.get(orgId);
      if (!uids) {
        uids = [];
        uidsByOrg.set(orgId, uids);
      }
      uids.push(uid);
    }
    const orgEntries = [...uidsByOrg.entries()];

    const [memberResults, teamResults] = await Promise.all([
      Promise.allSettled(
        entries.map(async ({ orgId, uid }) =>
          this.deps.env.MEMBER_DO.getByName(doNames.member(orgId, uid)).getMemberContext(),
        ),
      ),
      Promise.allSettled(
        orgEntries.map(async ([orgId, uids]) =>
          this.deps.env.ORG_DO.getByName(doNames.org(orgId)).memberTeamsBatch(uids),
        ),
      ),
    ]);

    const teamsByOrg = new Map<string, Record<string, MemberTeamSummary[]>>();
    for (let i = 0; i < orgEntries.length; i++) {
      const [orgId] = orgEntries[i]!;
      const res = teamResults[i]!;
      if (res.status === "fulfilled") {
        teamsByOrg.set(orgId, res.value);
      } else {
        console.error(
          `[live-query] OrgDO.memberTeamsBatch failed for org ${orgId}; skipping affected sockets for this wave`,
          res.reason,
        );
      }
    }

    for (let i = 0; i < entries.length; i++) {
      const { orgId, uid } = entries[i]!;
      const memberRes = memberResults[i]!;
      if (memberRes.status === "rejected") {
        console.error(
          `[live-query] MemberDO.getMemberContext failed for ${orgId}:${uid}; skipping socket for this wave`,
          memberRes.reason,
        );
        continue;
      }
      const orgTeams = teamsByOrg.get(orgId);
      if (!orgTeams) continue;
      const member = memberRes.value;
      const teams = Object.hasOwn(orgTeams, uid) ? orgTeams[uid]! : [];
      memberByUid.set(uid, member ? { ...member, teams } : null);
    }

    return memberByUid;
  }

  /** Reconcile a socket's stored caller against its latest MemberDO roles and database grants. */
  applyFreshMember(
    raw: AuthContext,
    freshMember: MemberContext | null,
    databaseId: string,
  ):
    | { ok: true; auth: AuthContext; changed: boolean }
    | { ok: false; error: FlamingoError } {
    if (raw.roleSimulation) {
      const actorUid = raw.roleSimulation.authorizedByUid;
      if (!actorUid) {
        return {
          ok: false,
          error: new FlamingoError("FORBIDDEN_SCOPE", "Invalid role simulation token."),
        };
      }
      const actorType = raw.roleSimulation.authorizedByPrincipalType ?? "user";
      if (actorType !== "service") {
        if (!freshMember) {
          return {
            ok: false,
            error: new FlamingoError("FORBIDDEN_SCOPE", "You are no longer a member of this organization."),
          };
        }
        if (!freshMember.dbGrants.includes("*") && !freshMember.dbGrants.includes(databaseId)) {
          return {
            ok: false,
            error: new FlamingoError(
              "FORBIDDEN_SCOPE",
              `Principal '${actorUid}' lacks access grant for database '${databaseId}'.`,
              { details: { databaseId } },
            ),
          };
        }
        const actorIsGuest = Boolean(freshMember.isGuest) || freshMember.roles.includes("guest");
        const actorAuthBase: AuthContext = {
          orgId: raw.orgId,
          principalType: actorType,
          uid: actorUid,
          issuer: raw.issuer,
          isGuest: actorIsGuest,
          member: {
            id: freshMember.id,
            roles: [...freshMember.roles],
            dbGrants: [...freshMember.dbGrants],
            teams: freshMember.teams,
            isGuest: actorIsGuest,
          },
          teams: freshMember.teams,
          dbRoles: [],
          agent: null,
          session: null,
          claims: {},
          scopes: raw.scopes,
          temporary: raw.temporary,
        };
        const actorAuth: AuthContext = {
          ...actorAuthBase,
          dbRoles: this.deps.rolesForAuth(actorAuthBase),
        };
        if (actorIsGuest) {
          try {
            assertGuestGrant(freshMember, actorAuth.dbRoles, databaseId);
          } catch (error) {
            return { ok: false, error: toFlamingoError(error) };
          }
        }
        if (!isDatabaseOwner(actorAuth)) {
          return {
            ok: false,
            error: new FlamingoError(
              "FORBIDDEN_SCOPE",
              "Role simulation requires the 'owner' role on this database.",
              { details: { databaseId, requiredRole: "owner" } },
            ),
          };
        }
      }
      return { ok: true, auth: raw, changed: false };
    }
    if (raw.principalType === "service" || !raw.uid) {
      return { ok: true, auth: raw, changed: false };
    }
    if (!freshMember) {
      return {
        ok: false,
        error: new FlamingoError("FORBIDDEN_SCOPE", "You are no longer a member of this organization."),
      };
    }
    if (!freshMember.dbGrants.includes("*") && !freshMember.dbGrants.includes(databaseId)) {
      return {
        ok: false,
        error: new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Principal '${raw.uid}' lacks access grant for database '${databaseId}'.`,
          { details: { databaseId } },
        ),
      };
    }
    const fresh = refreshedMember(raw, freshMember);
    const { teams, isGuest } = fresh;
    if (isGuest) {
      try {
        assertGuestGrant(
          freshMember,
          this.deps.rolesForAuth({ ...raw, ...fresh }),
          databaseId,
        );
      } catch (error) {
        return { ok: false, error: toFlamingoError(error) };
      }
    }
    const prevRoles = raw.member?.roles ?? [];
    const prevGrants = raw.member?.dbGrants ?? [];
    const changed =
      !raw.member ||
      raw.member.id !== freshMember.id ||
      raw.isGuest !== isGuest ||
      JSON.stringify(raw.teams) !== JSON.stringify(teams) ||
      prevRoles.length !== freshMember.roles.length ||
      prevGrants.length !== freshMember.dbGrants.length ||
      prevRoles.some((r, i) => r !== freshMember.roles[i]) ||
      prevGrants.some((g, i) => g !== freshMember.dbGrants[i]);
    if (!changed) {
      return { ok: true, auth: raw, changed: false };
    }
    return {
      ok: true,
      auth: {
        ...raw,
        ...fresh,
      },
      changed: true,
    };
  }

  /** Re-verify a live socket's token expiry, org membership, roles, and database grant via MemberDO. */
  async refreshSocketMemberAuth(att: WsAttachment, databaseId: string): Promise<AuthContext> {
    const raw = this.socketAuth(att);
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
    const lookupUid = this.memberLookupUid(raw);
    if (lookupUid || raw.roleSimulation) {
      const freshMember = lookupUid ? await currentMember(this.deps.env, raw.orgId, lookupUid) : null;
      const checked = this.applyFreshMember(raw, freshMember, databaseId);
      if (!checked.ok) throw checked.error;
      if (checked.changed) {
        this.storeSocketAuthSync(att.socketId, checked.auth);
      }
    }
    return this.liveAuth(att);
  }

  /**
   * A socket's caller as of now: current database roles, token expiry, database grant, and
   * AgentSession binding (a long-lived connection must not keep revoked roles or expired tokens).
   */
  liveAuth(att: WsAttachment): AuthContext {
    const auth = this.socketAuth(att);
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
    const meta = this.deps.getMetaSync();
    if (meta) {
      assertDatabaseGrant(auth, meta.databaseId);
      if (auth.isGuest) assertGuestGrant(auth.member, this.deps.rolesForAuth(auth), meta.databaseId);
    }
    return this.deps.hydrateAuth(auth);
  }

  /** Resolve a target socket's hydrated caller during a dispatch wave, notifying once on expiry/revocation. */
  resolveDispatchAuth(
    target: { ws: WebSocket; att: WsAttachment },
    memberByUid: ReadonlyMap<string, MemberContext | null>,
    databaseId: string,
    nowMs: number,
  ): AuthContext | null {
    const rawSubAuth = this.socketAuth(target.att);
    if (!rawSubAuth) return null;
    if (isAuthExpired(rawSubAuth, nowMs)) {
      if (!target.att.authExpiredNotified) {
        target.att.authExpiredNotified = true;
        target.ws.serializeAttachment(target.att);
        sendWsFrame(target.ws, {
          op: "error",
          code: "TOKEN_EXPIRED",
          message:
            "Authentication token has expired. Send { op: 'auth', token } with a fresh token to resume.",
        });
      }
      return null;
    }
    const lookupUid = this.memberLookupUid(rawSubAuth);
    if (lookupUid && !memberByUid.has(lookupUid)) {
      // Transient MemberDO/OrgDO lookup failure: fail closed for this wave without sending a false revocation frame.
      return null;
    }
    const refreshed = this.applyFreshMember(
      rawSubAuth,
      lookupUid ? (memberByUid.get(lookupUid) ?? null) : null,
      databaseId,
    );
    if (!refreshed.ok) {
      if (!target.att.grantRevokedNotified) {
        target.att.grantRevokedNotified = true;
        target.ws.serializeAttachment(target.att);
        sendWsFrame(target.ws, {
          op: "error",
          code: refreshed.error.code,
          message: refreshed.error.message,
          hint: refreshed.error.hint,
        });
      }
      return null;
    }
    if (refreshed.changed) {
      this.storeSocketAuthSync(target.att.socketId, refreshed.auth);
    }
    if (target.att.grantRevokedNotified) {
      target.att.grantRevokedNotified = false;
      target.ws.serializeAttachment(target.att);
    }
    return this.deps.hydrateAuth(refreshed.auth);
  }

  /** Handle an `op: "auth"` frame, invoking `onPrincipalSwap` if the authenticated principal changed. */
  async handleAuthFrame(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "auth" }>,
    onPrincipalSwap: (socketId: string) => void,
  ): Promise<void> {
    const meta = this.deps.getMetaOrThrow();
    try {
      const freshAuth = await resolveAuthContext(this.deps.env, {
        orgId: meta.orgId,
        databaseId: meta.databaseId,
        token: frame.token,
        origin: attachment.origin,
        sessionId: frame.sessionId,
      });
      if (!isAuthenticatedOrgMember(freshAuth) || freshAuth.orgId !== meta.orgId) {
        throw new FlamingoError(
          "UNAUTHENTICATED",
          "Realtime connection requires a signed-in member of this organization.",
        );
      }
      assertDatabaseGrant(freshAuth, meta.databaseId);
      if (!freshAuth.scopes.includes("*") && !freshAuth.scopes.includes("data:read")) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'data:read' scope.", {
          details: { requiredScope: "data:read" },
        });
      }
      const existingAuth = this.socketAuth(attachment);
      if (existingAuth && existingAuth.uid !== freshAuth.uid) {
        // Changing principal on a live socket must never inherit the prior caller's subscriptions.
        onPrincipalSwap(attachment.socketId);
      }
      this.storeSocketAuthSync(attachment.socketId, freshAuth);
      attachment.authExpiredNotified = false;
      attachment.grantRevokedNotified = false;
      ws.serializeAttachment(attachment);
      sendWsFrame(ws, {
        op: "auth_ok",
        principalId: freshAuth.uid,
        expiresAt: freshAuth.expiresAt ?? null,
      });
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

  /** Handle an `op: "presence"` frame: refresh caller, update attachment presence, and broadcast. */
  async handlePresenceFrame(
    ws: WebSocket,
    attachment: WsAttachment,
    frame: Extract<LiveQueryClientFrame, { op: "presence" }>,
  ): Promise<void> {
    let auth: AuthContext;
    try {
      auth = await this.refreshSocketMemberAuth(attachment, this.deps.getMetaOrThrow().databaseId);
    } catch (err) {
      const flg = toFlamingoError(err);
      sendWsFrame(ws, { op: "error", code: flg.code, message: flg.message, hint: flg.hint });
      return;
    }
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
    const presenceId = auth.uid ?? attachment.socketId;
    const page =
      typeof frame.page === "string" && frame.page.trim()
        ? frame.page.trim().slice(0, 512)
        : "/";

    attachment.presence = {
      id: presenceId,
      uid: auth.uid,
      name: displayName,
      initials: computeInitials(displayName),
      page,
      joinedAt: attachment.presence?.joinedAt ?? Date.now(),
    };
    ws.serializeAttachment(attachment);
    this.broadcastPresence();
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

  private collectPresenceSync(excludeSocketId?: string): {
    viewers: PresenceViewer[];
    targets: Array<{ ws: WebSocket; selfId: string }>;
  } {
    const byId = new Map<string, PresenceViewer>();
    const targets: Array<{ ws: WebSocket; selfId: string }> = [];

    for (const sock of this.deps.getWebSockets()) {
      const att = sock.deserializeAttachment() as WsAttachment | null;
      if (!att?.presence) continue;
      if (excludeSocketId && att.socketId === excludeSocketId) continue;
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

  listPresenceSync(): PresenceViewer[] {
    return this.collectPresenceSync().viewers;
  }

  broadcastPresence(excludeSocketId?: string): void {
    const { viewers, targets } = this.collectPresenceSync(excludeSocketId);
    if (targets.length === 0) return;
    for (const target of targets) {
      sendWsFrame(target.ws, {
        op: "presence",
        viewers,
        selfId: target.selfId,
      });
    }
  }
}
