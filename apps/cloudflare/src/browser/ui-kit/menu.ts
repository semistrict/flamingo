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

const MENU_CSS = `${SHARED_SHADOW_RESET}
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
  min-width: 180px;
  max-width: min(300px, calc(100vw - 16px));
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--popover);
  color: var(--popover-foreground);
  box-shadow:
    0 12px 32px color-mix(in oklch, black 34%, transparent),
    0 2px 6px color-mix(in oklch, black 16%, transparent);
  overflow-y: auto;
  outline: none;
}
.panel:popover-open {
  animation: fl-menu-in 130ms cubic-bezier(0.16, 1, 0.3, 1);
}
@keyframes fl-menu-in {
  from { opacity: 0; transform: translateY(-4px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
`;

const MENU_ITEM_CSS = `${SHARED_SHADOW_RESET}
:host {
  display: block;
}
:host([disabled]) {
  opacity: 0.42;
  pointer-events: none;
}
.item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  padding: 7px 9px;
  border: 0;
  border-radius: calc(var(--radius) - 4px);
  background: transparent;
  color: var(--popover-foreground);
  font-family: var(--font-sans);
  font-size: 13px;
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
  user-select: none;
  transition: background-color 90ms ease, color 90ms ease;
}
.item:hover:not(:disabled),
.item:focus-visible:not(:disabled),
:host([data-highlighted="true"]) .item:not(:disabled) {
  background: var(--accent);
  color: var(--accent-foreground);
  outline: none;
  box-shadow: none;
}
:host([variant="destructive"]) .item {
  color: var(--destructive);
}
:host([variant="destructive"]) .item:hover:not(:disabled),
:host([variant="destructive"]) .item:focus-visible:not(:disabled),
:host([variant="destructive"][data-highlighted="true"]) .item:not(:disabled) {
  background: var(--destructive-surface);
  color: var(--destructive);
}
.label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.shortcut {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--muted-foreground);
  letter-spacing: 0.02em;
  flex-shrink: 0;
}
`;

const SEPARATOR_CSS = `${SHARED_SHADOW_RESET}
:host {
  display: block;
  margin: 4px -4px;
  border-top: 1px solid var(--border);
}
`;

export class FlMenuItemElement extends HTMLElement {
  static observedAttributes = ["shortcut", "disabled", "variant"];

  #btn: HTMLButtonElement;
  #shortcutEl: HTMLSpanElement;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open", delegatesFocus: true });
    adoptStyles(shadow, MENU_ITEM_CSS);

    this.#btn = document.createElement("button");
    this.#btn.type = "button";
    this.#btn.className = "item";
    this.#btn.setAttribute("role", "menuitem");
    this.#btn.tabIndex = -1;

    const label = document.createElement("span");
    label.className = "label";
    label.appendChild(document.createElement("slot"));

    this.#shortcutEl = document.createElement("span");
    this.#shortcutEl.className = "shortcut";
    this.#shortcutEl.hidden = true;

    this.#btn.append(label, this.#shortcutEl);
    shadow.appendChild(this.#btn);
  }

  connectedCallback(): void {
    this.#sync();
  }

  attributeChangedCallback(): void {
    this.#sync();
  }

  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }

  set disabled(v: boolean) {
    this.toggleAttribute("disabled", Boolean(v));
  }

  override focus(options?: FocusOptions): void {
    this.#btn.focus(options);
  }

  #sync(): void {
    const shortcut = this.getAttribute("shortcut");
    this.#shortcutEl.textContent = shortcut ?? "";
    this.#shortcutEl.hidden = !shortcut;
    this.#btn.disabled = this.disabled;
    if (this.disabled) this.#btn.setAttribute("aria-disabled", "true");
    else this.#btn.removeAttribute("aria-disabled");
  }
}

export class FlSeparatorElement extends HTMLElement {
  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    adoptStyles(shadow, SEPARATOR_CSS);
  }

  connectedCallback(): void {
    if (!this.hasAttribute("role")) this.setAttribute("role", "separator");
  }
}

export class FlMenuElement extends HTMLElement {
  #triggerWrap: HTMLSpanElement;
  #panel: HTMLDivElement;
  #stopTracking: (() => void) | null = null;
  #activeIndex = -1;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    adoptStyles(shadow, MENU_CSS);

    this.#triggerWrap = document.createElement("span");
    this.#triggerWrap.className = "trigger-wrap";
    const triggerSlot = document.createElement("slot");
    triggerSlot.name = "trigger";
    this.#triggerWrap.appendChild(triggerSlot);

