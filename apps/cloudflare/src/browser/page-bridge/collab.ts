import type {
  CollabPageConfig,
  CollabPeerOverlay,
  CollabPointer,
  CollabReactionBurst,
  CollabSelection,
  CollabViewport,
  PresenceAgentInfo,
} from "@flamingo/protocol";
import {
  buildCssSelector,
  buildTextQuote,
  collectTextNodes,
  describeElement,
  isEditable,
  isOverlayNode,
  resolveTextRange,
} from "./anchors.ts";
import type { PageBridgeState } from "./types.ts";

const SVG_NS = "http://www.w3.org/2000/svg";
const POINTER_THROTTLE_MS = 33;
const VIEWPORT_THROTTLE_MS = 66;
const CHAT_THROTTLE_MS = 90;
const CHAT_PIN_TTL_MS = 5_000;
const CURSOR_DIM_MS = 6_000;
const CURSOR_HIDE_MS = 12_000;
const MAX_SELECTION_RECTS_PER_PEER = 24;
const FOLLOW_SCROLL_GUARD_MS = 480;

export const COLLAB_REACTION_EMOJIS = ["👍", "🔥", "🎉", "❤️", "👀", "👏"] as const;

const COLLAB_CSS = `
  .collab-root {
    position: fixed;
    inset: 0;
    pointer-events: none;
    overflow: hidden;
  }
  .collab-selections,
  .collab-cursors,
  .collab-reactions {
    position: fixed;
    inset: 0;
    pointer-events: none;
  }
  .collab-cursor {
    position: fixed;
    top: 0;
    left: 0;
    pointer-events: none;
    will-change: transform, opacity;
    transition: opacity 240ms ease;
    z-index: 30;
  }
  .collab-cursor-arrow {
    display: block;
    filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.28));
  }
  .collab-cursor-stack {
    position: absolute;
    left: 14px;
    top: 15px;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
  }
  .collab-cursor-label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.35;
    color: #0b0c14;
    white-space: nowrap;
    max-width: 164px;
    overflow: hidden;
    text-overflow: ellipsis;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.24), 0 0 0 1px rgba(255, 255, 255, 0.22);
  }
  .collab-cursor-label.is-agent {
    background: #11131f !important;
    color: #f8fafc;
    border: 1.5px solid var(--peer-color, #38bdf8);
    padding: 2px 8px 2px 4px;
    gap: 5px;
    max-width: 268px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.34);
  }
  .collab-agent-chip {
    display: inline-flex;
    align-items: center;
    padding: 1px 5px;
    border-radius: 999px;
    font-size: 9px;
    font-weight: 800;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    background: var(--peer-color, #38bdf8);
    color: #0b0c14;
    flex-shrink: 0;
  }
  .collab-agent-name {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .collab-agent-by {
    font-weight: 500;
    color: rgba(248, 250, 252, 0.74);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .collab-cursor-chat {
    display: none;
    padding: 5px 10px;
    border-radius: 4px 12px 12px 12px;
    font-size: 12px;
    font-weight: 500;
    line-height: 1.35;
    color: #0b0c14;
    width: max-content;
    max-width: 240px;
    overflow-wrap: break-word;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.26), 0 0 0 1px rgba(255, 255, 255, 0.22);
  }
  .collab-cursor-chat.is-agent {
    background: #11131f !important;
    color: #f8fafc;
    border: 1.5px solid var(--peer-color, #38bdf8);
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.34);
  }
  .collab-cursor-chat.visible {
    display: block;
  }
  .collab-cursor-chat.typing::after {
    content: "";
    display: inline-block;
    width: 1.5px;
    height: 11px;
    margin-left: 2px;
    vertical-align: -1px;
    background: currentColor;
    opacity: 0.7;
    animation: collab-caret 850ms steps(2) infinite;
  }
  @keyframes collab-caret {
    0%, 100% { opacity: 0.8; }
    50% { opacity: 0; }
  }
  .collab-click-ring {
    position: fixed;
    pointer-events: none;
    width: 24px;
    height: 24px;
    border-radius: 999px;
    border: 2px solid var(--peer-color, #38bdf8);
    animation: collab-click-ripple 440ms cubic-bezier(0.2, 0.8, 0.2, 1) forwards;
    z-index: 29;
  }
  @keyframes collab-click-ripple {
    0% { transform: translate(-50%, -50%) scale(0.35); opacity: 0.9; }
    100% { transform: translate(-50%, -50%) scale(1.7); opacity: 0; }
  }
  .collab-sel-rect {
    position: fixed;
    pointer-events: none;
    border-radius: 3px;
    background: color-mix(in oklab, var(--peer-color, #38bdf8) 24%, transparent);
    z-index: 15;
  }
  .collab-sel-tag {
    position: fixed;
    pointer-events: none;
    transform: translateY(-100%);
    padding: 1px 6px;
    border-radius: 5px 5px 5px 0;
    font-size: 10px;
    font-weight: 700;
    line-height: 1.4;
    color: #0b0c14;
    background: var(--peer-color, #38bdf8);
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.2);
    white-space: nowrap;
    max-width: 140px;
    overflow: hidden;
    text-overflow: ellipsis;
    z-index: 16;
  }
  .collab-sel-tag.is-agent {
    background: #11131f;
    color: #f8fafc;
    border: 1.5px solid var(--peer-color, #38bdf8);
    max-width: 240px;
  }
  .collab-focus-ring {
    position: fixed;
    pointer-events: none;
    border-radius: 6px;
    border: 2px solid var(--peer-color, #38bdf8);
    box-shadow: 0 0 0 2px color-mix(in oklab, var(--peer-color, #38bdf8) 18%, transparent);
    z-index: 15;
  }
  .collab-reaction {
    position: fixed;
    pointer-events: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    transform: translate(-50%, -50%);
    animation: collab-reaction-float 1400ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
    z-index: 35;
  }
  .collab-reaction-emoji {
    font-size: 24px;
    line-height: 1;
    filter: drop-shadow(0 3px 8px rgba(0, 0, 0, 0.28));
  }
  .collab-reaction-name {
    padding: 2px 6px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 700;
    line-height: 1.25;
    color: #0b0c14;
    background: var(--peer-color, #38bdf8);
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.22);
    white-space: nowrap;
  }
  .collab-reaction-name.is-agent {
    background: #11131f;
    color: #f8fafc;
    border: 1.5px solid var(--peer-color, #38bdf8);
  }
  @keyframes collab-reaction-float {
    0% { transform: translate(-50%, -20%) scale(0.5); opacity: 0; }
    14% { transform: translate(-50%, -60%) scale(1.12); opacity: 1; }
    26% { transform: translate(calc(-50% + var(--drift, 0px)), -72%) scale(1); opacity: 1; }
    100% { transform: translate(calc(-50% + var(--drift, 0px)), -124px) scale(0.92); opacity: 0; }
  }
  .collab-chat-composer {
    position: fixed;
    pointer-events: auto;
    display: none;
    align-items: center;
    gap: 6px;
    padding: 5px 8px 5px 10px;
    border-radius: 6px 16px 16px 16px;
    background: var(--self-color, #38bdf8);
    color: #0b0c14;
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.3), 0 0 0 1.5px rgba(255, 255, 255, 0.28);
    z-index: 45;
  }
  .collab-chat-composer.open {
    display: inline-flex;
  }
  .collab-chat-input {
    all: unset;
    width: 196px;
    max-width: calc(100vw - 64px);
    font-family: inherit;
    font-size: 12.5px;
    font-weight: 500;
    line-height: 1.35;
    color: #0b0c14;
    caret-color: #0b0c14;
  }
  .collab-chat-input::placeholder {
    color: rgba(11, 12, 20, 0.56);
  }
  .collab-chat-hint {
    font-size: 10px;
    font-weight: 700;
    padding: 2px 5px;
    border-radius: 5px;
    background: rgba(11, 12, 20, 0.14);
    color: rgba(11, 12, 20, 0.78);
    white-space: nowrap;
    user-select: none;
  }
  .collab-reaction-picker {
    position: fixed;
    pointer-events: auto;
    display: none;
    align-items: center;
    gap: 3px;
    padding: 4px;
    border-radius: 999px;
    background: var(--popover, #141624);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.16));
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.34);
    z-index: 45;
  }
  .collab-reaction-picker.open {
    display: inline-flex;
  }
  .collab-reaction-btn {
    all: unset;
    width: 30px;
    height: 30px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 16px;
    cursor: pointer;
    transition: transform 110ms ease, background 110ms ease;
  }
  .collab-reaction-btn:hover,
  .collab-reaction-btn:focus-visible {
    background: color-mix(in oklab, var(--foreground, #ffffff) 12%, transparent);
    transform: scale(1.18);
    outline: none;
  }
  .collab-follow-border {
    position: fixed;
    inset: 0;
    pointer-events: none;
    display: none;
    box-shadow: inset 0 0 0 2.5px var(--follow-color, #38bdf8);
    z-index: 40;
  }
  .collab-follow-border.active {
    display: block;
  }
  .collab-follow-pill {
    position: fixed;
    top: 10px;
    left: 50%;
    transform: translateX(-50%);
    pointer-events: auto;
    display: none;
    align-items: center;
    gap: 8px;
    padding: 5px 7px 5px 12px;
    border-radius: 999px;
    background: var(--popover, #141624);
    color: var(--popover-foreground, #f4f4f8);
    border: 1.5px solid var(--follow-color, #38bdf8);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.32);
    font-size: 12px;
    font-weight: 500;
    z-index: 41;
  }
  .collab-follow-pill.active {
    display: inline-flex;
  }
  .collab-follow-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--follow-color, #38bdf8);
    flex-shrink: 0;
  }
  .collab-follow-stop {
    all: unset;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    background: color-mix(in oklab, var(--foreground, #ffffff) 10%, transparent);
    color: var(--popover-foreground, #f4f4f8);
    transition: background 110ms ease;
  }
  .collab-follow-stop:hover {
    background: color-mix(in oklab, var(--foreground, #ffffff) 18%, transparent);
  }
  @media (prefers-reduced-motion: reduce) {
    .collab-cursor,
    .collab-click-ring,
    .collab-reaction,
    .collab-reaction-btn {
      animation: none;
      transition: none;
    }
  }
`;

