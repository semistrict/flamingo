import type { RpcStub } from "capnweb";
import type { PageBridgeRpcApi, ViewServerFrame } from "@flamingo/protocol";

// Only the trusted shell sees the invitation. Never forward it to the hosted page.
export function takeViewInvitation() {
  const match = /^#flamingo-view=([a-f0-9-]{36})$/.exec(location.hash);
  if (!match) return null;
  history.replaceState(history.state, "", location.pathname + location.search);
  return match[1]!;
}

export function shareView(realtimeUrl: string, invitation: string, siteBase: string) {
  const route = () => location.pathname.slice(siteBase.length, siteBase.length + 512) || "/";
  const socket = new WebSocket(realtimeUrl);
  let bridge: RpcStub<PageBridgeRpcApi> | null = null;
  let sharing = false;
  let control = false;
  const sharingLabel = () => (control ? "Page control · " : "Sharing with ") + label;
  let following = true;
  let currentRoute = route();
  let label = "";
  let closed = false;
  const openingRoute = location.pathname.slice(siteBase.length) || "/";
  const host = document.createElement("flamingo-shared-view");
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
    :host { position:fixed; z-index:2147483646; bottom:16px; left:50%; transform:translateX(-50%);
      width:max-content; max-width:calc(100vw - 24px); font:13px/1.5 var(--font-sans, system-ui, sans-serif); }
    section { color:var(--popover-foreground, #fafafa); background:var(--popover, #202124); padding:16px; box-shadow:0 5px 30px #0003;
      border:1px solid var(--border, #ffffff25); border-radius:var(--radius, 14px); max-width:360px; overflow-wrap:anywhere; }
    strong { font-weight:600; display:block; font-size:14px; }
    p { margin:6px 0 14px; color:var(--muted-foreground, #d1d3d8); }
    footer { display:flex; gap:8px; justify-content:flex-end; }
    button { cursor:pointer; white-space:nowrap; font:inherit; font-weight:600; padding:6px 13px; border-radius:8px;
      background:var(--secondary, #ffffff16); color:var(--secondary-foreground, inherit); border:none; }
    button:hover { background:var(--accent, #ffffff29); color:var(--accent-foreground, inherit); }
    button[aria-pressed="true"] { background:color-mix(in oklch,var(--primary,#ff91b5) 15%,transparent); color:var(--popover-foreground,#fafafa); }
    button:focus-visible { outline:2px solid var(--ring, white); outline-offset:2px; }
    section.live { display:flex; align-items:center; gap:10px; padding:6px 6px 6px 14px; max-width:520px; }
    section.live::before { content:""; background:var(--primary, #ff91b5); border-radius:50%; width:8px; height:8px; flex:none; }
    section.live strong { font-size:12px; font-weight:500; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
    @media (max-width: 580px) {
      section.live { flex-wrap:wrap; justify-content:center; padding:8px 12px; gap:6px; }
      section.live strong { max-width:calc(100vw - 80px); }
      section.live footer { width:100%; justify-content:center; }
    }
  `;
  const panel = document.createElement("section");
  panel.setAttribute("aria-label", "Page sharing");
  panel.setAttribute("aria-live", "polite");
  const title = document.createElement("strong");
  const detail = document.createElement("p");
  const buttons = document.createElement("footer");
  panel.append(title, detail, buttons);
  shadow.append(style, panel);
  document.body.append(host);

  function button(text: string, fn: () => void) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = text;
    btn.onclick = fn;
    buttons.append(btn);
    return btn;
  }

  function stop(message?: string) {
    if (closed) return;
    window.removeEventListener("pagehide", close);
    closed = true;
    sharing = false;
    socket.close();
    void bridge?.clearView().catch(() => {});
    bridge = null;
    if (!message) return host.remove();
    panel.className = "";
    title.textContent = "Page sharing ended";
    title.removeAttribute("title");
    detail.textContent = message;
    panel.insertBefore(detail, buttons);
    buttons.replaceChildren();
    button("Dismiss", () => host.remove());
  }

  title.textContent = "Connecting to agent…";
  button("Cancel", () => stop());
  socket.addEventListener("open", () => socket.send(JSON.stringify({ op: "view_join", invitation, route: openingRoute, supportsControl: true })));
  socket.addEventListener("close", (event) => stop(event.reason || "Connection closed. Request a fresh link to share again."));
  function close() { stop(); host.remove(); }
  window.addEventListener("pagehide", close, { once: true });
  socket.addEventListener("message", async (event) => {
    if (closed) return;
    const frame = JSON.parse(String(event.data)) as ViewServerFrame | { op: "error"; message: string };
    if (frame.op === "error") return stop(frame.message);
    if (frame.op === "view_live") {
      if (frame.requestControl) {
        title.textContent = frame.session + " wants page control";
        detail.textContent = frame.agent + " can read inputs, click and run JavaScript as you in this page. This can change saved data.";
        panel.insertBefore(detail, buttons);
        button("Allow page control", () => {
          buttons.replaceChildren();
          socket.send(JSON.stringify({ op: "view_allow_control" }));
        });
        return;
      }
      sharing = true;
      panel.className = "live";
      control = frame.control === true;
      label = frame.session + " · " + frame.name;
      title.textContent = sharingLabel();
      title.title = control
        ? frame.agent + " can click, run JavaScript, read inputs and change data as you in this page."
        : frame.agent + " can read the page tree and selection, scroll, highlight and preview text edits in this tab.";
      if (route() !== openingRoute) socket.send(JSON.stringify({ op: "view_route", route: route() }));
      detail.remove();
      buttons.replaceChildren();
      const follow = button("Following edits", () => {
        following = !following;
        follow.textContent = following ? "Following edits" : "Follow edits";
        follow.setAttribute("aria-pressed", String(following));
        void bridge?.followEdits(following).catch(() => {});
      });
      follow.setAttribute("aria-pressed", "true");
      follow.setAttribute("aria-label", "Follow edits");
      button("Stop sharing", () => stop());
    } else if (frame.op === "view_action" && sharing) {
      if (!control && (frame.request.action === "eval" || frame.request.action === "click")) return;
      const current = bridge;
      const result = current
        ? await current.view(frame.request).catch(() => ({ error: "The page changed. Try again." }))
        : { error: "The page is loading. Try again." };
      if (sharing && socket.readyState === WebSocket.OPEN) {
        if (current === bridge && "state" in result) {
          title.textContent = result.state.editing ? "Editing preview · " + label : sharingLabel();
        }
        socket.send(JSON.stringify({ op: "view_reply", nonce: frame.nonce,
          result: bridge === current ? result : { error: "The page changed. Try again." } }));
      }
    }
  });

  return {
    get active() { return !closed; },
    close,
    routeChanged() {
      if (currentRoute === route()) return;
      currentRoute = route();
      if (sharing) title.textContent = sharingLabel();
      void bridge?.clearView().catch(() => {});
      if (sharing && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op: "view_route", route: currentRoute }));
    },
    connect(page: RpcStub<PageBridgeRpcApi> | null) {
      if (closed) return;
      bridge = page;
      if (sharing) title.textContent = sharingLabel();
      void bridge?.followEdits(following).catch(() => {});
    },
  };
}
