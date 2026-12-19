import type { PresenceViewer, ThemeAppearance } from "@flamingo/protocol";

const PALETTE = ["#f472b6", "#38bdf8", "#34d399", "#fbbf24", "#a78bfa", "#fb7185", "#2dd4bf", "#818cf8"];

function colorForId(id: string | null): string {
  let h = 2166136261;
  const s = String(id || "guest");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return PALETTE[Math.abs(h) % PALETTE.length]!;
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

export function avatar(viewer: PresenceViewer): HTMLSpanElement {
  const av = el("span", "avatar", viewer.initials || "?");
  av.style.background = colorForId(viewer.id);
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

export function renderThemeButton(themeBtn: HTMLButtonElement | null, mode: ThemeAppearance): void {
  if (!themeBtn) return;
  const icon = mode === "light" ? "☀" : mode === "dark" ? "☾" : "◐";
  const text = mode === "light" ? "Light" : mode === "dark" ? "Dark" : "Auto";
  themeBtn.replaceChildren(icon, el("span", "theme-text", text));
  themeBtn.title = `Theme: ${text} (click to switch)`;
  themeBtn.setAttribute("aria-label", `Switch theme (current: ${text})`);
}

export function createMemberButton(
  viewAsMember: boolean,
  onToggleViewAsMember: () => void,
): HTMLButtonElement {
  const memberBtn = el("button", viewAsMember ? "member-btn active" : "member-btn");
  memberBtn.type = "button";
  const prefix = viewAsMember ? "Viewing as " : "View as ";
  memberBtn.setAttribute("aria-label", prefix + "member");
  memberBtn.append(el("span", "member-prefix", prefix), "member");
  memberBtn.title = viewAsMember
    ? "Security Rules are enforced for you on this page (click to return to owner bypass)"
    : "Enforce Security Rules for you on this page instead of bypassing as owner";
  memberBtn.setAttribute("aria-pressed", viewAsMember ? "true" : "false");
  memberBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    onToggleViewAsMember();
  });
  return memberBtn;
}