interface AnimatedCursor {
  el: HTMLDivElement;
  arrowPath: SVGPathElement;
  labelEl: HTMLSpanElement;
  chatEl: HTMLDivElement;
  currentX: number;
  currentY: number;
  targetX: number;
  targetY: number;
  initialized: boolean;
  lastPressed: boolean;
  peer: CollabPeerOverlay;
}

export interface PageBridgeCollabController {
  setConfig(config: CollabPageConfig): void;
  setPeers(peers: CollabPeerOverlay[]): void;
  showReaction(reaction: CollabReactionBurst): void;
  followViewport(viewport: CollabViewport): void;
  openChat(): void;
  openReactions(): void;
  scheduleSelectionRender(): void;
}

function createPointerSvg(): { svg: SVGSVGElement; path: SVGPathElement } {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "collab-cursor-arrow");
  svg.setAttribute("viewBox", "0 0 18 20");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "20");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M2 2.2 15.8 9.7 9.5 11.4 6.5 17.4 2 2.2Z");
  path.setAttribute("stroke", "#ffffff");
  path.setAttribute("stroke-width", "1.6");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  return { svg, path };
}

function shortController(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "Unknown";
  if (trimmed.includes("@") && !trimmed.includes(" ")) return trimmed.slice(0, 24);
  return (trimmed.split(/\s+/)[0] ?? trimmed).slice(0, 24);
}

