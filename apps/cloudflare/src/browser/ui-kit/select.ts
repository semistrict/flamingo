import {
  adoptStyles,
  createSvg,
  defineElement,
  isPopoverOpen,
  nextUid,
  positionFloating,
  safeHidePopover,
  safeShowPopover,
  SHARED_SHADOW_RESET,
  trackFloatingPosition,
} from "./shared.ts";

export interface FlSelectOptionInfo {
  value: string;
  label: string;
  disabled: boolean;
  element: FlOptionElement;
}

const SELECT_CSS = `${SHARED_SHADOW_RESET}
:host {
  display: inline-block;
  vertical-align: middle;
  min-width: 0;
  max-width: 100%;
  font-family: var(--font-sans);
}
:host([disabled]) {
  opacity: 0.5;
  pointer-events: none;
}
.trigger {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-width: 0;
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--input);
  border-radius: calc(var(--radius) - 2px);
  background: color-mix(in oklch, var(--background) 82%, var(--card));
  color: var(--foreground);
  font: inherit;
  font-size: 13px;
  line-height: 1;
  text-align: left;
  cursor: pointer;
  user-select: none;
  box-shadow: 0 1px 1px color-mix(in oklch, black 6%, transparent);
  transition: border-color 140ms ease, background-color 140ms ease, box-shadow 140ms ease;
}
:host([size="sm"]) .trigger {
  height: 28px;
  padding: 0 8px;
  font-size: 12px;
  gap: 6px;
}
.trigger:hover:not(:disabled) {
  border-color: color-mix(in oklch, var(--input) 65%, var(--foreground));
  background: color-mix(in oklch, var(--accent) 45%, var(--card));
}
.trigger[aria-expanded="true"] {
  border-color: var(--ring);
  box-shadow: 0 0 0 3px color-mix(in oklch, var(--ring) 22%, transparent);
}
.trigger:disabled {
  cursor: not-allowed;
}
.label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.label.placeholder {
  color: var(--muted-foreground);
}
.chevron {
  color: var(--muted-foreground);
  transition: transform 160ms cubic-bezier(0.16, 1, 0.3, 1);
}
.trigger[aria-expanded="true"] .chevron {
  transform: rotate(180deg);
}
.popover {
  position: fixed;
  inset: auto;
  margin: 0;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--popover);
  color: var(--popover-foreground);
  box-shadow:
    0 12px 32px color-mix(in oklch, black 34%, transparent),
    0 2px 6px color-mix(in oklch, black 16%, transparent);
  overflow-y: auto;
  overscroll-behavior: contain;
  outline: none;
  max-width: min(360px, calc(100vw - 16px));
}
.popover:popover-open {
  animation: fl-pop-in 140ms cubic-bezier(0.16, 1, 0.3, 1);
}
.popover[data-side="top"]:popover-open {
  animation-name: fl-pop-in-top;
}
@keyframes fl-pop-in {
  from { opacity: 0; transform: translateY(-4px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes fl-pop-in-top {
  from { opacity: 0; transform: translateY(4px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
.option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  padding: 7px 9px;
  border: 0;
  border-radius: calc(var(--radius) - 4px);
  background: transparent;
  color: var(--popover-foreground);
  font: inherit;
  font-size: 13px;
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
  user-select: none;
  transition: background-color 90ms ease, color 90ms ease;
}
:host([size="sm"]) .option {
  padding: 5px 8px;
  font-size: 12.5px;
}
.option[data-highlighted="true"],
.option:hover:not([aria-disabled="true"]) {
  background: var(--accent);
  color: var(--accent-foreground);
}
.option[aria-selected="true"] {
  font-weight: 500;
}
.option[aria-disabled="true"] {
  opacity: 0.42;
  cursor: not-allowed;
}
.opt-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.check {
  width: 15px;
  height: 15px;
  color: var(--primary);
  opacity: 0;
}
.option[aria-selected="true"] .check {
  opacity: 1;
}
.empty {
  padding: 10px 12px;
  font-size: 12.5px;
  color: var(--muted-foreground);
  text-align: center;
}
`;

export class FlOptionElement extends HTMLElement {
  static observedAttributes = ["value", "disabled"];

  get value(): string {
    return this.getAttribute("value") ?? this.label;
  }

  set value(v: string) {
    this.setAttribute("value", v);
  }

  get label(): string {
    return (this.textContent ?? "").replace(/\s+/g, " ").trim();
  }

  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }

  set disabled(v: boolean) {
    this.toggleAttribute("disabled", Boolean(v));
  }

  attributeChangedCallback(): void {
    this.closest("fl-select")?.dispatchEvent(new CustomEvent("fl-options-changed"));
  }
}

