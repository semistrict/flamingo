import type { ViewEdit } from "@flamingo/protocol";

const nonText = "html, body, script, style, noscript, template, iframe, object, embed, svg, canvas, img, video, audio, a, button, [role=button], [role=link]";
const motion = () => !matchMedia("(prefers-reduced-motion: reduce)").matches;

// Keep the indicator in the bridge's shadow root. The page's styles, layout and event targets stay intact.
const editStyle = `
  .view-edit {
    position: fixed; pointer-events: none; box-sizing: border-box;
    border-radius: var(--radius, 8px); border: 1.5px solid var(--primary, #ef5890);
    background: color-mix(in oklch, var(--primary, #ef5890) 7%, transparent);
    box-shadow: 0 0 16px color-mix(in oklch, var(--primary, #ef5890) 18%, transparent);
  }
  .view-edit::before {
    content: ""; position: absolute; inset: 0; border-radius: inherit;
    background: linear-gradient(110deg, transparent 37%, color-mix(in oklch, var(--primary, #ef5890) 26%, transparent) 48%,
      color-mix(in oklch, var(--foreground, white) 20%, transparent) 51%, transparent 62%) 100% 0 / 300% 100%;
    animation: edit-sweep 1.8s ease-in-out infinite;
  }
  @keyframes edit-sweep { to { background-position: 0 0; } }
  @media (prefers-reduced-motion: reduce) { .view-edit::before { animation: none; } }
`;

type Edit = {
  element: HTMLElement;
  target: string;
  original: Node[];
  node?: Text;
  text: string;
  rendered: string;
  pending?: { start: number; pieces: string[] };
};

export function viewEditor(shadow: ShadowRoot, privateFields: string) {
  const style = document.createElement("style");
  style.textContent = editStyle;
  shadow.append(style);
  const shimmer = document.createElement("div");
  shimmer.className = "view-edit";
  shimmer.setAttribute("aria-hidden", "true");
  let edit: Edit | undefined;
  let frame = 0;
  let following = true;

  function reveal(el: Element) {
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: motion() ? "smooth" : "instant" });
  }

  function ownsText(current: Edit) {
    return current.element.childNodes.length === 1 && current.element.firstChild === current.node &&
      current.node?.data === current.rendered;
  }

  function end(cancel: boolean): undefined {
    cancelAnimationFrame(frame);
    shimmer.remove();
    const current = edit;
    edit = undefined;
    if (!current?.node || !ownsText(current)) return;
    if (cancel) current.element.replaceChildren(...current.original);
    else if (current.pending) current.node.data = current.text;
  }

  function paint(now: number) {
    if (!edit) return;
    const { element, node, pending } = edit;
    if (!element.isConnected || (node && !ownsText(edit))) return end(true);
    if (node && pending) {
      const duration = Math.min(2000, pending.pieces.length * 32);
      const count = Math.min(pending.pieces.length, Math.ceil((now - pending.start) / duration * pending.pieces.length));
      const text = pending.pieces.slice(0, count).join("");
      if (text !== node.data) node.data = edit.rendered = text;
      if (count === pending.pieces.length) edit.pending = undefined;
    }
    const rect = element.getBoundingClientRect();
    shimmer.hidden = !rect.width || !rect.height || rect.bottom < 0 || rect.top > innerHeight;
    const bounds = `left:${rect.left - 5}px;top:${rect.top - 4}px;width:${rect.width + 10}px;height:${rect.height + 8}px`;
    if (shimmer.getAttribute("style") !== bounds) shimmer.setAttribute("style", bounds);
    frame = requestAnimationFrame(paint);
  }

  const forbidden = privateFields + "," + nonText;
  function allowed(el: Element): el is HTMLElement {
    return el instanceof HTMLElement && !el.closest(privateFields) &&
      !el.matches(nonText) && !el.closest("button,a,[role=button],[role=link]") && !el.querySelector(forbidden) &&
      !el.isContentEditable && !el.shadowRoot && el.isConnected && !el.closest("[hidden],[aria-hidden=true]") &&
      getComputedStyle(el).visibility === "visible";
  }

  return {
    get target() { return edit?.target ?? null; },
    get following() { return following; },
    follow(enabled: boolean) {
      following = enabled;
      if (enabled && edit) reveal(edit.element);
    },
    cancel() { end(true); },
    apply(change: ViewEdit, resolve: (ref: string) => Element | null): string | undefined {
      if (change.action === "start") {
        if (edit) return "Finish or cancel the current edit first.";
        let element: Element | null;
        if ("ref" in change) {
          element = resolve(change.ref);
          if (!element) return "Unknown or stale element. Take a fresh view snapshot.";
        } else {
          try {
            const matches = document.querySelectorAll(change.selector);
            if (matches.length !== 1) return "Choose a selector matching exactly one element.";
            element = matches[0]!;
          } catch { return "Invalid CSS selector."; }
        }
        if (!allowed(element) || !element.getClientRects().length) return "Choose a visible, non-interactive text element.";
        edit = {
          element, target: "ref" in change ? change.ref : change.selector,
          original: [...element.childNodes], text: "", rendered: "",
        };
        shadow.append(shimmer);
        if (following) reveal(element);
        paint(performance.now());
        return;
      }
      if (!edit) return "Start an edit on this view first.";
      if (change.action === "cancel") return end(true);
      const { element } = edit;
      const original = edit.original;
      const unchanged = edit.node ? ownsText(edit) : element.childNodes.length === original.length &&
        original.every((child, i) => element.childNodes[i] === child);
      if (!allowed(element) || !unchanged) {
        end(true);
        return "The element changed. Take a fresh view snapshot and start again.";
      }
      if (change.action === "finish") return end(false);
      if (change.action !== "set" && change.action !== "append") return "Unknown edit action.";
      const text = change.action === "set" ? change.text : edit.text + change.text;
      if (text.length > 32768) return "A text preview can contain at most 32768 characters.";
      edit.text = text;
      if (!edit.node) {
        edit.node = document.createTextNode("");
        element.replaceChildren(edit.node);
      }
      if (change.action === "set" && change.stream && text && motion()) {
        edit.pending = { start: performance.now(), pieces: Array.from(text) };
        edit.node.data = edit.rendered = "";
      } else {
        edit.pending = undefined;
        edit.node.data = edit.rendered = text;
      }
      return;
    },
  };
}