function formatAgentByShort(agent: PresenceAgentInfo): string {
  const controller = agent.controlledBy?.name?.trim();
  return controller ? `by ${shortController(controller)}` : "Autonomous";
}

function formatAgentByFull(agent: PresenceAgentInfo): string {
  const controller = agent.controlledBy?.name?.trim();
  return controller ? `Controlled by ${controller}` : "Autonomous agent";
}

function formatPeerInlineTag(name: string, agent?: PresenceAgentInfo | null): string {
  if (!agent) return name;
  return `AGENT · ${name} (${formatAgentByShort(agent)})`;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof Element)) return false;
  if (isEditable(target)) return true;
  if (target.tagName === "SELECT") return true;
  if (target.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']")) return true;
  return false;
}

function viewportCoordsForPointer(pointer: CollabPointer): { x: number; y: number } {
  const docEl = document.documentElement;
  const hasHorizScroll = docEl && docEl.scrollWidth > window.innerWidth + 4;
  const x = hasHorizScroll ? pointer.x - window.scrollX : pointer.rx * window.innerWidth;
  const y = pointer.y - window.scrollY;
  return { x, y };
}

function captureViewport(): CollabViewport {
  const docEl = document.documentElement;
  const maxScrollY = Math.max(0, (docEl?.scrollHeight ?? 0) - window.innerHeight);
  const scrollRatioY = maxScrollY > 0 ? Math.max(0, Math.min(1, window.scrollY / maxScrollY)) : 0;
  return {
    scrollX: Math.round(window.scrollX),
    scrollY: Math.round(window.scrollY),
    scrollRatioY: Number(scrollRatioY.toFixed(4)),
    vw: Math.round(window.innerWidth),
    vh: Math.round(window.innerHeight),
  };
}

