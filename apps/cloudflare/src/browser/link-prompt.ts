/**
 * Asks the viewer before the shell opens a link a sandboxed page wants to leave through: the
 * page cannot open windows itself, since a URL it builds could carry data it read elsewhere.
 * The viewer's click on "Open" also gives the shell the user activation `window.open` needs.
 */

const STYLE = `
:host { all: initial; }
.prompt {
  position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); z-index: 2147483001;
  display: flex; align-items: center; gap: 10px; max-width: min(640px, calc(100vw - 32px));
  padding: 10px 12px; border-radius: 12px; background: #141624; color: #f4f4f8;
  border: 1px solid rgba(255, 255, 255, 0.14); box-shadow: 0 12px 28px rgba(0, 0, 0, 0.45);
  font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
}
.text { min-width: 0; }
.url { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #ffd1e2; font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
button { all: unset; cursor: pointer; padding: 6px 12px; border-radius: 8px; font-weight: 600; white-space: nowrap; }
.open { background: #e5487f; color: #fff; }
.cancel { color: #c9cbd8; }
button:focus-visible { outline: 2px solid #ffd1e2; outline-offset: 2px; }
`;

let current: HTMLElement | null = null;

export function promptOpenLink(href: string): void {
  let url: URL;
  try {
    url = new URL(href, location.href);
  } catch {
    return;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return;

  current?.remove();
  const host = document.createElement("flamingo-link-prompt");
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = STYLE;
  const box = document.createElement("div");
  box.className = "prompt";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "Open link");
  const text = document.createElement("div");
  text.className = "text";
  text.append("This page wants to open:");
  const shown = document.createElement("span");
  shown.className = "url";
  shown.textContent = url.href;
  shown.title = url.href;
  text.append(shown);
  const open = document.createElement("button");
  open.className = "open";
  open.textContent = "Open";
  const cancel = document.createElement("button");
  cancel.className = "cancel";
  cancel.textContent = "Cancel";
  box.append(text, open, cancel);
  shadow.append(style, box);
  document.body.append(host);
  current = host;

  const close = () => {
    host.remove();
    if (current === host) current = null;
  };
  open.addEventListener("click", () => {
    window.open(url.href, "_blank", "noopener,noreferrer");
    close();
  });
  cancel.addEventListener("click", close);
  open.focus();
}
