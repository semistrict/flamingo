import {
  adoptStyles,
  defineElement,
  isPopoverOpen,
  positionFloating,
  safeHidePopover,
  safeShowPopover,
  SHARED_SHADOW_RESET,
  trackFloatingPosition,
  type FloatingAlign,
  type FloatingSide,
} from "./shared.ts";

const POPOVER_CSS = `${SHARED_SHADOW_RESET}
:host {
  display: inline-block;
  vertical-align: middle;
}
.trigger-wrap {
  display: inline-flex;
}
.panel {
  position: fixed;
  inset: auto;
  margin: 0;
  padding: 12px 14px;
  min-width: 220px;
  max-width: min(380px, calc(100vw - 16px));
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--popover);
  color: var(--popover-foreground);
  box-shadow:
    0 12px 32px color-mix(in oklab, black 34%, transparent),
    0 2px 6px color-mix(in oklab, black 16%, transparent);
  font-family: var(--font-sans);
  font-size: 13px;
  overflow: auto;
}
.panel:popover-open {
  animation: fl-popover-in 140ms cubic-bezier(0.16, 1, 0.3, 1);
}
@keyframes fl-popover-in {
  from { opacity: 0; transform: translateY(-4px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
`;

export class FlPopoverElement extends HTMLElement {
  static observedAttributes = ["open"];

  #triggerWrap: HTMLSpanElement;
  #panel: HTMLDivElement;
  #stopTracking: (() => void) | null = null;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    adoptStyles(shadow, POPOVER_CSS);

    this.#triggerWrap = document.createElement("span");
    this.#triggerWrap.className = "trigger-wrap";
    const triggerSlot = document.createElement("slot");
    triggerSlot.name = "trigger";
    this.#triggerWrap.appendChild(triggerSlot);

    this.#panel = document.createElement("div");
    this.#panel.className = "panel";
    this.#panel.part.add("panel");
    this.#panel.setAttribute("popover", "auto");
    this.#panel.appendChild(document.createElement("slot"));

    shadow.append(this.#triggerWrap, this.#panel);

    this.#triggerWrap.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggle();
    });
    this.#panel.addEventListener("toggle", (e) => {
      const isOpen = (e as ToggleEvent).newState === "open";
      this.#setTriggerExpanded(isOpen);
      if (isOpen) {
        this.toggleAttribute("open", true);
        this.dispatchEvent(new CustomEvent("fl-open", { bubbles: true, composed: true }));
      } else {
        this.#stopTracking?.();
        this.#stopTracking = null;
        this.removeAttribute("open");
        this.dispatchEvent(new CustomEvent("fl-close", { bubbles: true, composed: true }));
      }
    });
  }

  connectedCallback(): void {
    if (this.hasAttribute("open")) this.show();
  }

  disconnectedCallback(): void {
    this.#stopTracking?.();
    this.#stopTracking = null;
  }

  attributeChangedCallback(name: string, _oldVal: string | null, newVal: string | null): void {
    if (name !== "open" || !this.isConnected) return;
    if (newVal !== null) this.show();
    else this.hide();
  }

  get open(): boolean {
    return isPopoverOpen(this.#panel);
  }

  set open(v: boolean) {
    if (v) this.show();
    else this.hide();
  }

  show(): void {
    if (this.open) return;
    safeShowPopover(this.#panel);
    this.#reposition();
    this.#stopTracking?.();
    this.#stopTracking = trackFloatingPosition(() => this.#reposition());
  }

  hide(): void {
    if (this.open) safeHidePopover(this.#panel);
  }

  toggle(): void {
    if (this.open) this.hide();
    else this.show();
  }

  #triggerElement(): HTMLElement | null {
    return this.querySelector<HTMLElement>('[slot="trigger"]');
  }

  #setTriggerExpanded(expanded: boolean): void {
    const trigger = this.#triggerElement();
    if (trigger) trigger.setAttribute("aria-expanded", expanded ? "true" : "false");
  }

  #reposition(): void {
    const anchor = this.#triggerElement() ?? this.#triggerWrap;
    const side = (this.getAttribute("side") as FloatingSide | null) ?? "bottom";
    const align = (this.getAttribute("align") as FloatingAlign | null) ?? "start";
    positionFloating(anchor, this.#panel, { side, align, offset: 6, maxHeightCap: 420 });
  }
}

export function registerPopoverElements(): void {
  defineElement("fl-popover", FlPopoverElement);
}
