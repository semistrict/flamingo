/** What a panel shows while it has no page to show. */
export interface Screen {
  title: string;
  text: string;
  /** Shown large, to compare with the one on another page. */
  code?: string;
  actions?: ScreenAction[];
}

export interface ScreenAction {
  label: string;
  quiet?: boolean;
  /** Opens this address in a window of its own (a desktop app may open the system's browser). */
  href?: string;
  /** Runs on a click, before `href` opens. Return `false` to not open it. */
  onClick?: () => boolean | void;
}

const STYLE = `
:host { all: initial; }
.screen {
  position: fixed; inset: 0; box-sizing: border-box; overflow: auto; padding: 20px;
  display: grid; place-content: center; justify-items: center; gap: 10px; text-align: center;
  color: var(--foreground, light-dark(#1f2330, #e7e8ee));
  font: 14px/1.5 var(--font-sans, system-ui, -apple-system, sans-serif);
}
h1, p { margin: 0; max-width: 36ch; text-wrap: balance; }
h1 { font-size: 15px; font-weight: 600; }
p { color: var(--muted-foreground, light-dark(#5d6272, #a4a8b8)); font-size: 13px; overflow-wrap: anywhere; }
.code { font: 600 22px/1.3 var(--font-mono, ui-monospace, monospace); letter-spacing: 0.08em; user-select: all; }
.actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; margin-top: 6px; }
a {
  box-sizing: border-box; cursor: pointer; padding: 6px 14px; border-radius: min(var(--radius, 8px), 10px);
  font-weight: 600; font-size: 13px; text-decoration: none; border: 1px solid transparent;
  background: var(--primary, #e5487f); color: var(--primary-foreground, #fff);
}
a.quiet { background: transparent; color: inherit; border-color: var(--border, light-dark(#c8cbd6, #383b49)); }
a:focus-visible { outline: 2px solid var(--ring, currentColor); outline-offset: 2px; }
`;

let current: HTMLElement | null = null;

export function clearScreen(): void {
  current?.remove();
  current = null;
}

export function showScreen({ title, text, code, actions = [] }: Screen): void {
  clearScreen();
  const host = document.createElement("flamingo-embed-screen");
  const shadow = host.attachShadow({ mode: "open" });
  const box = element("div", "screen");
  box.setAttribute("role", "status");
  box.append(element("h1", "", title), element("p", "", text));
  if (code) box.append(element("div", "code", code));
  if (actions.length > 0) {
    const row = element("div", "actions");
    row.append(...actions.map(actionLink));
    box.append(row);
  }
  shadow.append(element("style", "", STYLE), box);
  document.body.append(host);
  current = host;
}

function actionLink({ label, quiet, href, onClick }: ScreenAction): HTMLAnchorElement {
  const link = element("a", quiet ? "quiet" : "", label);
  // Without an address it is still a link to the keyboard and to screen readers' users: a button.
  if (href) {
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener";
  } else {
    link.role = "button";
    link.tabIndex = 0;
    link.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") link.click();
    });
  }
  link.addEventListener("click", (event) => {
    if (onClick?.() === false) event.preventDefault();
  });
  return link;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
