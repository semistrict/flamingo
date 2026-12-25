import { createContext, html, useContext } from "/npm/htm@3.1.1/preact/standalone/+esm";
import { toFlamingoError } from "/__flamingo/client.js";
import { flToast } from "/__flamingo/ui.js";

/**
 * What every part of the page works with:
 * `db` (reads, live), `board` (env.BOARD as whoever you act as: every write), `me`, `people`,
 * `channels`, `nameOf(channelId)`, `inbox`, `route` and `go(changes)`, `claims` (tasks held here).
 */
export const BoardContext = createContext(null);
export const useBoard = () => useContext(BoardContext);

/** Run a write; what it changes comes back through the live queries. Whether it worked. */
export async function act(write) {
  try {
    await write();
    return true;
  } catch (err) {
    // The binding's refusals read "code: what is wrong".
    flToast({ title: toFlamingoError(err).message.replace(/^(Error: )?[a-z_]+: /, ""), variant: "error" });
    return false;
  }
}

const PATHS = {
  close: "M6 6l12 12M18 6L6 18",
  plus: "M12 5v14M5 12h14",
  filter: "M4 7h16M7 12h10M10 17h4",
  attach: "M20 11l-8.5 8.5a5 5 0 0 1-7-7L13 4a3.3 3.3 0 0 1 4.700 4.700L9.200 17.200a1.700 1.700 0 0 1-2.400-2.400L14.500 7",
  label: "M4 4h8l8 8-8 8-8-8zM8 8h.01",
  task: "M4 6l1.500 1.500L8 5M4 16l1.500 1.500L8 15M11 6h9M11 17h9",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2",
  react: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9 10h.01M15 10h.01M8.500 14.500a4.500 4.500 0 0 0 7 0",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  menu: "M4 7h16M4 12h16M4 17h16",
};

export function Icon({ name }) {
  return html`<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.700" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d=${PATHS[name]} /></svg>`;
}

export function IconButton({ icon, label, pressed, onClick, ...rest }) {
  return html`<button type="button" class="icon" title=${label} aria-label=${label} aria-pressed=${pressed === undefined ? undefined : String(pressed)} onClick=${onClick} ...${rest}><${Icon} name=${icon} /></button>`;
}

export function Avatar({ name }) {
  return html`<span class="avatar" aria-hidden="true">${(name[0] ?? "?").toUpperCase()}</span>`;
}
