import type { SiteSelectionActionSpec, SiteVisualActionSpec } from "@flamingo/protocol";
import {
  buildTextQuote,
  collectTextNodes,
  isEditable,
  isOverlayNode,
  MIN_DIAGRAM_HEIGHT,
  MIN_DIAGRAM_WIDTH,
  resolvePoint,
  resolveTextRange,
} from "./anchors.ts";
import { svgIcon } from "./styles.ts";
import type { ActiveVisualTarget, PageBridgeState } from "./types.ts";

export function allVisualActions(
  state: PageBridgeState,
): Array<{ ownerId: string; action: SiteVisualActionSpec }> {
  const out: Array<{ ownerId: string; action: SiteVisualActionSpec }> = [];
  for (const [ownerId, list] of state.visualActionsByOwner.entries()) {
    for (const action of list) out.push({ ownerId, action });
  }
  return out;
}

export function allSelectionActions(
  state: PageBridgeState,
): Array<{ ownerId: string; action: SiteSelectionActionSpec }> {
  const out: Array<{ ownerId: string; action: SiteSelectionActionSpec }> = [];
  for (const [ownerId, list] of state.selectionActionsByOwner.entries()) {
    for (const action of list) out.push({ ownerId, action });
  }
  return out;
}

// Dismiss the fixed toolbar without clearing text the viewer may still want to copy or share.
export function dismissSelectionBar(state: PageBridgeState): void {
  cancelAnimationFrame(state.selectionFrame);
  state.pendingRange = null;
  state.dom.selBar.style.display = "none";
}

export function setActiveVisualTarget(state: PageBridgeState, next: ActiveVisualTarget | null): void {
  if (state.activeVisualTarget && state.activeVisualTarget.el !== next?.el) {
    state.activeVisualTarget.el.removeAttribute("data-flamingo-visual-target");
  }
  state.activeVisualTarget = next;
  if (state.activeVisualTarget) {
    state.activeVisualTarget.el.setAttribute("data-flamingo-visual-target", "1");
    dismissSelectionBar(state);
  }
  renderVisualControl(state);
}

export function renderVisualControl(state: PageBridgeState): void {
  const { visualBar, diagramOutline } = state.dom;
  const actions = allVisualActions(state);
  const targetEl = state.activeVisualTarget?.el ?? state.hoveredDiagram;
  if (actions.length === 0 || !targetEl || !targetEl.isConnected) {
    visualBar.classList.remove("visible");
    diagramOutline.classList.remove("visible");
    return;
  }
  const rect = targetEl.getBoundingClientRect();
  const offscreen =
    rect.width < MIN_DIAGRAM_WIDTH ||
    rect.height < MIN_DIAGRAM_HEIGHT ||
    rect.bottom < 20 ||
    rect.top > window.innerHeight - 20 ||
    rect.right < 20 ||
    rect.left > window.innerWidth - 20;
  if (offscreen) {
    visualBar.classList.remove("visible");
    diagramOutline.classList.remove("visible");
    return;
  }

  const insetRight = Math.min(window.innerWidth - 8, Math.max(88, rect.right - 10));
  const insetBottom = Math.min(window.innerHeight - 8, Math.max(40, rect.bottom - 10));
  visualBar.style.left = `${insetRight}px`;
  visualBar.style.top = `${insetBottom}px`;
  visualBar.replaceChildren();

  if (state.activeVisualTarget) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "visual-btn placing";
    const kbd = document.createElement("span");
    kbd.className = "kbd";
    kbd.textContent = "Esc";
    btn.append(
      svgIcon(state.activeVisualTarget.action.icon ?? "pin", 12),
      document.createTextNode(state.activeVisualTarget.action.placingHint || "Click to place pin"),
      kbd,
    );
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      setActiveVisualTarget(state, null);
    });
    visualBar.append(btn);
    visualBar.classList.add("visible");
    diagramOutline.style.left = `${rect.left}px`;
    diagramOutline.style.top = `${rect.top}px`;
    diagramOutline.style.width = `${rect.width}px`;
    diagramOutline.style.height = `${rect.height}px`;
    diagramOutline.classList.add("visible");
  } else {
    for (const { ownerId, action } of actions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "visual-btn";
      btn.append(svgIcon(action.icon ?? "pin", 12), document.createTextNode(action.label));
      btn.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (state.hoveredDiagram) {
          setActiveVisualTarget(state, { el: state.hoveredDiagram, ownerId, action });
        }
      });
      visualBar.append(btn);
    }
    visualBar.classList.add("visible");
    diagramOutline.classList.remove("visible");
  }
}

