import { PAGE_EVAL_HINT } from "../sites/page-expression.ts";
import {
  FlamingoError, ViewClientFrameSchema, parseInput,
  type AuthContext, type ViewAction, type ViewInfo, type ViewServerFrame, type ViewState,
} from "@flamingo/protocol";

// Only short-lived, single-use invitations survive without a socket. A live view's
// binding survives DO hibernation in its attachment. No viewport or selection is stored.
export const VIEW_SQL = `
  CREATE TABLE IF NOT EXISTS _view_invitations (
    ticket TEXT PRIMARY KEY, session_id TEXT NOT NULL, name TEXT NOT NULL, route TEXT NOT NULL,
    expires INTEGER NOT NULL, control INTEGER NOT NULL DEFAULT 0, UNIQUE(session_id, name)
  );
`;

interface Binding extends ViewInfo {
  sessionId: string;
  live: boolean;
  pendingControl?: { agent: string; session: string };
}
export interface ViewAttachment { view?: Binding }
type Pending = { action: ViewAction["action"]; timeoutMs?: number; socket: WebSocket; resolve(state: ViewState): void; reject(error: Error): void };

function evalTimeout(timeoutMs: number) {
  return new FlamingoError("CODE_TIMEOUT", "Page evaluation timed out after " + timeoutMs + " ms.", {
    details: { timeoutMs },
    retryable: false,
    hint: "The operation may still complete. Check the page before retrying or increase timeoutMs.",
  });
}

function send(socket: WebSocket, frame: ViewServerFrame) {
  socket.send(JSON.stringify(frame));
}

