import {
  createId,
  EMBED_PARAMETER,
  FlamingoError,
  toFlamingoError,
  type AuthContext,
  type LiveQueryClientFrame,
} from "@flamingo/protocol";
import { isAuthenticatedOrgMember, isDatabaseOwner } from "@flamingo/core";
import { jsonError } from "../../http.ts";
import { BINDING_SOCKET_HEADER, PRE_AUTH_HEADER } from "../../realtime-headers.ts";
import { authOkFrame } from "../live-auth/protocol.ts";
import { authenticateSocket } from "../live-auth/session-auth.ts";
import { sendWsFrame, type WsAttachment } from "../live-socket-auth.ts";
import { handleSubscribeFrame, handleUnsubscribeFrame } from "./subscriptions.ts";
import { clearSocketSubscriptionsSync } from "./tracking.ts";
import {
  PENDING_AUTH_HEADER,
  PENDING_AUTH_TIMEOUT_MS,
  type DispatchChangesFn,
  type LiveQueryContext,
  type LiveSocketAttachment,
  type LiveSocketMode,
} from "./types.ts";

interface PendingAuthState {
  timers: Map<string, ReturnType<typeof setTimeout>>;
  inFlight: Map<string, Promise<void>>;
}

const pendingAuthByCtx = new WeakMap<LiveQueryContext, PendingAuthState>();

function getPendingAuthState(ctx: LiveQueryContext): PendingAuthState {
  let state = pendingAuthByCtx.get(ctx);
  if (!state) {
    state = { timers: new Map(), inFlight: new Map() };
    pendingAuthByCtx.set(ctx, state);
  }
  return state;
}

function clearPendingAuthTimer(ctx: LiveQueryContext, socketId: string): void {
  const state = pendingAuthByCtx.get(ctx);
  if (!state) return;
  const timer = state.timers.get(socketId);
  if (timer !== undefined) {
    clearTimeout(timer);
    state.timers.delete(socketId);
  }
}