    this.#panel = document.createElement("div");
    this.#panel.className = "panel";
    this.#panel.part.add("panel");
    this.#panel.setAttribute("popover", "auto");
    this.#panel.setAttribute("role", "menu");
    this.#panel.appendChild(document.createElement("slot"));

    shadow.append(this.#triggerWrap, this.#panel);

    this.#triggerWrap.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggle();
    });
    this.#triggerWrap.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        this.show(e.key === "ArrowUp");
      }
    });

    this.#panel.addEventListener("click", (e) => {
      const target = e.target as Element | null;
      const item = target?.closest("fl-menu-item") as FlMenuItemElement | null;
      if (!item || item.disabled) return;
      this.hide(true);
      item.dispatchEvent(new CustomEvent("fl-select", { bubbles: true, composed: true }));
    });
    this.#panel.addEventListener("keydown", (e) => this.#onMenuKeyDown(e));
    this.#panel.addEventListener("toggle", (e) => {
      if ((e as ToggleEvent).newState === "closed") this.#cleanup();
    });
  }

  disconnectedCallback(): void {
    this.#cleanup();
  }

  get open(): boolean {
    return isPopoverOpen(this.#panel);
  }

  show(focusLast = false): void {
    if (this.open) return;
    safeShowPopover(this.#panel);
    this.#reposition();
    this.#setTriggerExpanded(true);
    this.#stopTracking?.();
    this.#stopTracking = trackFloatingPosition(() => this.#reposition());

    const items = this.#enabledItems();
    if (items.length > 0) {
      this.#focusItem(focusLast ? items.length - 1 : 0);
    } else {
      this.#panel.focus({ preventScroll: true });
    }
  }

  hide(restoreFocus = false): void {
    if (this.open) safeHidePopover(this.#panel);
    this.#cleanup();
    if (restoreFocus) this.#triggerElement()?.focus({ preventScroll: true });
  }

  toggle(): void {
    if (this.open) this.hide(true);
    else this.show();
  }

  #cleanup(): void {
    this.#setTriggerExpanded(false);
    this.#stopTracking?.();
    this.#stopTracking = null;
    this.#activeIndex = -1;
    for (const item of this.#enabledItems()) item.removeAttribute("data-highlighted");
  }

  #triggerElement(): HTMLElement | null {
    return this.querySelector<HTMLElement>('[slot="trigger"]');
  }

  #setTriggerExpanded(expanded: boolean): void {
    const trigger = this.#triggerElement();
    if (trigger) {
      trigger.setAttribute("aria-haspopup", "menu");
      trigger.setAttribute("aria-expanded", expanded ? "true" : "false");
    }
  }

  #reposition(): void {
    const anchor = this.#triggerElement() ?? this.#triggerWrap;
    const side = (this.getAttribute("side") as FloatingSide | null) ?? "bottom";
    const align = (this.getAttribute("align") as FloatingAlign | null) ?? "start";
    positionFloating(anchor, this.#panel, { side, align, offset: 6, maxHeightCap: 340 });
  }

  #enabledItems(): FlMenuItemElement[] {
    return Array.from(this.querySelectorAll<FlMenuItemElement>("fl-menu-item")).filter((i) => !i.disabled);
  }

  #focusItem(idx: number): void {
    const items = this.#enabledItems();
    if (items.length === 0) return;
    const clamped = ((idx % items.length) + items.length) % items.length;
    this.#activeIndex = clamped;
    items.forEach((item, i) => {
      item.toggleAttribute("data-highlighted", i === clamped);
      if (i === clamped) item.focus({ preventScroll: true });
    });
  }

  #onMenuKeyDown(e: KeyboardEvent): void {
    const items = this.#enabledItems();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      this.#focusItem(this.#activeIndex + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      this.#focusItem(this.#activeIndex <= 0 ? items.length - 1 : this.#activeIndex - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      this.#focusItem(0);
    } else if (e.key === "End") {
      e.preventDefault();
      this.#focusItem(items.length - 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      this.hide(true);
    } else if (e.key === "Tab") {
      this.hide(false);
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const ch = e.key.toLowerCase();
      const idx = items.findIndex((i) => (i.textContent ?? "").trim().toLowerCase().startsWith(ch));
      if (idx >= 0) {
        e.preventDefault();
        this.#focusItem(idx);
      }
    }
  }
}

export function registerMenuElements(): void {
  defineElement("fl-menu-item", FlMenuItemElement);
  defineElement("fl-separator", FlSeparatorElement);
  defineElement("fl-menu", FlMenuElement);
}
