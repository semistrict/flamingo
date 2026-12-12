import type { ViewAction, ViewResult, ViewState } from "@flamingo/protocol";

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

export function pageView(findText: (quote: string) => Range | null) {
  let animation: Animation | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(timer);
    animation?.cancel();
    CSS.highlights?.delete("flamingo-view");
  };

  return {
    clear,
    perform(request: ViewAction, route: string): ViewResult {
      if (request.action === "read") return { state: readView(route) };
      clear();
      if (request.top !== undefined) {
        window.scrollTo({ top: request.top, behavior: "instant" });
      } else {
        const range = request.text ? findText(request.text) : null;
        let el: Element | null = range?.startContainer.parentElement ?? null;
        if (request.selector) {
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
        timer = setTimeout(clear, 8000);
      }
      return { state: readView(route) };
    },
  };
}