export class PageViews {
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly ctx: DurableObjectState) {}

  private sockets(sessionId: string, includePending = false) {
    return this.ctx.getWebSockets().flatMap((socket) => {
      const view = (socket.deserializeAttachment() as ViewAttachment | null)?.view;
      return socket.readyState === 1 && view?.sessionId === sessionId && (view.live || (includePending && view.pendingControl))
        ? [{ socket, view }] : [];
    });
  }

  list(sessionId: string): ViewInfo[] {
    return this.sockets(sessionId).map(({ view }) => ({
      name: view.name, route: view.route, ...(view.control && { control: true }),
    }));
  }

  invite(sessionId: string, route: string, requestedName?: string, control = false) {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM _view_invitations WHERE expires <= ?", Date.now());
    const names = new Set(this.sockets(sessionId, true).map(({ view }) => view.name));
    for (const row of sql.exec<{ name: string }>("SELECT name FROM _view_invitations WHERE session_id = ?", sessionId)) names.add(row.name);
    if (names.size >= 32) throw new FlamingoError("INVALID_QUERY", "Close a view or let unused links expire before opening more.");
    let index = 1;
    while (names.has("Page " + index)) index++;
    const name = requestedName ?? "Page " + index;
    if (names.has(name)) throw new FlamingoError("INVALID_QUERY", "That view name is in use. Choose another name.");
    const invitation = crypto.randomUUID();
    const expires = Date.now() + 300_000;
    sql.exec("INSERT INTO _view_invitations (ticket, session_id, name, route, expires, control) VALUES (?, ?, ?, ?, ?, ?)",
      invitation, sessionId, name, route, expires, Number(control));
    return { name, route, ...(control && { control }), invitation, expiresAt: new Date(expires).toISOString() };
  }

  receive(socket: WebSocket, attachment: ViewAttachment, raw: unknown, viewer: AuthContext) {
    const frame = parseInput(ViewClientFrameSchema, raw, "view");
    const sql = this.ctx.storage.sql;
    if (frame.op === "view_join" && !attachment.view) {
      const grant = sql.exec<{ sessionId: string; name: string; route: string; session: string; agent: string; control: number; owner: string }>(
        `SELECT i.session_id AS sessionId, i.name, i.route, i.control, t.name AS session, t.agent, s.agent_id AS owner
         FROM _view_invitations i JOIN _session_threads t ON t.session_id = i.session_id
         JOIN _sessions s ON s.id = i.session_id AND s.status = 'active'
         WHERE i.ticket = ? AND i.expires > ? AND t.thread_key IS NOT NULL`, frame.invitation, Date.now(),
      ).toArray()[0];
      if (!grant) throw new FlamingoError("NOT_FOUND", "This link has expired or was already opened. Request a new view.");
      if (grant.route !== frame.route) throw new FlamingoError("INVALID_QUERY", "Open the original view link on its intended page.");
      if (grant.control && !frame.supportsControl) {
        throw new FlamingoError("INVALID_QUERY", "Reload the site and open the control link again.");
      }
      const { session, agent, control, owner, ...binding } = grant;
      sql.exec("DELETE FROM _view_invitations WHERE ticket = ?", frame.invitation);
      // A different account must choose to lend its own page authority. Merely
      // forwarding a control link must not give the sender access to that viewer.
      if (control && (viewer.uid !== owner || viewer.roleSimulation)) {
        attachment.view = { ...binding, live: false, pendingControl: { session, agent } };
        socket.serializeAttachment(attachment);
        send(socket, { op: "view_live", agent, session, name: binding.name, requestControl: true });
        return;
      }
      attachment.view = { ...binding, live: true, control: Boolean(control) };
      socket.serializeAttachment(attachment);
      send(socket, { op: "view_live", agent, session, name: binding.name, control: Boolean(control) });
      return;
    }
    const view = attachment.view;
    if (frame.op === "view_allow_control" && view?.pendingControl) {
      const { agent, session } = view.pendingControl;
      const active = sql.exec("SELECT 1 FROM _session_threads WHERE session_id = ? AND thread_key IS NOT NULL", view.sessionId);
      if (!active.toArray().length) throw new FlamingoError("NOT_FOUND", "The agent session ended.");
      delete view.pendingControl;
      view.live = true;
      view.control = true;
      socket.serializeAttachment(attachment);
      send(socket, { op: "view_live", agent, session, name: view.name, control: true });
      return;
    }
    if (!view?.live) throw new FlamingoError("NOT_FOUND", "This view has expired.");
    if (frame.op === "view_route") {
      view.route = frame.route;
      socket.serializeAttachment(attachment);
      return;
    }
    if (frame.op !== "view_reply") return;
    const pending = this.pending.get(frame.nonce);
    if (pending?.socket !== socket) return;
    if ("error" in frame.result) {
      pending.reject(frame.result.timedOut && pending.timeoutMs !== undefined
        ? evalTimeout(pending.timeoutMs)
        : new FlamingoError("INVALID_QUERY", frame.result.error, {
            hint: pending.action === "eval" ? PAGE_EVAL_HINT : "Take a fresh view snapshot and check the target before retrying.",
          }));
    } else if ((pending.action === "click" && !frame.result.state.clicked) ||
      (pending.action === "eval" && frame.result.state.valueJson === undefined) ||
      (pending.action === "snapshot" && frame.result.state.snapshot === undefined) ||
      (pending.action === "edit" && frame.result.state.editing === undefined)) {
      pending.reject(new FlamingoError("INVALID_QUERY", "Open a fresh view link to use this feature."));
    } else pending.resolve(frame.result.state);
  }

  async request(sessionId: string, name: string | undefined, request: ViewAction): Promise<ViewState> {
    const matches = this.sockets(sessionId).filter(({ view }) => name === undefined || view.name === name);
    if (!matches.length) throw new FlamingoError("NOT_FOUND", "No matching shared view. Open a fresh view link in the browser.");
    if (matches.length !== 1) throw new FlamingoError("INVALID_QUERY", "Several views are open. Choose a name from view ls.");
    const { socket, view } = matches[0]!;
    if ((request.action === "click" || request.action === "eval") && !view.control) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "This view only allows reading, pointing and text previews.", {
        hint: "Open a new tab with view open --control. Existing shares cannot be upgraded.",
      });
    }
    const nonce = crypto.randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<ViewState>((resolve, reject) => {
        const timeoutMs = request.action === "eval" ? request.timeoutMs : undefined;
        this.pending.set(nonce, { action: request.action, timeoutMs, socket, resolve, reject });
        // Leave room for delivery and the page's own timeout response.
        timer = timeoutMs === undefined
          ? setTimeout(() => reject(new FlamingoError("NOT_FOUND", "The shared view did not respond.")), 5000)
          : setTimeout(() => reject(evalTimeout(timeoutMs)), timeoutMs + 2000);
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
    for (const { socket } of this.sockets(sessionId, true)) {
      this.disconnected(socket);
      socket.close(1000, "Session ended");
    }
  }
}
