import { useEffect } from "react";
import { useLatest } from "./use-latest.ts";

/** What each key does. `false` or nothing leaves the key alone for now: `{ Enter: selected && open }`. */
export type Shortcuts = Readonly<Record<string, ((event: KeyboardEvent) => void) | false | null | undefined>>;

const TYPING = "input:not([type=checkbox], [type=radio]), textarea, select, [contenteditable], [role=combobox]";
const POPUP = "[role=dialog], [role=alertdialog], [role=menu], [role=listbox]";
const PRESSED = "button, a[href], summary";

/**
 * Keys that work anywhere on the page: `useShortcuts({ c: create, "mod+k": search, Escape: close })`.
 * They are named as in `event.key`, and `mod` is ⌘ or Ctrl. A key goes to the page only when nothing
 * else wants it: not while the viewer types (except `Escape` and `mod`), and not from an open dialog
 * or menu (except `mod`).
 */
export function useShortcuts(shortcuts: Shortcuts): void {
  const latest = useLatest(shortcuts);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const name = nameOf(event);
      const run = Object.entries(latest.current).find(([key]) => key.toLowerCase() === name)?.[1];
      if (!run || isTaken(event)) return;
      event.preventDefault();
      // Flamingo has keys too, such as / for a cursor chat, and listens on the document. The page comes first.
      event.stopPropagation();
      run(event);
    };
    document.body.addEventListener("keydown", onKeyDown);
    return () => document.body.removeEventListener("keydown", onKeyDown);
  }, [latest]);
}

function nameOf({ key, metaKey, ctrlKey }: KeyboardEvent): string {
  return `${metaKey || ctrlKey ? "mod+" : ""}${key}`.toLowerCase();
}

/** Whether the key is for what has the focus. */
function isTaken(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.altKey) return true;
  if (event.metaKey || event.ctrlKey) return false;
  // Within a custom element, too, whose own content `event.target` hides.
  const [target] = event.composedPath();
  const within = (selector: string) => target instanceof Element && target.closest(selector) !== null;
  if (within(POPUP)) return true;
  if (event.key === "Escape") return false;
  return within(TYPING) || ((event.key === "Enter" || event.key === " ") && within(PRESSED));
}
