import {
  createId,
  FlamingoError,
  toFlamingoError,
  type AuthContext,
  type LiveQueryClientFrame,
} from "@flamingo/protocol";
import { isAuthenticatedOrgMember, isDatabaseOwner } from "@flamingo/core";
import { jsonError } from "../../http.ts";
import { BINDING_SOCKET_HEADER, PRE_AUTH_HEADER } from "../../realtime-headers.ts";
import { sendWsFrame, type WsAttachment } from "../live-socket-auth.ts";
import { handleSubscribeFrame, handleUnsubscribeFrame } from "./subscriptions.ts";
import { clearSocketSubscriptionsSync } from "./tracking.ts";
import type { DispatchChangesFn, LiveQueryContext, LiveSocketAttachment, LiveSocketMode } from "./types.ts";

/** Refuse a LiveQuery frame that arrived while the data keys could not be made usable. */
export function refuseFrame(ws: WebSocket, message: string | ArrayBuffer, err: unknown): void {
  let subId: string | undefined;
  try {
    const frame = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message)) as { subId?: unknown };
    if (typeof frame.subId === "string") subId = frame.subId;
  } catch {
    // Not JSON: the error has no subscription.
  }
  const error = toFlamingoError(err);
  sendWsFrame(ws, { op: "error", ...(subId ? { subId } : {}), code: error.code, message: error.message, hint: error.hint });
}

export async function handleFetch(ctx: LiveQueryContext, request: Request): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Expected WebSocket upgrade", { status: 426 });
  }
  const meta = ctx.deps.getMetaOrThrow();
  try {
    ctx.deps.assertNotImportingSync(null);
  } catch (err) {
    return jsonError(err);
  }
  const preAuthHeader = request.headers.get(PRE_AUTH_HEADER);
  // Only the code runner names a binding (trusted server access): a socket is one only when the
  // code runner opens it for a binding's watch (`this.env.DB.watch`); the public realtime route
  // strips that header from what clients send.
  const bindingSocket = request.headers.get(BINDING_SOCKET_HEADER) === "1";
  const parsedPreAuth = preAuthHeader ? (JSON.parse(preAuthHeader) as AuthContext) : null;
  const preAuth = parsedPreAuth
    ? ({ ...parsedPreAuth, bindingId: bindingSocket ? (parsedPreAuth.bindingId ?? null) : null } satisfies AuthContext)
    : null;
  if (!preAuth || preAuth.orgId !== meta.orgId || !isAuthenticatedOrgMember(preAuth)) {
    return jsonError(
      new FlamingoError("UNAUTHENTICATED", "A signed-in member of this organization is required for realtime connections."),
    );
  }
  try {
    ctx.deps.assertOrg(preAuth);
  } catch (err) {
    return jsonError(err);
  }
  if (!preAuth.scopes.includes("*") && !preAuth.scopes.includes("data:read")) {
    return jsonError(
      new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'data:read' scope.", { details: { requiredScope: "data:read" } }),
    );
  }

  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
  const socketId = createId("key");

  const url = new URL(request.url);
  const requestedMode = url.searchParams.get("mode");
  const wantInspector =
    requestedMode === "inspector" &&
    !bindingSocket &&
    !preAuth.isGuest &&
    !preAuth.member?.isGuest &&
    !preAuth.roleSimulation &&
    !preAuth.temporary &&
    !preAuth.enforceRules;
  let mode: LiveSocketMode = "site";
  if (wantInspector) {
    try {
      if (isDatabaseOwner(ctx.deps.hydrateAuth(preAuth))) {
        mode = "inspector";
      }
    } catch {
      mode = "site";
    }
  }

  ctx.auth.pruneDeadSocketsSync();
  ctx.deps.acceptWebSocket(server, [socketId]);
  const attachment: LiveSocketAttachment = {
    socketId,
    orgId: meta.orgId,
    connectedAt: Date.now(),
    origin: url.origin,
    mode,
  };
  server.serializeAttachment(attachment);
  // The verified caller, in full (claims included): rules see the same `request.auth` as over HTTP.
  ctx.auth.storeSocketAuthSync(socketId, preAuth);
  return new Response(null, { status: 101, webSocket: client });
}

export async function handleMessage(
  ctx: LiveQueryContext,
  ws: WebSocket,
  message: string | ArrayBuffer,
  dispatchChanges: DispatchChangesFn,
): Promise<void> {
  const attachment = ws.deserializeAttachment() as WsAttachment | null;
  if (!attachment) return;

  const text = typeof message === "string" ? message : new TextDecoder().decode(message);
  let frame: LiveQueryClientFrame;
  try {
    frame = JSON.parse(text) as LiveQueryClientFrame;
  } catch {
    sendWsFrame(ws, { op: "error", code: "INVALID_QUERY", message: "Invalid JSON frame." });
    return;
  }

  if (!frame || typeof frame !== "object") {
    sendWsFrame(ws, { op: "error", code: "INVALID_QUERY", message: "Expected a JSON frame object." });
    return;
  }
  if (frame.op === "ping") {
    sendWsFrame(ws, { op: "pong" });
    return;
  }

  if (attachment.view || String(frame?.op).startsWith("view_")) {
    try {
      const viewer = await ctx.auth.refreshSocketMemberAuth(attachment, ctx.deps.getMetaOrThrow().databaseId);
      // A parallel message may have completed while the grant was being checked.
      ctx.deps.views.receive(ws, ws.deserializeAttachment() as WsAttachment, frame, viewer);
    } catch (err) {
      const flg = toFlamingoError(err);
      sendWsFrame(ws, { op: "error", code: flg.code, message: flg.message, hint: flg.hint });
      ws.close(1008, "View unavailable");
    }
    return;
  }

  if (frame.op === "auth") {
    await ctx.auth.handleAuthFrame(ws, attachment, frame, (socketId) => clearSocketSubscriptionsSync(ctx, socketId));
    return;
  }
  if (frame.op === "presence") {
    await ctx.auth.handlePresenceFrame(ws, attachment, frame);
    return;
  }
  if (frame.op === "unsubscribe") {
    handleUnsubscribeFrame(ctx, ws, attachment, frame.subId);
    return;
  }
  if (frame.op === "subscribe") {
    await handleSubscribeFrame(ctx, ws, attachment, frame, dispatchChanges);
  }
}

/** Forget a socket's subscriptions and caller; `chargeUsage: false` when its caller cannot be read. */
export function cleanupSocket(ctx: LiveQueryContext, ws: WebSocket, chargeUsage = true): void {
  ctx.deps.views.disconnected(ws);
  const attachment = ws.deserializeAttachment() as WsAttachment | null;
  if (!attachment) return;
  clearSocketSubscriptionsSync(ctx, attachment.socketId);
  const durationSec = Math.max(1, Math.round((Date.now() - attachment.connectedAt) / 1000));
  const auth = chargeUsage ? ctx.auth.socketAuth(attachment) : null;
  if (auth) ctx.deps.chargeUsageSync(auth, "rt.conn_sec", durationSec, false);
  ctx.auth.deleteSocketAuthSync(attachment.socketId);
  if (attachment.presence) ctx.auth.broadcastPresence(attachment.socketId);
}