export function renderOverlays(state: PageBridgeState): void {
  state.resolvedRanges.clear();
  const detachedByOwner = new Map<string, string[]>();
  const addDetached = (ownerId: string, id: string) => {
    let list = detachedByOwner.get(ownerId);
    if (!list) {
      list = [];
      detachedByOwner.set(ownerId, list);
    }
    list.push(id);
  };

  const baseRanges: Range[] = [];
  const activeRanges: Range[] = [];
  const draftRanges: Range[] = [];

  let needsTextScan = false;
  for (const layer of state.highlightsByOwner.values()) {
    if (layer.items.length > 0 || layer.draft) {
      needsTextScan = true;
      break;
    }
  }
  if (needsTextScan) {
    const nodes = collectTextNodes();
    let fullText = "";
    for (const n of nodes) fullText += n.node.nodeValue ?? "";
    for (const [ownerId, layer] of state.highlightsByOwner.entries()) {
      if (!detachedByOwner.has(ownerId)) detachedByOwner.set(ownerId, []);
      for (const item of layer.items) {
        const r = resolveTextRange(item.anchor, nodes, fullText);
        if (r) {
          state.resolvedRanges.set(`${ownerId}:${item.id}`, { ownerId, itemId: item.id, range: r });
          if (item.variant === "active") activeRanges.push(r);
          else if (item.variant === "draft") draftRanges.push(r);
          else baseRanges.push(r);
        } else {
          addDetached(ownerId, item.id);
        }
      }
      if (layer.draft) {
        const dr = resolveTextRange(layer.draft, nodes, fullText);
        if (dr) draftRanges.push(dr);
      }
    }
  }

  const cssHighlights = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (cssHighlights && HighlightCtor) {
    if (baseRanges.length > 0) cssHighlights.set("flamingo-ext-hl", new HighlightCtor(...baseRanges));
    else cssHighlights.delete("flamingo-ext-hl");
    if (activeRanges.length > 0) cssHighlights.set("flamingo-ext-hl-active", new HighlightCtor(...activeRanges));
    else cssHighlights.delete("flamingo-ext-hl-active");
    if (draftRanges.length > 0) cssHighlights.set("flamingo-ext-hl-draft", new HighlightCtor(...draftRanges));
    else cssHighlights.delete("flamingo-ext-hl-draft");
  }

  const { pinsLayer } = state.dom;
  pinsLayer.replaceChildren();
  for (const [ownerId, layer] of state.markersByOwner.entries()) {
    if (!detachedByOwner.has(ownerId)) detachedByOwner.set(ownerId, []);
    for (const marker of layer.markers) {
      const pos = resolvePoint(marker.anchor);
      if (!pos) {
        addDetached(ownerId, marker.id);
        continue;
      }
      if (pos.x < -32 || pos.y < -32 || pos.x > window.innerWidth + 32 || pos.y > window.innerHeight + 32) {
        continue;
      }
      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = `pin-marker${marker.active ? " active" : ""}${marker.dot ? " has-dot" : ""}`;
      pin.style.left = `${pos.x}px`;
      pin.style.top = `${pos.y}px`;
      pin.style.background = marker.color || "var(--primary, #f472b6)";
      pin.textContent = marker.label;
      if (marker.title) pin.title = marker.title;
      pin.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void state.shellCallbacks?.onMarkerClick(ownerId, marker.id);
      });
      pin.addEventListener("mouseenter", () => void state.shellCallbacks?.onMarkerHover(ownerId, marker.id));
      pin.addEventListener("mouseleave", () => void state.shellCallbacks?.onMarkerHover(ownerId, null));
      pinsLayer.append(pin);
    }
    if (layer.draft) {
      const pos = resolvePoint(layer.draft);
      if (pos) {
        const preview = document.createElement("div");
        preview.className = "pin-marker active";
        preview.style.left = `${pos.x}px`;
        preview.style.top = `${pos.y}px`;
        preview.style.background = "var(--primary, #f472b6)";
        preview.textContent = "+";
        pinsLayer.append(preview);
      }
    }
  }

  renderVisualControl(state);

  for (const [ownerId, list] of detachedByOwner.entries()) {
    const key = [...list].sort().join(",");
    if (state.lastDetachedByOwner.get(ownerId) !== key) {
      state.lastDetachedByOwner.set(ownerId, key);
      void state.shellCallbacks?.onDetachedChange(ownerId, list);
    }
  }
}

export function scheduleRender(state: PageBridgeState): void {
  if (state.raf !== null) return;
  state.raf = requestAnimationFrame(() => {
    state.raf = null;
    renderOverlays(state);
  });
}

export function updateSelectionBar(state: PageBridgeState): void {
  const { selBar } = state.dom;
  dismissSelectionBar(state);
  const actions = allSelectionActions(state);
  if (actions.length === 0 || state.activeVisualTarget) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !sel.toString().trim()) return;
  const range = sel.getRangeAt(0);
  const anc =
    range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;
  if (!anc || isOverlayNode(anc) || isEditable(anc)) return;
  const rect = range.getBoundingClientRect();
  if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= innerHeight) return;
  state.pendingRange = range.cloneRange();
  selBar.replaceChildren();
  for (const { ownerId, action } of actions) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sel-btn";
    btn.append(svgIcon(action.icon ?? "comment", 13), document.createTextNode(action.label));
    btn.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!state.pendingRange) return;
      const anchor = buildTextQuote(state.pendingRange);
      if (!anchor) return;
      const r = state.pendingRange.getBoundingClientRect();
      window.getSelection()?.removeAllRanges();
      dismissSelectionBar(state);
      void state.shellCallbacks?.onSelectionAction(ownerId, {
        actionId: action.id,
        anchor,
        x: r.left,
        y: r.bottom + 10,
      });
    });
    selBar.append(btn);
  }
  selBar.style.display = "inline-flex";
  selBar.style.left = "0";
  const { width, height } = selBar.getBoundingClientRect();
  const above = rect.top - height - 8;
  const top = above >= 8 ? above : rect.bottom + 8;
  if (top + height > innerHeight - 8) return dismissSelectionBar(state);
  const left = rect.left + (rect.width - width) / 2;
  selBar.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, left))}px`;
  selBar.style.top = `${top}px`;
}
