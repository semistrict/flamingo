import {
  toFlamingoError,
  type AuthContext,
  type LiveQueryClientFrame,
  type PresenceViewer,
} from "@flamingo/protocol";
import { computeInitials, sendWsFrame } from "./protocol.ts";
import type { LiveSocketAuthDependencies, WsAttachment } from "./types.ts";

export interface PresenceFrameDeps {
  getMetaOrThrow: LiveSocketAuthDependencies["getMetaOrThrow"];
  refreshSocketMemberAuth(att: WsAttachment, databaseId: string): Promise<AuthContext>;
  broadcastPresence(excludeSocketId?: string): void;
}

function collectPresenceSync(
  getWebSockets: () => WebSocket[],
  excludeSocketId?: string,
): {
  viewers: PresenceViewer[];
  targets: Array<{ ws: WebSocket; selfId: string }>;
} {
  const byId = new Map<string, PresenceViewer>();
  const targets: Array<{ ws: WebSocket; selfId: string }> = [];

  for (const sock of getWebSockets()) {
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

export function listPresenceSync(getWebSockets: () => WebSocket[]): PresenceViewer[] {
  return collectPresenceSync(getWebSockets).viewers;
}

export function broadcastPresence(getWebSockets: () => WebSocket[], excludeSocketId?: string): void {
  const { viewers, targets } = collectPresenceSync(getWebSockets, excludeSocketId);
  if (targets.length === 0) return;
  for (const target of targets) {
    sendWsFrame(target.ws, {
      op: "presence",
      viewers,
      selfId: target.selfId,
    });
  }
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
  deps.broadcastPresence();
}
