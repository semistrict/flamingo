import { isReservedShellHash, type PresenceAgentInfo, type PresenceViewer } from "@flamingo/protocol";

const SVG_NS = "http://www.w3.org/2000/svg";
const COPY_FEEDBACK_MS = 1_800;

export const CHROME_ICONS = {
  link: [
    "M6.75 9.25a3 3 0 0 0 4.24 0l2-2a3 3 0 0 0-4.24-4.24l-1.1 1.1",
    "M9.25 6.75a3 3 0 0 0-4.24 0l-2 2a3 3 0 1 0 4.24 4.24l1.1-1.1",
  ],
  check: ["M3.25 8.5 6.5 11.75 12.75 4.75"],
  plug: [
    "M6 2.5v3",
    "M10 2.5v3",
    "M4.25 5.5h7.5v2.25a3.75 3.75 0 0 1-7.5 0V5.5Z",
    "M8 11.5v2.5",
  ],
  ellipsis: [
    "M3.5 8a.75.75 0 1 0 1.5 0 .75.75 0 1 0-1.5 0",
    "M7.25 8a.75.75 0 1 0 1.5 0 .75.75 0 1 0-1.5 0",
    "M11 8a.75.75 0 1 0 1.5 0 .75.75 0 1 0-1.5 0",
  ],
  auto: [
    "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z",
    "M8 2.5v11",
    "M8 5.25l2.75 2.75",
    "M8 8.25l2.25 2.25",
  ],
  sun: [
    "M8 5.25a2.75 2.75 0 1 0 0 5.5 2.75 2.75 0 0 0 0-5.5Z",
    "M8 1.75v1.5",
    "M8 12.75v1.5",
    "M1.75 8h1.5",
    "M12.75 8h1.5",
    "M3.58 3.58l1.06 1.06",
    "M11.36 11.36l1.06 1.06",
    "M12.42 3.58l-1.06 1.06",
    "M4.64 11.36l-1.06 1.06",
  ],
  moon: ["M12.75 9.8A5.25 5.25 0 0 1 6.2 3.25a5.25 5.25 0 1 0 6.55 6.55Z"],
  arrowRight: ["M3.25 8h9.5", "M9 4.25 12.75 8 9 11.75"],
} as const;

export function chromeIcon(paths: readonly string[], size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.55");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}

/**
 * Build a shareable deep URL from the current Shell address bar: preserves pathname,
 * query string, and user `#hash`, while stripping Shell-reserved hashes (`#fl-comment=`,
 * `#fl-view=`, `#flamingo-view=`).
 */
export function buildShareableSiteUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (isReservedShellHash(url.hash)) {
      url.hash = "";
    }
    return url.href;
  } catch {
    return rawUrl;
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to textarea fallback when Clipboard API is blocked or unavailable.
    }
  }
  if (typeof document === "undefined" || !document.body) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;";
  const prevFocus =
    typeof HTMLElement !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  document.body.appendChild(textarea);
  let ok = false;
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    ok = typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    textarea.remove();
    prevFocus?.focus();
  }
  return ok;
}

const PALETTE = ["#f472b6", "#38bdf8", "#34d399", "#fbbf24", "#a78bfa", "#fb7185", "#2dd4bf", "#818cf8"];

export function colorForId(id: string | null): string {
  let h = 2166136261;
  const s = String(id || "guest");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return PALETTE[Math.abs(h) % PALETTE.length]!;
}

