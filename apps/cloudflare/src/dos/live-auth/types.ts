import type { AuthContext, FlamingoError, PresenceAgentInfo, PrincipalType } from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import type { ViewAttachment } from "../page-views.ts";

export interface WsPresence {
  id: string;
  uid: string | null;
  name: string;
  initials: string;
  page: string;
  joinedAt: number;
  principalType?: PrincipalType;
  agent?: PresenceAgentInfo;
}

/** Hibernation-safe socket state (attachments are capped at 2 KiB; the caller lives in `_live_sockets`). */
export interface WsAttachment extends ViewAttachment {
  socketId: string;
  orgId: string;
  connectedAt: number;
  origin?: string;
  presence?: WsPresence;
  /** Joined ephemeral presence room names (reconstructed lazily after DO hibernation). */
  rooms?: string[];
  authExpiredNotified?: boolean;
  grantRevokedNotified?: boolean;
}

export interface LiveSocketAuthDependencies {
  sql: SqlStorage;
  getWebSockets(): WebSocket[];
  env: Env;
  getMetaSync(): { orgId: string; databaseId: string } | null;
  getMetaOrThrow(): { orgId: string; databaseId: string };
  hydrateAuth(auth: AuthContext): AuthContext;
  rolesForAuth(auth: AuthContext): string[];
  getPrincipalRolesSync(principalId: string, teamIds?: string[]): string[];
}

export type FreshMemberResult =
  | { ok: true; auth: AuthContext; changed: boolean }
  | { ok: false; error: FlamingoError };

export interface SocketAuthAccessor {
  socketAuth(att: WsAttachment): AuthContext | null;
  storeSocketAuthSync(socketId: string, auth: AuthContext): void;
}