function closeSocketSafe(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

/**
 * Return a Cloudflare Workers 101 WebSocket upgrade Response, falling back cleanly under Node
 * (where standard Fetch `Response` forbids status 101) for `@flamingo/emulator`.
 */
function webSocketUpgradeResponse(client: WebSocket): Response {
  try {
    return new Response(null, { status: 101, webSocket: client });
  } catch {
    return { status: 101, webSocket: client, headers: new Headers() } as unknown as Response;
  }
}

async function handlePendingAuthFrame(
  ctx: LiveQueryContext,
  ws: WebSocket,
  attachment: LiveSocketAttachment,
  frame: Extract<LiveQueryClientFrame, { op: "auth" }>,
): Promise<void> {
  try {
    const freshAuth = await authenticateSocket(ctx.deps, {
      origin: attachment.origin,
      frame,
      sessionId: attachment.defaultSessionId,
    });
    ctx.deps.assertOrg(freshAuth);
    const effectiveAuth: AuthContext = {
      ...freshAuth,
      bindingId: null,
      ...(attachment.enforceRules ? { enforceRules: true } : {}),
    };
    ctx.auth.storeSocketAuthSync(attachment.socketId, effectiveAuth);
    const latest = (ws.deserializeAttachment() as LiveSocketAttachment | null) ?? attachment;
    const nextAttachment: LiveSocketAttachment = {
      ...latest,
      mode: latest.mode === "embed" ? "embed" : "site",
      pendingAuth: false,
      authExpiredNotified: false,
      grantRevokedNotified: false,
    };
    delete nextAttachment.authDeadlineMs;
    ws.serializeAttachment(nextAttachment);
    clearPendingAuthTimer(ctx, attachment.socketId);
    sendWsFrame(ws, authOkFrame(effectiveAuth));
  } catch (err) {
    const flg = toFlamingoError(err);
    clearPendingAuthTimer(ctx, attachment.socketId);
    sendWsFrame(ws, {
      op: "error",
      code: flg.code,
      message: flg.message,
      hint: flg.hint,
    });
    closeSocketSafe(ws, 1008, flg.code);
  }
}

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
  const preAuthHeader = request.headers.get(PRE_AUTH_HEADER);
  // Only the code runner names a binding (trusted server access): a socket is one only when the
  // code runner opens it for a binding's watch (`this.env.DB.watch`); the public realtime route
  // strips that header from what clients send.
  const bindingSocket = request.headers.get(BINDING_SOCKET_HEADER) === "1";
  const pendingAuthRequested =
    !preAuthHeader && !bindingSocket && request.headers.get(PENDING_AUTH_HEADER) === "1";

  if (pendingAuthRequested) {
    const now = Date.now();
    ctx.auth.pruneDeadSocketsSync();
    let pendingCount = 0;
    for (const sock of ctx.deps.getWebSockets()) {
      const att = sock.deserializeAttachment() as LiveSocketAttachment | null;
      if (!att?.pendingAuth) continue;
      if (typeof att.authDeadlineMs === "number" && att.authDeadlineMs <= now) {
        closeSocketSafe(sock, 1008, "Authentication timeout");
        continue;
      }
      pendingCount += 1;
    }
    if (pendingCount >= 32) {
      return jsonError(
        new FlamingoError("RATE_LIMITED", "Too many pending unauthenticated realtime connections.", {
          hint: "Authenticate promptly with { op: 'auth', token } after opening the WebSocket, or retry shortly.",
        }),
      );
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    const socketId = createId("key");
    const url = new URL(request.url);
    const enforceRules = url.searchParams.get("enforceRules") === "1";
    const isEmbed = url.searchParams.has(EMBED_PARAMETER);
    const defaultSessionId =
      request.headers.get("X-Flamingo-Session") ?? url.searchParams.get("sessionId") ?? undefined;

    ctx.deps.acceptWebSocket(server, [socketId]);
    // Pending-auth sockets NEVER receive inspector mode, presence, invalidations, or events.
    const attachment: LiveSocketAttachment = {
      socketId,
      orgId: meta.orgId,
      connectedAt: now,
      origin: url.origin,
      mode: isEmbed ? "embed" : "site",
      pendingAuth: true,
      authDeadlineMs: now + PENDING_AUTH_TIMEOUT_MS,
      ...(enforceRules ? { enforceRules: true } : {}),
      ...(defaultSessionId ? { defaultSessionId } : {}),
    };
    server.serializeAttachment(attachment);
    const state = getPendingAuthState(ctx);
    const timer = setTimeout(() => {
      state.timers.delete(socketId);
      const current = server.deserializeAttachment() as LiveSocketAttachment | null;
      if (!current?.pendingAuth) return;
      closeSocketSafe(server, 1008, "Authentication timeout");
    }, PENDING_AUTH_TIMEOUT_MS);
    state.timers.set(socketId, timer);
    return webSocketUpgradeResponse(client);
  }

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
  let mode: LiveSocketMode = !bindingSocket && url.searchParams.has(EMBED_PARAMETER) ? "embed" : "site";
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
  return webSocketUpgradeResponse(client);
}

export async function handleMessage(
  ctx: LiveQueryContext,
  ws: WebSocket,
  message: string | ArrayBuffer,
  dispatchChanges: DispatchChangesFn,
): Promise<void> {
  let attachment = ws.deserializeAttachment() as LiveSocketAttachment | null;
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

  // If a pipelined client sent `{ op: "auth" }` immediately followed by `{ op: "subscribe" }`,
  // serialize subsequent frames behind the in-flight pending-auth verification.
  const pendingState = pendingAuthByCtx.get(ctx);
  if (frame.op !== "auth" && pendingState) {
    const inFlight = pendingState.inFlight.get(attachment.socketId);
    if (inFlight) {
      await inFlight;
      if (typeof ws.readyState === "number" && ws.readyState !== 1) return;
      attachment = ws.deserializeAttachment() as LiveSocketAttachment | null;
      if (!attachment) return;
    }
  }

  if (attachment.pendingAuth) {
    const subId = "subId" in frame && typeof frame.subId === "string" ? frame.subId : undefined;
    if (attachment.authDeadlineMs !== undefined && Date.now() > attachment.authDeadlineMs) {
      clearPendingAuthTimer(ctx, attachment.socketId);
      sendWsFrame(ws, {
        op: "error",
        ...(subId ? { subId } : {}),
        code: "UNAUTHENTICATED",
        message: "Authentication window expired.",
      });
      closeSocketSafe(ws, 1008, "Authentication timeout");
      return;
    }
    if (frame.op === "auth") {
      const state = getPendingAuthState(ctx);
      const authPromise = handlePendingAuthFrame(ctx, ws, attachment, frame);
      state.inFlight.set(attachment.socketId, authPromise);
      try {
        await authPromise;
      } finally {
        if (state.inFlight.get(attachment.socketId) === authPromise) {
          state.inFlight.delete(attachment.socketId);
        }
      }
      return;
    }
    sendWsFrame(ws, {
      op: "error",
      ...(subId ? { subId } : {}),
      code: "UNAUTHENTICATED",
      message: "Authenticate with op:'auth' before subscribing.",
    });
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
  if (frame.op === "presence_join") {
    await ctx.auth.handlePresenceRoomJoin(ws, attachment, frame);
    return;
  }
  if (frame.op === "presence_state") {
    ctx.auth.handlePresenceRoomState(ws, attachment, frame);
    return;
  }
  if (frame.op === "presence_broadcast") {
    ctx.auth.handlePresenceRoomBroadcast(ws, attachment, frame);
    return;
  }
  if (frame.op === "presence_leave") {
    ctx.auth.handlePresenceRoomLeave(ws, attachment, frame);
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
export async function cleanupSocket(ctx: LiveQueryContext, ws: WebSocket, chargeUsage = true): Promise<void> {
  ctx.deps.views.disconnected(ws);
  const attachment = ws.deserializeAttachment() as LiveSocketAttachment | null;
  if (!attachment) return;
  const hadPresence = Boolean(attachment.presence);
  clearPendingAuthTimer(ctx, attachment.socketId);
  pendingAuthByCtx.get(ctx)?.inFlight.delete(attachment.socketId);
  clearSocketSubscriptionsSync(ctx, attachment.socketId);
  const durationSec = Math.max(1, Math.round((Date.now() - attachment.connectedAt) / 1000));
  const auth = chargeUsage && !attachment.pendingAuth ? ctx.auth.socketAuth(attachment) : null;
  if (auth) ctx.deps.chargeUsageSync(auth, "rt.conn_sec", durationSec, false);
  ctx.auth.deleteSocketAuthSync(attachment.socketId);
  if (hadPresence && chargeUsage) {
    attachment.presence = undefined;
    try {
      ws.serializeAttachment(attachment);
    } catch {
      // socket already closed
    }
    try {
      await ctx.auth.refreshAndBroadcastPresence(attachment.socketId);
    } catch (err) {
      console.error(`[live-query] presence refresh on disconnect failed for ${attachment.socketId}`, err);
    }
  }
}