export function appendNodes(parent: Node, ...children: Array<Node | string>): void {
  for (const child of children) {
    parent.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function shortControllerName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "Unknown";
  if (trimmed.includes("@") && !trimmed.includes(" ")) return trimmed.slice(0, 24);
  const first = trimmed.split(/\s+/)[0] ?? trimmed;
  return first.slice(0, 24);
}

export function formatAgentControllerFull(agent: PresenceAgentInfo): string {
  const controller = agent.controlledBy?.name?.trim();
  return controller ? `Controlled by ${controller}` : "Autonomous agent";
}

export function formatAgentControllerShort(agent: PresenceAgentInfo): string {
  const controller = agent.controlledBy?.name?.trim();
  return controller ? `by ${shortControllerName(controller)}` : "Autonomous";
}

export function avatar(
  viewer: Pick<PresenceViewer, "id" | "initials" | "agent">,
  colorOverride?: string,
): HTMLSpanElement {
  const isAgent = Boolean(viewer.agent);
  const av = el("span", isAgent ? "avatar is-agent" : "avatar", viewer.initials || (isAgent ? "AI" : "?"));
  if (isAgent) av.setAttribute("data-agent", "true");
  av.style.background = colorOverride ?? colorForId(viewer.id);
  return av;
}

export function createStarButton(
  databaseName: string,
  initialStarred: boolean,
  onToggleStar: (nextStarred: boolean) => Promise<boolean> | boolean,
): HTMLButtonElement {
  let isStarred = initialStarred;
  let pending = false;
  const starBtn = el("button", isStarred ? "star-btn starred" : "star-btn", isStarred ? "★" : "☆");
  starBtn.type = "button";
  const syncStar = () => {
    starBtn.textContent = isStarred ? "★" : "☆";
    starBtn.className = isStarred ? "star-btn starred" : "star-btn";
    starBtn.title = isStarred ? `Unstar ${databaseName}` : `Star ${databaseName}`;
    starBtn.setAttribute("aria-label", starBtn.title);
    starBtn.setAttribute("aria-pressed", isStarred ? "true" : "false");
  };
  syncStar();
  starBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (pending) return;
    const next = !isStarred;
    isStarred = next;
    pending = true;
    syncStar();
    Promise.resolve(onToggleStar(next))
      .then((ok) => {
        if (!ok) {
          isStarred = !next;
          syncStar();
        }
      })
      .catch(() => {
        isStarred = !next;
        syncStar();
      })
      .finally(() => {
        pending = false;
      });
  });
  return starBtn;
}

/**
 * Active-only amber pill rendered in the top bar exclusively while `viewAsMember === true`.
 * Clicking exits member preview back to owner mode.
 */
export function createMemberBannerPill(onExitMemberPreview: () => void): HTMLButtonElement {
  const btn = el("button", "member-banner-pill");
  btn.type = "button";
  btn.setAttribute("aria-label", "Member preview · Exit");
  btn.title = "Security Rules are enforced for you on this page. Click to return to owner view.";
  const dot = el("span", "member-banner-dot");
  dot.setAttribute("aria-hidden", "true");
  const label = el("span", "member-banner-label");
  appendNodes(label, "Member", el("span", "member-banner-word", " preview"), " · Exit");
  appendNodes(btn, dot, label);
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    onExitMemberPreview();
  });
  return btn;
}

export interface CopyLinkControl {
  button: HTMLButtonElement;
  liveRegion: HTMLSpanElement;
}

export function createCopyLinkControl(
  getHref: () => string = () => location.href,
): CopyLinkControl {
  const button = el("button", "copy-btn");
  button.type = "button";
  const label = el("span", "copy-text", "Copy link");
  const liveRegion = el("span", "sr-only");
  liveRegion.setAttribute("aria-live", "polite");
  liveRegion.setAttribute("aria-atomic", "true");

  let resetTimer: ReturnType<typeof setTimeout> | null = null;

  const renderIdle = () => {
    button.className = "copy-btn";
    button.title = "Copy link to this page";
    button.setAttribute("aria-label", "Copy link to this page");
    label.textContent = "Copy link";
    button.replaceChildren(chromeIcon(CHROME_ICONS.link, 14), label);
  };

  const renderCopied = () => {
    button.className = "copy-btn copied";
    button.title = "Link copied";
    button.setAttribute("aria-label", "Link copied");
    label.textContent = "Copied";
    button.replaceChildren(chromeIcon(CHROME_ICONS.check, 14), label);
  };

  renderIdle();

  button.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const shareUrl = buildShareableSiteUrl(getHref());
    void copyTextToClipboard(shareUrl).then((ok) => {
      if (resetTimer !== null) clearTimeout(resetTimer);
      if (ok) {
        renderCopied();
        liveRegion.textContent = "";
        liveRegion.textContent = "Link copied to clipboard";
      } else {
        liveRegion.textContent = "";
        liveRegion.textContent = "Could not copy link";
      }
      resetTimer = setTimeout(() => {
        resetTimer = null;
        renderIdle();
        liveRegion.textContent = "";
      }, COPY_FEEDBACK_MS);
    });
  });

  return { button, liveRegion };
}
