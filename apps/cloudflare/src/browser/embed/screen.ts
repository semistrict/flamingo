/** What a panel shows while it has no page to show, or must not show the one it has. */
export interface Screen {
  title: string;
  text: string;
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
`;

let current: HTMLElement | null = null;

export function clearScreen(): void {
  current?.remove();
  current = null;
}

export function showScreen({ title, text }: Screen): void {
  clearScreen();
  const host = document.createElement("flamingo-embed-screen");
  const shadow = host.attachShadow({ mode: "open" });
  const box = element("div", "screen");
  box.setAttribute("role", "status");
  box.append(element("h1", "", title), element("p", "", text));
  shadow.append(element("style", "", STYLE), box);
  document.body.append(host);
  current = host;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