export class FlSelectElement extends HTMLElement {
  static formAssociated = true;
  static observedAttributes = ["value", "placeholder", "name", "size", "disabled", "aria-label", "aria-labelledby"];

  #internals: ElementInternals | null = null;
  #trigger: HTMLButtonElement;
  #labelEl: HTMLSpanElement;
  #popover: HTMLDivElement;
  #slot: HTMLSlotElement;
  #listboxId = nextUid("listbox");
  #value = "";
  #defaultValue?: string;
  #hasExplicitValue = false;
  #highlightedIndex = -1;
  #typeahead = "";
  #typeaheadTimer = 0;
  #stopTracking: (() => void) | null = null;
  #observer: MutationObserver;
  #optionButtons: HTMLButtonElement[] = [];

  constructor() {
    super();
    if (typeof this.attachInternals === "function") {
      try {
        this.#internals = this.attachInternals();
      } catch {
        this.#internals = null;
      }
    }
    const shadow = this.attachShadow({ mode: "open", delegatesFocus: true });
    adoptStyles(shadow, SELECT_CSS);

    this.#trigger = document.createElement("button");
    this.#trigger.type = "button";
    this.#trigger.className = "trigger";
    this.#trigger.part.add("trigger");
    this.#trigger.setAttribute("role", "combobox");
    this.#trigger.setAttribute("aria-haspopup", "listbox");
    this.#trigger.setAttribute("aria-expanded", "false");
    this.#trigger.setAttribute("aria-controls", this.#listboxId);

    this.#labelEl = document.createElement("span");
    this.#labelEl.className = "label";
    const chevron = createSvg('<path d="m6 9 6 6 6-6"/>', 14, 'class="chevron"');
    this.#trigger.append(this.#labelEl, chevron);

    this.#popover = document.createElement("div");
    this.#popover.id = this.#listboxId;
    this.#popover.className = "popover";
    this.#popover.part.add("popover");
    this.#popover.setAttribute("popover", "auto");
    this.#popover.setAttribute("role", "listbox");

    this.#slot = document.createElement("slot");
    this.#slot.hidden = true;

    shadow.append(this.#trigger, this.#popover, this.#slot);

    this.#trigger.addEventListener("click", () => this.toggle());
    this.#trigger.addEventListener("keydown", (e) => this.#onKeyDown(e));
    this.#popover.addEventListener("keydown", (e) => this.#onKeyDown(e));
    this.#popover.addEventListener("toggle", (e) => this.#onPopoverToggle(e as ToggleEvent));
    this.#slot.addEventListener("slotchange", () => this.#syncOptions());
    this.addEventListener("fl-options-changed", () => this.#syncOptions());

    this.#observer = new MutationObserver(() => this.#syncOptions());
  }

  connectedCallback(): void {
    this.#observer.observe(this, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["value", "disabled"] });
    this.#syncAria();
    this.#syncDisabled();
    this.#syncOptions();
  }

  disconnectedCallback(): void {
    this.#observer.disconnect();
    this.#stopTracking?.();
    this.#stopTracking = null;
    clearTimeout(this.#typeaheadTimer);
  }

  attributeChangedCallback(name: string, _oldVal: string | null, newVal: string | null): void {
    if (name === "value") {
      this.#value = newVal ?? "";
      this.#hasExplicitValue = newVal !== null;
      this.#syncSelectionUi();
    } else if (name === "placeholder") {
      this.#syncSelectionUi();
    } else if (name === "disabled") {
      this.#syncDisabled();
    } else if (name === "aria-label" || name === "aria-labelledby") {
      this.#syncAria();
    }
  }

  formResetCallback(): void {
    this.#hasExplicitValue = false;
    this.#value = this.#defaultValue ?? "";
    this.#syncOptions();
  }

  formDisabledCallback(disabled: boolean): void {
    this.#trigger.disabled = disabled;
  }

  get value(): string {
    return this.#value;
  }

  set value(next: string) {
    const str = next == null ? "" : String(next);
    this.#hasExplicitValue = true;
    if (this.#value !== str) {
      this.#value = str;
      this.#syncSelectionUi();
    }
  }

  get placeholder(): string {
    return this.getAttribute("placeholder") ?? "Select…";
  }

  set placeholder(v: string) {
    this.setAttribute("placeholder", v);
  }

  get name(): string {
    return this.getAttribute("name") ?? "";
  }

  set name(v: string) {
    this.setAttribute("name", v);
  }

  get size(): "sm" | "md" {
    return this.getAttribute("size") === "sm" ? "sm" : "md";
  }

  set size(v: "sm" | "md") {
    this.setAttribute("size", v);
  }

  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }

  set disabled(v: boolean) {
    this.toggleAttribute("disabled", Boolean(v));
  }

  get open(): boolean {
    return isPopoverOpen(this.#popover);
  }

  set open(v: boolean) {
    if (v) this.show();
    else this.hide();
  }

  get options(): FlSelectOptionInfo[] {
    const out: FlSelectOptionInfo[] = [];
    for (const child of Array.from(this.children)) {
      if (child.tagName === "FL-OPTION") {
        const opt = child as FlOptionElement;
        const label = (opt.textContent ?? "").replace(/\s+/g, " ").trim();
        const value = opt.getAttribute("value") ?? label;
        out.push({ value, label, disabled: opt.hasAttribute("disabled"), element: opt });
      }
    }
    return out;
  }

  get selectedIndex(): number {
    return this.options.findIndex((o) => o.value === this.#value);
  }

  override focus(options?: FocusOptions): void {
    this.#trigger.focus(options);
  }

  show(): void {
    if (this.disabled || this.open) return;
    this.#renderOptions();
    safeShowPopover(this.#popover);
    this.#reposition();
    this.#trigger.setAttribute("aria-expanded", "true");
    const opts = this.options;
    const selIdx = opts.findIndex((o) => o.value === this.#value && !o.disabled);
    const firstEnabled = opts.findIndex((o) => !o.disabled);
    this.#setHighlight(selIdx >= 0 ? selIdx : firstEnabled);
    this.#stopTracking?.();
    this.#stopTracking = trackFloatingPosition(() => this.#reposition());
    this.#popover.focus({ preventScroll: true });
  }

  hide(restoreFocus = false): void {
    if (this.open) safeHidePopover(this.#popover);
    this.#trigger.setAttribute("aria-expanded", "false");
    this.#trigger.removeAttribute("aria-activedescendant");
    this.#stopTracking?.();
    this.#stopTracking = null;
    if (restoreFocus) this.#trigger.focus({ preventScroll: true });
  }

  toggle(): void {
    if (this.open) this.hide(true);
    else this.show();
  }

  #reposition(): void {
    positionFloating(this.#trigger, this.#popover, {
      side: "bottom",
      align: "start",
      offset: 5,
      matchAnchorWidth: true,
      maxHeightCap: 280,
    });
  }

  #syncAria(): void {
    const label = this.getAttribute("aria-label");
    if (label) this.#trigger.setAttribute("aria-label", label);
    else this.#trigger.removeAttribute("aria-label");

    const labelledBy = this.getAttribute("aria-labelledby");
    if (labelledBy) this.#trigger.setAttribute("aria-labelledby", labelledBy);
    else this.#trigger.removeAttribute("aria-labelledby");
  }

  #syncDisabled(): void {
    this.#trigger.disabled = this.disabled;
    if (this.disabled && this.open) this.hide();
  }

  #syncOptions(): void {
    // Children may be parsed after connection. Capture the first enabled option once it exists.
    if (this.isConnected && this.#defaultValue === undefined) {
      this.#defaultValue = this.getAttribute("value") ??
        (this.hasAttribute("placeholder") ? "" : this.options.find((option) => !option.disabled)?.value);
      if (!this.#hasExplicitValue) this.#value = this.#defaultValue ?? "";
    }
    this.#syncSelectionUi();
    if (this.open) {
      this.#renderOptions();
      this.#reposition();
    }
  }

  #syncSelectionUi(): void {
    const opts = this.options;
    const match = opts.find((o) => o.value === this.#value);
    if (match) {
      this.#labelEl.textContent = match.label;
      this.#labelEl.classList.remove("placeholder");
    } else {
      this.#labelEl.textContent = this.placeholder;
      this.#labelEl.classList.add("placeholder");
    }
    this.#internals?.setFormValue(this.#value);
    for (let i = 0; i < this.#optionButtons.length; i++) {
      const btn = this.#optionButtons[i]!;
      btn.setAttribute("aria-selected", btn.dataset.value === this.#value ? "true" : "false");
    }
  }

  #renderOptions(): void {
    const opts = this.options;
    this.#optionButtons = [];
    if (opts.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "No options";
      this.#popover.replaceChildren(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    opts.forEach((opt, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = `${this.#listboxId}-opt-${idx}`;
      btn.className = "option";
      btn.setAttribute("role", "option");
      btn.dataset.value = opt.value;
      btn.dataset.index = String(idx);
      btn.setAttribute("aria-selected", opt.value === this.#value ? "true" : "false");
      if (opt.disabled) {
        btn.setAttribute("aria-disabled", "true");
        btn.tabIndex = -1;
      }
      const text = document.createElement("span");
      text.className = "opt-text";
      text.textContent = opt.label;
      const check = createSvg('<path d="M20 6 9 17l-5-5"/>', 14, 'class="check"');
      btn.append(text, check);

      btn.addEventListener("pointerenter", () => {
        if (!opt.disabled) this.#setHighlight(idx);
      });
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!opt.disabled) this.#commitSelection(opt.value);
      });
      this.#optionButtons.push(btn);
      frag.appendChild(btn);
    });
    this.#popover.replaceChildren(frag);
  }

