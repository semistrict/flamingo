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
  let closed = false;
  let label = "";
  const host = document.createElement("flamingo-shared-view");
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
    :host { position:fixed; z-index:2147483646; bottom:16px; left:50%; transform:translateX(-50%);
      width:max-content; max-width:calc(100vw - 24px); font:13px/1.5 var(--font-sans, system-ui, sans-serif); }
    section { color:#fafafa; background:#202124; padding:16px; box-shadow:0 5px 30px #0003;
      border:1px solid #ffffff25; border-radius:14px; max-width:360px; overflow-wrap:anywhere; }
    strong { font-weight:600; display:block; font-size:14px; }
    p { margin:6px 0 14px; color:#d1d3d8; }
    footer { display:flex; gap:8px; justify-content:flex-end; }
    button { cursor:pointer; white-space:nowrap; font:inherit; font-weight:600; padding:6px 13px; border-radius:8px;
      background:#ffffff16; color:inherit; border:none; }
    button:hover { background:#ffffff29; }
    button.primary { background:#ffcedd; color:#391022; }
    button.primary:hover { background:#ffe1eb; }
    button:focus-visible { outline:2px solid white; outline-offset:2px; }
    button:disabled { opacity:0.55; cursor:wait; }
    section.live { display:flex; align-items:center; gap:10px; padding:6px 6px 6px 14px; max-width:520px; }
    section.live::before { content:""; background:#ff91b5; border-radius:50%; width:8px; height:8px; flex:none; }
    section.live strong { font-size:12px; font-weight:500; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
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
    detail.textContent = message;
    buttons.replaceChildren();
    button("Dismiss", () => host.remove());
  }

  title.textContent = "Connecting to agent…";
  button("Cancel", () => stop());
  socket.addEventListener("open", () => socket.send(JSON.stringify({ op: "view_join", invitation })));
  socket.addEventListener("close", (event) => stop(event.reason || "Connection closed. Request a fresh link to share again."));
  function close() { stop(); host.remove(); }
  window.addEventListener("pagehide", close, { once: true });
  socket.addEventListener("message", async (event) => {
    if (closed) return;
    const frame = JSON.parse(String(event.data)) as ViewServerFrame | { op: "error"; message: string };
    if (frame.op === "error") return stop(frame.message);
    if (frame.op === "view_offer") {
      label = frame.session + " · " + frame.name;
      title.textContent = "Share this tab with " + frame.session + "?";
      detail.textContent = frame.agent + " can read this page’s route, scroll position, nearest heading and selected text, and scroll or highlight parts of this page. Only share with an agent you trust.";
      buttons.replaceChildren();
      button("Decline", () => stop());
      const share = button("Share this tab", () => {
        share.disabled = true;
        socket.send(JSON.stringify({ op: "view_accept", route: route() }));
      });
      share.className = "primary";
    } else if (frame.op === "view_live") {
      sharing = true;
      panel.className = "live";
      title.textContent = "Sharing with " + label;
      detail.remove();
      buttons.replaceChildren();
      button("Stop sharing", () => stop());
    } else if (frame.op === "view_action" && sharing) {
      const current = bridge;
      const result = current
        ? await current.view(frame.request).catch(() => ({ error: "The page changed. Try again." }))
        : { error: "The page is loading. Try again." };
      if (sharing && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ op: "view_reply", nonce: frame.nonce,
          result: bridge === current ? result : { error: "The page changed. Try again." } }));
      }
    }
  });

  return {
    get active() { return !closed; },
    close,
    routeChanged() {
      if (sharing && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op: "view_route", route: route() }));
    },
    connect(page: RpcStub<PageBridgeRpcApi> | null) { if (!closed) bridge = page; },
  };
}
