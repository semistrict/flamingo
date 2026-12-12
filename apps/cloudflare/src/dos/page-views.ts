import {
  FlamingoError, ViewClientFrameSchema, parseInput,
  type ViewAction, type ViewInfo, type ViewServerFrame, type ViewState,
} from "@flamingo/protocol";

// Only short-lived, single-use invitations survive without a socket. A live view's
// binding survives DO hibernation in its attachment. No viewport or selection is stored.
export const VIEW_SQL = `
  CREATE TABLE IF NOT EXISTS _view_invitations (
    ticket TEXT PRIMARY KEY, session_id TEXT NOT NULL, name TEXT NOT NULL, route TEXT NOT NULL,
    expires INTEGER NOT NULL, UNIQUE(session_id, name)
  );
`;

interface Binding extends ViewInfo {
  sessionId: string;
  live: true; // Older sockets may still have an unaccepted invitation.
}
export interface ViewAttachment { view?: Binding }
type Pending = { action: ViewAction["action"]; socket: WebSocket; resolve(state: ViewState): void; reject(error: Error): void };

function send(socket: WebSocket, frame: ViewServerFrame) {
  socket.send(JSON.stringify(frame));
}

export class PageViews {
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly ctx: DurableObjectState) {}

  private sockets(sessionId: string) {
    return this.ctx.getWebSockets().flatMap((socket) => {
      const view = (socket.deserializeAttachment() as ViewAttachment | null)?.view;
      return socket.readyState === 1 && view?.sessionId === sessionId && view.live
        ? [{ socket, view }] : [];
    });
  }

  list(sessionId: string): ViewInfo[] {
    return this.sockets(sessionId).map(({ view }) => ({
      name: view.name, route: view.route,
    }));
  }

  invite(sessionId: string, route: string, requestedName?: string) {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM _view_invitations WHERE expires <= ?", Date.now());
    const names = new Set(this.sockets(sessionId).map(({ view }) => view.name));
    for (const row of sql.exec<{ name: string }>("SELECT name FROM _view_invitations WHERE session_id = ?", sessionId)) names.add(row.name);
    if (names.size >= 32) throw new FlamingoError("INVALID_QUERY", "Close a view or let unused links expire before opening more.");
    let index = 1;
    while (names.has("Page " + index)) index++;
    const name = requestedName ?? "Page " + index;
    if (names.has(name)) throw new FlamingoError("INVALID_QUERY", "That view name is in use. Choose another name.");
    const invitation = crypto.randomUUID();
    const expires = Date.now() + 300_000;
    sql.exec("INSERT INTO _view_invitations VALUES (?, ?, ?, ?, ?)", invitation, sessionId, name, route, expires);
    return { name, route, invitation, expiresAt: new Date(expires).toISOString() };
  }

  receive(socket: WebSocket, attachment: ViewAttachment, raw: unknown) {
    const frame = parseInput(ViewClientFrameSchema, raw, "view");
    const sql = this.ctx.storage.sql;
    if (frame.op === "view_join" && !attachment.view) {
      const grant = sql.exec<{ sessionId: string; name: string; route: string; session: string; agent: string }>(
        `SELECT i.session_id AS sessionId, i.name, i.route, t.name AS session, t.agent
         FROM _view_invitations i JOIN _session_threads t ON t.session_id = i.session_id
         WHERE i.ticket = ? AND i.expires > ? AND t.thread_key IS NOT NULL`, frame.invitation, Date.now(),
      ).toArray()[0];
      if (!grant) throw new FlamingoError("NOT_FOUND", "This link has expired or was already opened. Request a new view.");
      if (grant.route !== frame.route) throw new FlamingoError("INVALID_QUERY", "Open the original view link on its intended page.");
      const { session, agent, ...binding } = grant;
      sql.exec("DELETE FROM _view_invitations WHERE ticket = ?", frame.invitation);
      attachment.view = { ...binding, live: true };
      socket.serializeAttachment(attachment);
      send(socket, { op: "view_live", agent, session, name: binding.name });
      return;
    }
    const view = attachment.view;
    if (!view?.live) throw new FlamingoError("NOT_FOUND", "This view has expired.");
    if (frame.op === "view_route") {
      view.route = frame.route;
      socket.serializeAttachment(attachment);
      return;
    }
    if (frame.op !== "view_reply") return;
    const pending = this.pending.get(frame.nonce);
    if (pending?.socket !== socket) return;
    if ("error" in frame.result) pending.reject(new FlamingoError("INVALID_QUERY", frame.result.error));
    else if ((pending.action === "snapshot" && frame.result.state.snapshot === undefined) ||
      (pending.action === "edit" && frame.result.state.editing === undefined)) {
      pending.reject(new FlamingoError("INVALID_QUERY", "Open a fresh view link to use this feature."));
    } else pending.resolve(frame.result.state);
  }

  async request(sessionId: string, name: string | undefined, request: ViewAction): Promise<ViewState> {
    const matches = this.sockets(sessionId).filter(({ view }) => name === undefined || view.name === name);
    if (!matches.length) throw new FlamingoError("NOT_FOUND", "No matching shared view. Open a fresh view link in the browser.");
    if (matches.length !== 1) throw new FlamingoError("INVALID_QUERY", "Several views are open. Choose a name from view ls.");
    const { socket } = matches[0]!;
    const nonce = crypto.randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<ViewState>((resolve, reject) => {
        this.pending.set(nonce, { action: request.action, socket, resolve, reject });
        timer = setTimeout(() => reject(new FlamingoError("NOT_FOUND", "The shared view did not respond.")), 5000);
        send(socket, { op: "view_action", nonce, request });
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(nonce);
    }
  }

  disconnected(socket: WebSocket) {
    for (const pending of this.pending.values()) {
      if (pending.socket === socket) pending.reject(new FlamingoError("NOT_FOUND", "The viewer stopped sharing."));
    }
  }

  end(sessionId: string) {
    this.ctx.storage.sql.exec("DELETE FROM _view_invitations WHERE session_id = ?", sessionId);
    for (const { socket } of this.sockets(sessionId)) {
      this.disconnected(socket);
      socket.close(1000, "Session ended");
    }
  }
}