  #setHighlight(idx: number): void {
    this.#highlightedIndex = idx;
    this.#optionButtons.forEach((btn, i) => {
      const active = i === idx;
      btn.dataset.highlighted = active ? "true" : "false";
      if (active) {
        this.#trigger.setAttribute("aria-activedescendant", btn.id);
        btn.scrollIntoView({ block: "nearest" });
      }
    });
  }

  #moveHighlight(delta: number): void {
    const opts = this.options;
    if (opts.length === 0) return;
    let idx = this.#highlightedIndex;
    for (let step = 0; step < opts.length; step++) {
      idx = idx < 0 ? (delta > 0 ? 0 : opts.length - 1) : (idx + delta + opts.length) % opts.length;
      if (!opts[idx]!.disabled) {
        this.#setHighlight(idx);
        return;
      }
    }
  }

  #jumpBoundary(end: boolean): void {
    const opts = this.options;
    const indices = opts.map((_, i) => i);
    if (end) indices.reverse();
    const target = indices.find((i) => !opts[i]!.disabled);
    if (target !== undefined) this.#setHighlight(target);
  }

  #commitSelection(nextValue: string): void {
    const changed = this.#value !== nextValue;
    this.#value = nextValue;
    this.#hasExplicitValue = true;
    this.#syncSelectionUi();
    this.hide(true);
    if (changed) {
      this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      this.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    }
  }

  #handleTypeahead(ch: string): void {
    clearTimeout(this.#typeaheadTimer);
    this.#typeahead += ch.toLowerCase();
    this.#typeaheadTimer = window.setTimeout(() => {
      this.#typeahead = "";
    }, 500);

    const opts = this.options;
    const start = this.#highlightedIndex >= 0 ? this.#highlightedIndex : 0;
    const findMatch = (needle: string): number => {
      for (let offset = 0; offset < opts.length; offset++) {
        const idx = (start + offset) % opts.length;
        const opt = opts[idx]!;
        if (!opt.disabled && opt.label.toLowerCase().startsWith(needle)) return idx;
      }
      return -1;
    };

    let idx = findMatch(this.#typeahead);
    if (idx < 0 && this.#typeahead.length > 1) {
      this.#typeahead = ch.toLowerCase();
      idx = findMatch(this.#typeahead);
    }
    if (idx >= 0) {
      if (this.open) this.#setHighlight(idx);
      else this.#commitSelection(opts[idx]!.value);
    }
  }

  #onKeyDown(e: KeyboardEvent): void {
    if (this.disabled) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!this.open) this.show();
      else this.#moveHighlight(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!this.open) this.show();
      else this.#moveHighlight(-1);
    } else if (e.key === "Home" && this.open) {
      e.preventDefault();
      this.#jumpBoundary(false);
    } else if (e.key === "End" && this.open) {
      e.preventDefault();
      this.#jumpBoundary(true);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!this.open) {
        this.show();
      } else if (this.#highlightedIndex >= 0) {
        const opt = this.options[this.#highlightedIndex];
        if (opt && !opt.disabled) this.#commitSelection(opt.value);
      }
    } else if (e.key === "Escape" && this.open) {
      e.preventDefault();
      e.stopPropagation();
      this.hide(true);
    } else if (e.key === "Tab" && this.open) {
      this.hide(false);
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      this.#handleTypeahead(e.key);
    }
  }

  #onPopoverToggle(e: ToggleEvent): void {
    if (e.newState === "closed") {
      this.#trigger.setAttribute("aria-expanded", "false");
      this.#trigger.removeAttribute("aria-activedescendant");
      this.#stopTracking?.();
      this.#stopTracking = null;
    }
  }
}

export function registerSelectElements(): void {
  defineElement("fl-option", FlOptionElement);
  defineElement("fl-select", FlSelectElement);
}
