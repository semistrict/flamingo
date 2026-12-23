import type { SiteAnchor, SitePointAnchor } from "@flamingo/protocol";
import {
  buildCssSelector,
  collectTextNodes,
  describeElement,
  findDiagramElement,
  isOverlayNode,
  resolvePoint,
  resolveTextRange,
} from "./anchors.ts";
import {
  allVisualActions,
  dismissSelectionBar,
  renderVisualControl,
  scheduleRender,
  setActiveVisualTarget,
  updateSelectionBar,
} from "./overlays.ts";
import { pulseAt } from "./styles.ts";
import type { PageBridgeState } from "./types.ts";

export function attachPageBridgeListeners(state: PageBridgeState): void {
  const { visualBar } = state.dom;

  visualBar.addEventListener("mouseenter", () => {
    state.hoveringVisualBar = true;
    if (state.hideHoverTimer) {
      clearTimeout(state.hideHoverTimer);
      state.hideHoverTimer = null;
    }
  });
  visualBar.addEventListener("mouseleave", () => {
    state.hoveringVisualBar = false;
    if (!state.activeVisualTarget) {
      state.hideHoverTimer = setTimeout(() => {
        if (!state.hoveringVisualBar && !state.activeVisualTarget) {
          state.hoveredDiagram = null;
          renderVisualControl(state);
        }
      }, 120);
    }
  });

  document.addEventListener(
    "pointermove",
    (ev) => {
      if (state.activeVisualTarget || state.hoveringVisualBar || allVisualActions(state).length === 0) return;
      const found = findDiagramElement(ev.target);
      if (found) {
        if (state.hideHoverTimer) {
          clearTimeout(state.hideHoverTimer);
          state.hideHoverTimer = null;
        }
        if (state.hoveredDiagram !== found) {
          state.hoveredDiagram = found;
          renderVisualControl(state);
        }
      } else if (state.hoveredDiagram && !state.hideHoverTimer) {
        state.hideHoverTimer = setTimeout(() => {
          state.hideHoverTimer = null;
          if (!state.hoveringVisualBar && !state.activeVisualTarget) {
            state.hoveredDiagram = null;
            renderVisualControl(state);
          }
        }, 140);
      }
    },
    { passive: true },
  );

  const scheduleSelectionBar = () => {
    cancelAnimationFrame(state.selectionFrame);
    state.selectionFrame = requestAnimationFrame(() => updateSelectionBar(state));
  };
  document.addEventListener("mouseup", scheduleSelectionBar);
  document.addEventListener("keyup", (ev) => {
    if (ev.shiftKey || ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "a")) scheduleSelectionBar();
  });
  document.addEventListener("selectionchange", () => {
    if (window.getSelection()?.isCollapsed) dismissSelectionBar(state);
  });
  window.addEventListener("scroll", () => dismissSelectionBar(state), { capture: true, passive: true });
  window.addEventListener("resize", () => dismissSelectionBar(state));

  document.addEventListener(
    "click",
    (ev) => {
      const path = ev.composedPath ? ev.composedPath() : [ev.target];
      if (path.some((n) => isOverlayNode(n))) return;

      if (state.activeVisualTarget) {
        ev.preventDefault();
        ev.stopPropagation();
        const { el, ownerId, action } = state.activeVisualTarget;
        const rect = el.getBoundingClientRect();
        const inside =
          ev.clientX >= rect.left &&
          ev.clientX <= rect.right &&
          ev.clientY >= rect.top &&
          ev.clientY <= rect.bottom;
        if (!inside) {
          setActiveVisualTarget(state, null);
          return;
        }
        const xRatio = rect.width > 0 ? Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)) : 0.5;
        const yRatio = rect.height > 0 ? Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height)) : 0.5;
        const anchor: SitePointAnchor = {
          type: "point",
          selector: buildCssSelector(el),
          xRatio: Number(xRatio.toFixed(4)),
          yRatio: Number(yRatio.toFixed(4)),
          tagName: el.tagName.toLowerCase(),
          label: describeElement(el),
        };
        setActiveVisualTarget(state, null);
        void state.shellCallbacks?.onVisualAction(ownerId, {
          actionId: action.id,
          anchor,
          x: ev.clientX + 16,
          y: ev.clientY + 12,
        });
        return;
      }

      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      for (const { ownerId, itemId, range } of state.resolvedRanges.values()) {
        const rects = range.getClientRects();
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i]!;
          if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) {
            void state.shellCallbacks?.onHighlightClick(ownerId, itemId);
            return;
          }
        }
      }
    },
    true,
  );

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      dismissSelectionBar(state);
      if (state.activeVisualTarget) setActiveVisualTarget(state, null);
    }
  });

  window.addEventListener("scroll", () => scheduleRender(state), { passive: true });
  window.addEventListener("resize", () => scheduleRender(state), { passive: true });

  let mutTimer: ReturnType<typeof setTimeout> | null = null;
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (!isOverlayNode(m.target)) {
        if (mutTimer) clearTimeout(mutTimer);
        mutTimer = setTimeout(() => {
          scheduleRender(state);
          state.onDomMutated?.();
        }, 140);
        break;
      }
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
}

export function scrollToAnchor(
  state: PageBridgeState,
  anchor: SiteAnchor,
  opts?: { pulse?: boolean; itemId?: string },
): void {
  const shouldPulse = opts?.pulse !== false;
  if (anchor.type === "text") {
    let r: Range | null = null;
    if (opts?.itemId) {
      for (const entry of state.resolvedRanges.values()) {
        if (entry.itemId === opts.itemId) {
          r = entry.range;
          break;
        }
      }
    }
    if (!r) {
      const nodes = collectTextNodes();
      let fullText = "";
      for (const n of nodes) fullText += n.node.nodeValue ?? "";
      r = resolveTextRange(anchor, nodes, fullText);
    }
    if (r) {
      const rect = r.getBoundingClientRect();
      const el =
        r.startContainer instanceof Element ? r.startContainer : r.startContainer.parentElement;
      if (rect.height > 0 && document.scrollingElement && document.scrollingElement.scrollHeight > window.innerHeight) {
        const targetTop = Math.max(0, window.scrollY + rect.top + rect.height / 2 - window.innerHeight / 2);
        window.scrollTo({ top: targetTop, behavior: "smooth" });
      } else {
        el?.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      if (shouldPulse) {
        setTimeout(() => {
          const updated = r!.getBoundingClientRect();
          if (updated.width > 0 || updated.height > 0) {
            pulseAt(state.dom.shadow, updated.left + updated.width / 2, updated.top + updated.height / 2);
          }
        }, 260);
      }
    }
  } else if (anchor.type === "point") {
    const pos = resolvePoint(anchor);
    if (pos) {
      pos.el.scrollIntoView({ behavior: "smooth", block: "center" });
      if (shouldPulse) {
        setTimeout(() => {
          const updated = resolvePoint(anchor);
          if (updated) pulseAt(state.dom.shadow, updated.x, updated.y);
        }, 260);
      }
    }
  } else {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
}
