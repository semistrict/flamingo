import {
  adoptStyles,
  defineElement,
  isPopoverOpen,
  nextUid,
  positionFloating,
  safeHidePopover,
  safeShowPopover,
  SHARED_SHADOW_RESET,
  type FloatingSide,
} from "./shared.ts";

const TOOLTIP_CSS = `${SHARED_SHADOW_RESET}
:host {
  display: inline-flex;
  vertical-align: middle;
}
.tip {
  position: fixed;
  inset: auto;
  margin: 0;
  padding: 5px 9px;
  max-width: min(260px, calc(100vw - 16px));
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) - 3px);
  background: var(--popover);
  color: var(--popover-foreground);
  box-shadow: 0 8px 24px color-mix(in oklch, black 32%, transparent);
  font-family: var(--font-sans);
  font-size: 12px;
  line-height: 1.35;
  pointer-events: none;
  white-space: normal;
}
.tip:popover-open {
  animation: fl-tip-in 110ms cubic-bezier(0.16, 1, 0.3, 1);
}
@keyframes fl-tip-in {
  from { opacity: 0; transform: scale(0.96); }
  to { opacity: 1; transform: scale(1); }
}
`;

export class FlTooltipElement extends HTMLElement {
  static observedAttributes = ["content", "side", "delay"];

  #tip: HTMLDivElement;
  #tipId = nextUid("tooltip");
  #timer = 0;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    adoptStyles(shadow, TOOLTIP_CSS);

    const slot = document.createElement("slot");
    this.#tip = document.createElement("div");
    this.#tip.id = this.#tipId;
    this.#tip.className = "tip";
    this.#tip.setAttribute("role", "tooltip");
    this.#tip.setAttribute("popover", "manual");

    shadow.append(slot, this.#tip);

    this.addEventListener("pointerenter", () => this.#scheduleShow());
    this.addEventListener("pointerleave", () => this.hide());
    this.addEventListener("pointerdown", () => this.hide());
    this.addEventListener("focusin", () => this.show());
    this.addEventListener("focusout", () => this.hide());
    this.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.hide();
    });
  }

  connectedCallback(): void {
    this.#syncContent();
  }

  disconnectedCallback(): void {
    clearTimeout(this.#timer);
    this.hide();
  }

  attributeChangedCallback(name: string): void {
    if (name === "content") this.#syncContent();
  }

  get content(): string {
    return this.getAttribute("content") ?? "";
  }

  set content(v: string) {
    this.setAttribute("content", v);
  }

  show(): void {
    clearTimeout(this.#timer);
    if (!this.content) return;
    this.#syncContent();
    if (!isPopoverOpen(this.#tip)) safeShowPopover(this.#tip);
    const anchor = (this.firstElementChild as Element | null) ?? this;
    const side = (this.getAttribute("side") as FloatingSide | null) ?? "top";
    positionFloating(anchor, this.#tip, { side, align: "center", offset: 6, maxHeightCap: 180 });
  }

  hide(): void {
    clearTimeout(this.#timer);
    if (isPopoverOpen(this.#tip)) safeHidePopover(this.#tip);
  }

  #scheduleShow(): void {
    clearTimeout(this.#timer);
    const delay = Number.parseInt(this.getAttribute("delay") ?? "220", 10);
    if (!Number.isFinite(delay) || delay <= 0) {
      this.show();
      return;
    }
    this.#timer = window.setTimeout(() => this.show(), delay);
  }

  #syncContent(): void {
    this.#tip.textContent = this.content;
  }
}

export function registerTooltipElements(): void {
  defineElement("fl-tooltip", FlTooltipElement);
}
