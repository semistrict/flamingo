import type { ViewAction, ViewResult, ViewState } from "@flamingo/protocol";
import { createAriaTree } from "./aria-tree.ts";
import { controlPage } from "./view-control.ts";
import { viewEditor } from "./view-edit.ts";

const privateFields = "input,textarea,select,option,[contenteditable],flamingo-page-bridge";
const selectionLimit = 2048;

function readView(route: string): ViewState {
  const selection = window.getSelection();
  let text = "";
  if (selection && !selection.isCollapsed && selection.rangeCount && !document.activeElement?.closest(privateFields)) {
    const range = selection.getRangeAt(0);
    const ancestor = range.commonAncestorContainer;
    const root = ancestor instanceof Element ? ancestor : ancestor.parentElement;
    if (root && !root.closest(privateFields) && !Array.from(root.querySelectorAll(privateFields)).some((el) => range.intersectsNode(el))) {
      text = selection.toString();
    }
  }

  let heading: string | null = null;
  let distance = Infinity;
  for (const el of document.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6,[role=heading]")) {
    const rect = el.getBoundingClientRect();
    if (!rect.height || rect.top > innerHeight || el.closest(privateFields) || getComputedStyle(el).visibility !== "visible") continue;
    const offset = Math.abs(rect.top);
    if (offset < distance) {
      heading = el.innerText.trim().slice(0, 160);
      distance = offset;
    }
  }
  return {
    route, heading, top: Math.round(window.scrollY), height: innerHeight,
    documentHeight: document.scrollingElement?.scrollHeight ?? innerHeight,
    selection: text.slice(0, selectionLimit) || null, selectionTruncated: text.length > selectionLimit,
  };
}

export function pageView(shadow: ShadowRoot, findText: (quote: string) => Range | null) {
  const tree = createAriaTree({
    shared: true,
    omit: el => !!el.closest(privateFields) || (el instanceof HTMLElement && el.isContentEditable),
  });
  const editor = viewEditor(shadow, privateFields);
  const state = (route: string): ViewState => ({ ...readView(route), editing: editor.target, followingEdits: editor.following });
  let animation: Animation | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearPoint = () => {
    clearTimeout(timer);
    animation?.cancel();
    CSS.highlights?.delete("flamingo-view");
  };

  return {
    clear() {
      clearPoint();
      editor.cancel();
      tree.clear();
    },
    follow: editor.follow,
    async perform(request: ViewAction, route: string): Promise<ViewResult> {
      if (request.action === "click" || request.action === "eval") {
        clearPoint();
        return controlPage(request, tree.resolveRef, () => state(route));
      }
      if (request.action === "read") return { state: state(route) };
      if (request.action === "snapshot") {
        const { yaml } = tree.snapshot();
        const snapshot = yaml.length <= 48000 ? yaml : yaml.slice(0, Math.max(0, yaml.lastIndexOf("\n", 47950))) + "\n- text: [snapshot truncated]";
        return { state: { ...state(route), snapshot } };
      }
      if (request.action === "edit") {
        const error = editor.apply(request.edit, tree.resolveRef);
        if (error) return { error };
        if (request.edit.action === "start") clearPoint();
        return { state: state(route) };
      }
      clearPoint();
      if (request.top !== undefined) {
        window.scrollTo({ top: request.top, behavior: "instant" });
      } else {
        const range = request.text ? findText(request.text) : null;
        let el: Element | null = range?.startContainer.parentElement ?? null;
        if (request.ref) {
          el = tree.resolveRef(request.ref);
          if (!el) return { error: "Unknown or stale element. Take a fresh view snapshot." };
        } else if (request.selector) {
          try {
            el = document.querySelector(request.selector);
          } catch {
            return { error: "Invalid CSS selector." };
          }
        }
        if (!el || el.closest(privateFields) || !(range ?? el).getClientRects().length) {
          return { error: "The target is missing or hidden on this page." };
        }
        el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        if (range && CSS.highlights) {
          const rect = range.getBoundingClientRect();
          window.scrollBy({ top: rect.top + rect.height / 2 - innerHeight / 2, behavior: "instant" });
          CSS.highlights.set("flamingo-view", new Highlight(range));
        } else {
          animation = el.animate([
            { outline: "3px solid var(--warning, #ee7e19)", outlineOffset: "5px" },
            { outline: "3px solid var(--warning, #ee7e19)", outlineOffset: "5px", offset: 0.85 },
            { outline: "3px solid transparent", outlineOffset: "5px" },
          ], 8000);
        }
        timer = setTimeout(clearPoint, 8000);
      }
      return { state: state(route) };
    },
  };
}