export function createPageBridgeCollab(state: PageBridgeState): PageBridgeCollabController {
  const styleEl = document.createElement("style");
  styleEl.textContent = COLLAB_CSS;
  state.dom.shadow.append(styleEl);

  const root = document.createElement("div");
  root.className = "collab-root";

  const selectionsLayer = document.createElement("div");
  selectionsLayer.className = "collab-selections";
  const cursorsLayer = document.createElement("div");
  cursorsLayer.className = "collab-cursors";
  const reactionsLayer = document.createElement("div");
  reactionsLayer.className = "collab-reactions";

  const followBorder = document.createElement("div");
  followBorder.className = "collab-follow-border";
  const followPill = document.createElement("div");
  followPill.className = "collab-follow-pill";
  followPill.setAttribute("role", "status");
  followPill.setAttribute("aria-live", "polite");
  const followDot = document.createElement("span");
  followDot.className = "collab-follow-dot";
  const followText = document.createElement("span");
  const followStopBtn = document.createElement("button");
  followStopBtn.type = "button";
  followStopBtn.className = "collab-follow-stop";
  followStopBtn.textContent = "Stop";
  followPill.append(followDot, followText, followStopBtn);

  const chatComposer = document.createElement("div");
  chatComposer.className = "collab-chat-composer";
  const chatInput = document.createElement("input");
  chatInput.type = "text";
  chatInput.className = "collab-chat-input";
  chatInput.maxLength = 120;
  chatInput.placeholder = "Say something…";
  chatInput.setAttribute("aria-label", "Cursor chat message");
  const chatHint = document.createElement("span");
  chatHint.className = "collab-chat-hint";
  chatHint.textContent = "Esc";
  chatComposer.append(chatInput, chatHint);

  const reactionPicker = document.createElement("div");
  reactionPicker.className = "collab-reaction-picker";
  reactionPicker.setAttribute("role", "toolbar");
  reactionPicker.setAttribute("aria-label", "Quick reactions");

  root.append(
    selectionsLayer,
    cursorsLayer,
    reactionsLayer,
    followBorder,
    followPill,
    chatComposer,
    reactionPicker,
  );
  state.dom.collabLayer.append(root);

  let config: CollabPageConfig = {
    enabled: false,
    broadcasting: false,
    showOverlays: true,
    selfColor: "#38bdf8",
    selfName: "You",
    following: null,
  };

  let peers: CollabPeerOverlay[] = [];
  const cursors = new Map<string, AnimatedCursor>();
  let animRaf: number | null = null;
  let lastAnimTime = 0;
  let selectionRenderRaf: number | null = null;

  let lastClientX = Math.round(window.innerWidth / 2);
  let lastClientY = Math.round(window.innerHeight / 2);
  let hasLocalPointer = false;
  let pointerPressed = false;
  let lastPointerSentAt = 0;
  let pendingPointer: CollabPointer | null | undefined = undefined;
  let pointerTimer: ReturnType<typeof setTimeout> | null = null;

  let lastViewportSentAt = 0;
  let viewportTimer: ReturnType<typeof setTimeout> | null = null;
  let ignoreFollowCancelUntil = 0;

  let selectionTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSelectionKey = "";

  let chatOpen = false;
  let chatThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  let chatPinTimer: ReturnType<typeof setTimeout> | null = null;
  let lastChatSentAt = 0;
  let reactionPickerOpen = false;

  const positionFloatingNearPointer = (el: HTMLElement, widthHint: number, heightHint: number) => {
    const baseX = hasLocalPointer ? lastClientX + 14 : Math.round((window.innerWidth - widthHint) / 2);
    const baseY = hasLocalPointer ? lastClientY + 14 : Math.max(48, Math.round(window.innerHeight * 0.72));
    const left = Math.max(12, Math.min(window.innerWidth - widthHint - 12, baseX));
    const top = Math.max(12, Math.min(window.innerHeight - heightHint - 12, baseY));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  };

  const spawnClickRing = (x: number, y: number, color: string) => {
    if (prefersReducedMotion()) return;
    const ring = document.createElement("div");
    ring.className = "collab-click-ring";
    ring.style.left = `${x}px`;
    ring.style.top = `${y}px`;
    ring.style.setProperty("--peer-color", color);
    cursorsLayer.append(ring);
    setTimeout(() => ring.remove(), 480);
  };

  const flushPointer = () => {
    if (pointerTimer !== null) {
      clearTimeout(pointerTimer);
      pointerTimer = null;
    }
    if (pendingPointer === undefined) return;
    const payload = pendingPointer;
    pendingPointer = undefined;
    lastPointerSentAt = Date.now();
    void state.shellCallbacks?.onCollabPointer(payload);
  };

  const queuePointer = (pointer: CollabPointer | null, immediate = false) => {
    if (!config.enabled || (!config.broadcasting && !chatOpen)) return;
    pendingPointer = pointer;
    const elapsed = Date.now() - lastPointerSentAt;
    if (immediate || (elapsed >= POINTER_THROTTLE_MS && pointerTimer === null)) {
      flushPointer();
    } else if (pointerTimer === null) {
      pointerTimer = setTimeout(flushPointer, Math.max(1, POINTER_THROTTLE_MS - elapsed));
    }
  };

  const buildLocalPointer = (clientX: number, clientY: number, pressed: boolean): CollabPointer => ({
    x: Math.round(clientX + window.scrollX),
    y: Math.round(clientY + window.scrollY),
    rx: Number(Math.max(0, Math.min(1, clientX / Math.max(1, window.innerWidth))).toFixed(4)),
    ry: Number(Math.max(0, Math.min(1, clientY / Math.max(1, window.innerHeight))).toFixed(4)),
    ...(pressed ? { pressed: true } : {}),
  });

  const flushViewport = () => {
    if (viewportTimer !== null) {
      clearTimeout(viewportTimer);
      viewportTimer = null;
    }
    if (!config.enabled || !config.broadcasting) return;
    lastViewportSentAt = Date.now();
    void state.shellCallbacks?.onCollabViewport(captureViewport());
  };

  const queueViewport = () => {
    if (!config.enabled || !config.broadcasting) return;
    const elapsed = Date.now() - lastViewportSentAt;
    if (elapsed >= VIEWPORT_THROTTLE_MS && viewportTimer === null) {
      flushViewport();
    } else if (viewportTimer === null) {
      viewportTimer = setTimeout(flushViewport, Math.max(1, VIEWPORT_THROTTLE_MS - elapsed));
    }
  };

  const emitSelectionNow = () => {
    selectionTimer = null;
    if (!config.enabled || !config.broadcasting) return;
    let next: CollabSelection | null = null;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      if (!isOverlayNode(range.commonAncestorContainer)) {
        const anchor = buildTextQuote(range);
        if (anchor && anchor.exact.length > 0 && anchor.exact.length <= 200) {
          next = { type: "text", anchor };
        }
      }
    }
    if (!next) {
      const active = document.activeElement;
      if (
        active &&
        active !== document.body &&
        active !== document.documentElement &&
        !isOverlayNode(active) &&
        !(active instanceof HTMLInputElement && active.type.toLowerCase() === "password")
      ) {
        const rect = active.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          next = {
            type: "element",
            selector: buildCssSelector(active),
            label: describeElement(active),
          };
        }
      }
    }
    const key = next ? JSON.stringify(next) : "";
    if (key === lastSelectionKey) return;
    lastSelectionKey = key;
    void state.shellCallbacks?.onCollabSelection(next);
  };

  const scheduleSelectionEmit = (delayMs: number) => {
    if (!config.enabled || !config.broadcasting) return;
    if (selectionTimer !== null) clearTimeout(selectionTimer);
    selectionTimer = setTimeout(emitSelectionNow, delayMs);
  };

  const sendChatNow = (text: string, active: boolean) => {
    if (chatThrottleTimer !== null) {
      clearTimeout(chatThrottleTimer);
      chatThrottleTimer = null;
    }
    lastChatSentAt = Date.now();
    const trimmed = text.slice(0, 120);
    if (!trimmed && !active) {
      void state.shellCallbacks?.onCollabChat(null);
    } else {
      void state.shellCallbacks?.onCollabChat({ text: trimmed, active });
    }
  };

  const closeChat = (pinMessage: boolean) => {
    if (!chatOpen) return;
    chatOpen = false;
    chatComposer.classList.remove("open");
    const text = chatInput.value.trim();
    chatInput.value = "";
    chatInput.blur();
    if (chatPinTimer !== null) {
      clearTimeout(chatPinTimer);
      chatPinTimer = null;
    }
    if (pinMessage && text) {
      sendChatNow(text, false);
      chatPinTimer = setTimeout(() => {
        chatPinTimer = null;
        void state.shellCallbacks?.onCollabChat(null);
      }, CHAT_PIN_TTL_MS);
    } else {
      sendChatNow("", false);
    }
  };

  const openChat = () => {
    if (!config.enabled) return;
    closeReactionPicker();
    if (chatPinTimer !== null) {
      clearTimeout(chatPinTimer);
      chatPinTimer = null;
    }
    chatOpen = true;
    chatComposer.style.setProperty("--self-color", config.selfColor);
    positionFloatingNearPointer(chatComposer, 250, 38);
    chatComposer.classList.add("open");
    chatInput.value = "";
    // Ensure remote peers see our cursor position even if we haven't moved yet.
    queuePointer(buildLocalPointer(lastClientX, lastClientY, false), true);
    requestAnimationFrame(() => chatInput.focus());
  };

  const closeReactionPicker = () => {
    if (!reactionPickerOpen) return;
    reactionPickerOpen = false;
    reactionPicker.classList.remove("open");
  };

  const triggerReaction = (emoji: string) => {
    if (!config.enabled) return;
    const pointer = buildLocalPointer(lastClientX, lastClientY, false);
    void state.shellCallbacks?.onCollabReaction({
      emoji,
      x: pointer.x,
      y: pointer.y,
      rx: pointer.rx,
    });
  };

  const openReactions = () => {
    if (!config.enabled) return;
    closeChat(false);
    reactionPickerOpen = true;
    positionFloatingNearPointer(reactionPicker, 214, 42);
    reactionPicker.classList.add("open");
  };

  for (const emoji of COLLAB_REACTION_EMOJIS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "collab-reaction-btn";
    btn.textContent = emoji;
    btn.setAttribute("aria-label", `React with ${emoji}`);
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      triggerReaction(emoji);
      closeReactionPicker();
    });
    reactionPicker.append(btn);
  }

  chatInput.addEventListener("input", () => {
    if (!chatOpen) return;
    const text = chatInput.value;
    const elapsed = Date.now() - lastChatSentAt;
    if (elapsed >= CHAT_THROTTLE_MS && chatThrottleTimer === null) {
      sendChatNow(text, true);
    } else if (chatThrottleTimer === null) {
      chatThrottleTimer = setTimeout(() => {
        chatThrottleTimer = null;
        if (chatOpen) sendChatNow(chatInput.value, true);
      }, Math.max(1, CHAT_THROTTLE_MS - elapsed));
    }
  });
  chatInput.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter") {
      ev.preventDefault();
      closeChat(true);
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      closeChat(false);
    }
  });
  chatInput.addEventListener("blur", () => {
    if (chatOpen) closeChat(Boolean(chatInput.value.trim()));
  });

  followStopBtn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    void state.shellCallbacks?.onCollabFollowCancel();
  });

  const cancelFollowOnManualInput = (ev: Event) => {
    if (!config.following) return;
    if (Date.now() < ignoreFollowCancelUntil && ev.type === "scroll") return;
    const path = ev.composedPath ? ev.composedPath() : [];
    if (path.includes(followPill)) return;
    void state.shellCallbacks?.onCollabFollowCancel();
  };

  document.addEventListener(
    "pointermove",
    (ev) => {
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      hasLocalPointer = true;
      if (chatOpen) {
        positionFloatingNearPointer(chatComposer, 250, 38);
      }
      queuePointer(buildLocalPointer(ev.clientX, ev.clientY, pointerPressed));
    },
    { passive: true },
  );

  document.addEventListener(
    "pointerdown",
    (ev) => {
      const path = ev.composedPath ? ev.composedPath() : [];
      if (reactionPickerOpen && !path.includes(reactionPicker)) {
        closeReactionPicker();
      }
      if (chatOpen && !path.includes(chatComposer)) {
        closeChat(Boolean(chatInput.value.trim()));
      }
      if (ev.button === 0) {
        pointerPressed = true;
        lastClientX = ev.clientX;
        lastClientY = ev.clientY;
        hasLocalPointer = true;
        queuePointer(buildLocalPointer(ev.clientX, ev.clientY, true), true);
      }
      cancelFollowOnManualInput(ev);
    },
    { passive: true },
  );

  document.addEventListener(
    "pointerup",
    (ev) => {
      if (!pointerPressed) return;
      pointerPressed = false;
      queuePointer(buildLocalPointer(ev.clientX, ev.clientY, false), true);
    },
    { passive: true },
  );

  document.documentElement.addEventListener(
    "pointerleave",
    () => {
      pointerPressed = false;
      queuePointer(null, true);
    },
    { passive: true },
  );

  window.addEventListener("blur", () => {
    pointerPressed = false;
    queuePointer(null, true);
    if (lastSelectionKey) {
      lastSelectionKey = "";
      void state.shellCallbacks?.onCollabSelection(null);
    }
  });

  window.addEventListener(
    "scroll",
    () => {
      queueViewport();
      scheduleSelectionRender();
      syncCursorTargetsForScroll();
    },
    { passive: true },
  );
  window.addEventListener(
    "resize",
    () => {
      queueViewport();
      scheduleSelectionRender();
      syncCursorTargetsForScroll();
    },
    { passive: true },
  );
  window.addEventListener("wheel", cancelFollowOnManualInput, { passive: true });
  window.addEventListener("touchstart", cancelFollowOnManualInput, { passive: true });

  document.addEventListener("selectionchange", () => scheduleSelectionEmit(140));
  document.addEventListener("focusin", () => scheduleSelectionEmit(80));
  document.addEventListener("focusout", () => scheduleSelectionEmit(100));

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (chatOpen) {
        ev.preventDefault();
        closeChat(false);
        return;
      }
      if (reactionPickerOpen) {
        ev.preventDefault();
        closeReactionPicker();
        return;
      }
      if (config.following) {
        ev.preventDefault();
        void state.shellCallbacks?.onCollabFollowCancel();
        return;
      }
    }
    if (
      config.following &&
      (ev.key === "ArrowDown" ||
        ev.key === "ArrowUp" ||
        ev.key === "PageDown" ||
        ev.key === "PageUp" ||
        ev.key === "Home" ||
        ev.key === "End" ||
        ev.key === " ")
    ) {
      if (!isEditableTarget(ev.target)) {
        void state.shellCallbacks?.onCollabFollowCancel();
      }
    }
    if (!config.enabled || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (chatOpen) return;
    const path = ev.composedPath ? ev.composedPath() : [ev.target];
    if (path.some((n) => isEditableTarget(n))) return;
    if (ev.key === "/") {
      ev.preventDefault();
      openChat();
    } else if (ev.key === "e" || ev.key === "E") {
      ev.preventDefault();
      if (reactionPickerOpen) closeReactionPicker();
      else openReactions();
    }
  });

  const renderSelectionsNow = () => {
    selectionRenderRaf = null;
    selectionsLayer.replaceChildren();
    if (!config.enabled || !config.showOverlays || peers.length === 0) return;

    const textPeers = peers.filter((p) => p.selection?.type === "text");
    let textNodes: ReturnType<typeof collectTextNodes> | null = null;
    let fullText = "";
    if (textPeers.length > 0) {
      textNodes = collectTextNodes();
      for (const n of textNodes) fullText += n.node.nodeValue ?? "";
    }

    for (const peer of peers) {
      const sel = peer.selection;
      if (!sel) continue;
      if (sel.type === "text" && textNodes) {
        const range = resolveTextRange(sel.anchor, textNodes, fullText);
        if (!range) continue;
        const rects = range.getClientRects();
        let firstRect: DOMRect | null = null;
        const count = Math.min(rects.length, MAX_SELECTION_RECTS_PER_PEER);
        for (let i = 0; i < count; i++) {
          const r = rects[i]!;
          if (r.width <= 0 || r.height <= 0) continue;
          if (!firstRect) firstRect = r;
          const box = document.createElement("div");
          box.className = "collab-sel-rect";
          box.style.setProperty("--peer-color", peer.color);
          box.style.left = `${r.left}px`;
          box.style.top = `${r.top}px`;
          box.style.width = `${r.width}px`;
          box.style.height = `${r.height}px`;
          selectionsLayer.append(box);
        }
        if (firstRect) {
          const tag = document.createElement("div");
          tag.className = peer.agent ? "collab-sel-tag is-agent" : "collab-sel-tag";
          tag.style.setProperty("--peer-color", peer.color);
          tag.style.left = `${firstRect.left}px`;
          tag.style.top = `${firstRect.top}px`;
          tag.textContent = formatPeerInlineTag(peer.name, peer.agent);
          selectionsLayer.append(tag);
        }
      } else if (sel.type === "element" && sel.selector) {
        let target: Element | null = null;
        try {
          target = document.querySelector(sel.selector);
        } catch {
          target = null;
        }
        if (!target) continue;
        const r = target.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) continue;
        const ring = document.createElement("div");
        ring.className = "collab-focus-ring";
        ring.style.setProperty("--peer-color", peer.color);
        ring.style.left = `${r.left - 2}px`;
        ring.style.top = `${r.top - 2}px`;
        ring.style.width = `${r.width + 4}px`;
        ring.style.height = `${r.height + 4}px`;
        const tag = document.createElement("div");
        tag.className = peer.agent ? "collab-sel-tag is-agent" : "collab-sel-tag";
        tag.style.setProperty("--peer-color", peer.color);
        tag.style.left = `${Math.max(4, r.left - 2)}px`;
        tag.style.top = `${Math.max(18, r.top - 2)}px`;
        tag.textContent = formatPeerInlineTag(peer.name, peer.agent);
        selectionsLayer.append(ring, tag);
      }
    }
  };

  const scheduleSelectionRender = () => {
    if (selectionRenderRaf !== null) return;
    selectionRenderRaf = requestAnimationFrame(renderSelectionsNow);
  };

  const syncCursorTargetsForScroll = () => {
    for (const item of cursors.values()) {
      if (!item.peer.pointer) continue;
      const { x, y } = viewportCoordsForPointer(item.peer.pointer);
      item.targetX = x;
      item.targetY = y;
    }
    ensureAnimLoop();
  };

  const tickCursors = (now: number) => {
    animRaf = null;
    if (!config.enabled || !config.showOverlays || cursors.size === 0) return;
    const dt = lastAnimTime > 0 ? Math.min(100, Math.max(1, now - lastAnimTime)) : 16;
    lastAnimTime = now;
    const reduced = prefersReducedMotion();
    const alpha = reduced ? 1 : 1 - Math.exp(-dt / 45);
    const wallNow = Date.now();
    let needsMore = false;

    for (const item of cursors.values()) {
      const pointer = item.peer.pointer;
      if (!pointer) {
        item.el.style.opacity = "0";
        continue;
      }
      if (!item.initialized) {
        item.currentX = item.targetX;
        item.currentY = item.targetY;
        item.initialized = true;
      } else {
        item.currentX += (item.targetX - item.currentX) * alpha;
        item.currentY += (item.targetY - item.currentY) * alpha;
      }
      const dist = Math.hypot(item.targetX - item.currentX, item.targetY - item.currentY);
      if (dist > 0.35) {
        needsMore = true;
      } else {
        item.currentX = item.targetX;
        item.currentY = item.targetY;
      }

      const offscreen =
        item.currentY < -40 ||
        item.currentY > window.innerHeight + 40 ||
        item.currentX < -40 ||
        item.currentX > window.innerWidth + 40;
      const ageMs = Math.max(0, wallNow - item.peer.updatedAt);
      const hasChat = Boolean(item.peer.chat?.text);
      let opacity = 1;
      if (offscreen) {
        opacity = 0;
      } else if (!hasChat && ageMs > CURSOR_HIDE_MS) {
        opacity = 0;
      } else if (!hasChat && ageMs > CURSOR_DIM_MS) {
        opacity = 0.32;
        needsMore = true;
      } else if (!hasChat) {
        // Keep checking until idle fade kicks in if we're within active window? No — avoid spinning 60fps when stationary!
      }

      item.el.style.opacity = String(opacity);
      item.el.style.transform = `translate3d(${item.currentX.toFixed(1)}px, ${item.currentY.toFixed(1)}px, 0)`;
    }

    if (needsMore) {
      animRaf = requestAnimationFrame(tickCursors);
    } else {
      lastAnimTime = 0;
    }
  };

  const ensureAnimLoop = () => {
    if (animRaf !== null) return;
    if (!config.enabled || !config.showOverlays || cursors.size === 0) return;
    animRaf = requestAnimationFrame(tickCursors);
  };

  // Periodic low-frequency (1.5s) idle-fade sweep so stationary cursors dim smoothly without spinning 60fps.
  setInterval(() => {
    if (!config.enabled || !config.showOverlays || cursors.size === 0) return;
    const wallNow = Date.now();
    for (const item of cursors.values()) {
      if (!item.peer.pointer) continue;
      const hasChat = Boolean(item.peer.chat?.text);
      const ageMs = Math.max(0, wallNow - item.peer.updatedAt);
      if (hasChat) continue;
      if (ageMs > CURSOR_HIDE_MS) {
        item.el.style.opacity = "0";
      } else if (ageMs > CURSOR_DIM_MS) {
        item.el.style.opacity = "0.32";
      }
    }
  }, 1_500);

  const syncCursorElements = () => {
    if (!config.enabled || !config.showOverlays) {
      for (const item of cursors.values()) item.el.remove();
      cursors.clear();
      return;
    }

    const activeIds = new Set<string>();
    for (const peer of peers) {
      activeIds.add(peer.peerId);
      let item = cursors.get(peer.peerId);
      if (!item) {
        const el = document.createElement("div");
        el.className = "collab-cursor";
        el.style.opacity = "0";
        const { svg, path } = createPointerSvg();
        const stack = document.createElement("div");
        stack.className = "collab-cursor-stack";
        const labelEl = document.createElement("span");
        labelEl.className = "collab-cursor-label";
        const chatEl = document.createElement("div");
        chatEl.className = "collab-cursor-chat";
        stack.append(labelEl, chatEl);
        el.append(svg, stack);
        cursorsLayer.append(el);
        item = {
          el,
          arrowPath: path,
          labelEl,
          chatEl,
          currentX: 0,
          currentY: 0,
          targetX: 0,
          targetY: 0,
          initialized: false,
          lastPressed: false,
          peer,
        };
        cursors.set(peer.peerId, item);
      }

      item.peer = peer;
      item.el.style.setProperty("--peer-color", peer.color);
      item.arrowPath.setAttribute("fill", peer.color);
      item.labelEl.style.background = peer.color;
      item.labelEl.classList.toggle("is-agent", Boolean(peer.agent));
      if (peer.agent) {
        const chip = document.createElement("span");
        chip.className = "collab-agent-chip";
        chip.textContent = "AGENT";
        const nameSpan = document.createElement("span");
        nameSpan.className = "collab-agent-name";
        nameSpan.textContent = peer.name;
        const bySpan = document.createElement("span");
        bySpan.className = "collab-agent-by";
        bySpan.textContent = `· ${formatAgentByShort(peer.agent)}`;
        item.labelEl.replaceChildren(chip, nameSpan, bySpan);
      } else {
        item.labelEl.textContent = peer.name;
      }
      item.chatEl.style.background = peer.color;
      item.chatEl.classList.toggle("is-agent", Boolean(peer.agent));
      if (peer.chat?.text) {
        item.chatEl.textContent = peer.chat.text;
        item.chatEl.classList.add("visible");
        item.chatEl.classList.toggle("typing", Boolean(peer.chat.active));
      } else {
        item.chatEl.textContent = "";
        item.chatEl.classList.remove("visible", "typing");
      }

      if (peer.pointer) {
        const { x, y } = viewportCoordsForPointer(peer.pointer);
        item.targetX = x;
        item.targetY = y;
        const pressedNow = Boolean(peer.pointer.pressed);
        if (pressedNow && !item.lastPressed) {
          spawnClickRing(x, y, peer.color);
        }
        item.lastPressed = pressedNow;
      } else {
        item.lastPressed = false;
      }
    }

    for (const [peerId, item] of [...cursors.entries()]) {
      if (!activeIds.has(peerId)) {
        item.el.remove();
        cursors.delete(peerId);
      }
    }

    ensureAnimLoop();
  };

  const renderFollowBanner = () => {
    if (config.enabled && config.following) {
      followBorder.style.setProperty("--follow-color", config.following.color);
      followPill.style.setProperty("--follow-color", config.following.color);
      followText.textContent = config.following.agent
        ? `Following ${config.following.name} (Agent · ${formatAgentByFull(config.following.agent)})`
        : `Following ${config.following.name}`;
      followBorder.classList.add("active");
      followPill.classList.add("active");
    } else {
      followBorder.classList.remove("active");
      followPill.classList.remove("active");
    }
  };

  return {
    setConfig(next) {
      const wasBroadcasting = config.broadcasting;
      config = next;
      if (!config.enabled) {
        closeChat(false);
        closeReactionPicker();
      }
      renderFollowBanner();
      syncCursorElements();
      scheduleSelectionRender();
      // When broadcasting activates (a 2nd peer or follower joined), publish current viewport & selection once.
      if (config.enabled && config.broadcasting && !wasBroadcasting) {
        flushViewport();
        scheduleSelectionEmit(10);
      }
    },
    setPeers(nextPeers) {
      peers = nextPeers;
      syncCursorElements();
      scheduleSelectionRender();
    },
    showReaction(reaction) {
      if (!config.enabled || !config.showOverlays) return;
      const { x, y } = viewportCoordsForPointer({
        x: reaction.x,
        y: reaction.y,
        rx: reaction.rx,
        ry: 0.5,
      });
      const clampedX = Math.max(36, Math.min(window.innerWidth - 36, x));
      const clampedY = Math.max(48, Math.min(window.innerHeight - 36, y));
      const el = document.createElement("div");
      el.className = "collab-reaction";
      el.style.left = `${clampedX}px`;
      el.style.top = `${clampedY}px`;
      el.style.setProperty("--peer-color", reaction.color);
      el.style.setProperty("--drift", `${Math.round((Math.random() - 0.5) * 34)}px`);
      const emojiEl = document.createElement("span");
      emojiEl.className = "collab-reaction-emoji";
      emojiEl.textContent = reaction.emoji;
      const nameEl = document.createElement("span");
      nameEl.className = reaction.agent ? "collab-reaction-name is-agent" : "collab-reaction-name";
      nameEl.textContent = formatPeerInlineTag(reaction.name, reaction.agent);
      el.append(emojiEl, nameEl);
      reactionsLayer.append(el);
      setTimeout(() => el.remove(), 1450);
    },
    followViewport(viewport) {
      if (!config.enabled || !config.following) return;
      ignoreFollowCancelUntil = Date.now() + FOLLOW_SCROLL_GUARD_MS;
      const docEl = document.documentElement;
      const maxScrollY = Math.max(0, (docEl?.scrollHeight ?? 0) - window.innerHeight);
      const targetY =
        maxScrollY > 0 && Math.abs(viewport.vh - window.innerHeight) > 80
          ? Math.round(viewport.scrollRatioY * maxScrollY)
          : viewport.scrollY;
      window.scrollTo({
        left: viewport.scrollX,
        top: Math.max(0, targetY),
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    },
    openChat,
    openReactions,
    scheduleSelectionRender,
  };
}
