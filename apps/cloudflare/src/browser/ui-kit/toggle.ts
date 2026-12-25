import { adoptStyles, createSvg, defineElement, SHARED_SHADOW_RESET } from "./shared.ts";

const SWITCH_CSS = `${SHARED_SHADOW_RESET}
:host {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  cursor: pointer;
  user-select: none;
  font-family: var(--font-sans);
  font-size: 13px;
  color: var(--foreground);
  vertical-align: middle;
}
:host([disabled]) {
  opacity: 0.48;
  cursor: not-allowed;
  pointer-events: none;
}
.control {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 36px;
  height: 20px;
  padding: 2px;
  border: 1px solid var(--input);
  border-radius: 999px;
  background: var(--muted);
  cursor: inherit;
  flex-shrink: 0;
  transition: background-color 160ms ease, border-color 160ms ease, box-shadow 140ms ease;
}
.control[aria-checked="true"] {
  background: var(--primary);
  border-color: transparent;
}
.thumb {
  width: 14px;
  height: 14px;
  border-radius: 999px;
  background: var(--foreground);
  box-shadow: 0 1px 2px color-mix(in oklab, black 28%, transparent);
  transform: translateX(0);
  transition: transform 160ms cubic-bezier(0.16, 1, 0.3, 1), background-color 160ms ease;
}
.control[aria-checked="true"] .thumb {
  background: var(--primary-foreground);
  transform: translateX(16px);
}
.label {
  line-height: 1.35;
}
`;

const CHECKBOX_CSS = `${SHARED_SHADOW_RESET}
:host {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  user-select: none;
  font-family: var(--font-sans);
  font-size: 13px;
  color: var(--foreground);
  vertical-align: middle;
}
:host([disabled]) {
  opacity: 0.48;
  cursor: not-allowed;
  pointer-events: none;
}
.box {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  padding: 0;
  border: 1px solid var(--input);
  border-radius: 5px;
  background: color-mix(in oklab, var(--background) 85%, var(--card));
  color: var(--primary-foreground);
  cursor: inherit;
  flex-shrink: 0;
  transition: background-color 130ms ease, border-color 130ms ease, box-shadow 130ms ease;
}
:host(:hover:not([disabled])) .box {
  border-color: color-mix(in oklab, var(--input) 55%, var(--foreground));
}
.box[aria-checked="true"],
.box[aria-checked="mixed"] {
  background: var(--primary);
  border-color: transparent;
}
.icon {
  opacity: 0;
  transform: scale(0.75);
  transition: opacity 120ms ease, transform 120ms cubic-bezier(0.16, 1, 0.3, 1);
}
.box[aria-checked="true"] .icon-check,
.box[aria-checked="mixed"] .icon-dash {
  opacity: 1;
  transform: scale(1);
}
.box:not([aria-checked="mixed"]) .icon-dash { display: none; }
.box[aria-checked="mixed"] .icon-check { display: none; }
.label {
  line-height: 1.35;
}
`;

export class FlSwitchElement extends HTMLElement {
  static formAssociated = true;
  static observedAttributes = ["checked", "disabled", "name", "value", "aria-label"];

  #internals: ElementInternals | null = null;
  #btn: HTMLButtonElement;
  #checked = false;
  #defaultChecked?: boolean;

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
    adoptStyles(shadow, SWITCH_CSS);

    this.#btn = document.createElement("button");
    this.#btn.type = "button";
    this.#btn.className = "control";
    this.#btn.part.add("control");
    this.#btn.setAttribute("role", "switch");
    this.#btn.setAttribute("aria-checked", "false");

    const thumb = document.createElement("span");
    thumb.className = "thumb";
    thumb.part.add("thumb");
    this.#btn.appendChild(thumb);

    const label = document.createElement("span");
    label.className = "label";
    label.appendChild(document.createElement("slot"));

    shadow.append(this.#btn, label);

    this.addEventListener("click", (e) => {
      if (this.disabled) return;
      e.preventDefault();
      this.#toggle();
    });
  }

  connectedCallback(): void {
    this.#defaultChecked ??= this.hasAttribute("checked");
    this.#sync();
  }

  attributeChangedCallback(name: string, _oldVal: string | null, newVal: string | null): void {
    if (name === "checked") this.#checked = newVal !== null;
    this.#sync();
  }

  formResetCallback(): void {
    this.checked = this.#defaultChecked ?? false;
  }

  formDisabledCallback(disabled: boolean): void {
    this.#btn.disabled = disabled;
  }

  get checked(): boolean {
    return this.#checked;
  }

  set checked(v: boolean) {
    const next = Boolean(v);
    if (this.#checked !== next) {
      this.#checked = next;
      this.toggleAttribute("checked", next);
      this.#sync();
    }
  }

  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }

  set disabled(v: boolean) {
    this.toggleAttribute("disabled", Boolean(v));
  }

  get name(): string {
    return this.getAttribute("name") ?? "";
  }

  set name(v: string) {
    this.setAttribute("name", v);
  }

  get value(): string {
    return this.getAttribute("value") ?? "on";
  }

  set value(v: string) {
    this.setAttribute("value", v);
  }

  override focus(options?: FocusOptions): void {
    this.#btn.focus(options);
  }

  #toggle(): void {
    this.#checked = !this.#checked;
    this.toggleAttribute("checked", this.#checked);
    this.#sync();
    this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    this.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  }

  #sync(): void {
    this.#btn.disabled = this.disabled;
    this.#btn.setAttribute("aria-checked", this.#checked ? "true" : "false");
    const label = this.getAttribute("aria-label") ?? (this.textContent ?? "").trim();
    if (label) this.#btn.setAttribute("aria-label", label);
    this.#internals?.setFormValue(this.#checked ? this.value : null);
  }
}

export class FlCheckboxElement extends HTMLElement {
  static formAssociated = true;
  static observedAttributes = ["checked", "indeterminate", "disabled", "name", "value", "aria-label"];

  #internals: ElementInternals | null = null;
  #btn: HTMLButtonElement;
  #checked = false;
  #defaultChecked?: boolean;
  #indeterminate = false;
  #defaultIndeterminate?: boolean;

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
    adoptStyles(shadow, CHECKBOX_CSS);

    this.#btn = document.createElement("button");
    this.#btn.type = "button";
    this.#btn.className = "box";
    this.#btn.part.add("box");
    this.#btn.setAttribute("role", "checkbox");
    this.#btn.setAttribute("aria-checked", "false");

    const checkIcon = createSvg('<path d="M20 6 9 17l-5-5"/>', 12, 'class="icon icon-check" stroke-width="2.8"');
    const dashIcon = createSvg('<path d="M5 12h14"/>', 12, 'class="icon icon-dash" stroke-width="2.8"');
    this.#btn.append(checkIcon, dashIcon);

    const label = document.createElement("span");
    label.className = "label";
    label.appendChild(document.createElement("slot"));

    shadow.append(this.#btn, label);

    this.addEventListener("click", (e) => {
      if (this.disabled) return;
      e.preventDefault();
      this.#toggle();
    });
  }

  connectedCallback(): void {
    this.#defaultChecked ??= this.hasAttribute("checked");
    this.#defaultIndeterminate ??= this.hasAttribute("indeterminate");
    this.#sync();
  }

  attributeChangedCallback(name: string, _oldVal: string | null, newVal: string | null): void {
    if (name === "checked") this.#checked = newVal !== null;
    else if (name === "indeterminate") this.#indeterminate = newVal !== null;
    this.#sync();
  }

  formResetCallback(): void {
    this.indeterminate = this.#defaultIndeterminate ?? false;
    this.checked = this.#defaultChecked ?? false;
  }

  formDisabledCallback(disabled: boolean): void {
    this.#btn.disabled = disabled;
  }

  get checked(): boolean {
    return this.#checked;
  }

  set checked(v: boolean) {
    const next = Boolean(v);
    this.#checked = next;
    this.toggleAttribute("checked", next);
    this.#sync();
  }

  get indeterminate(): boolean {
    return this.#indeterminate;
  }

  set indeterminate(v: boolean) {
    this.#indeterminate = Boolean(v);
    this.toggleAttribute("indeterminate", this.#indeterminate);
    this.#sync();
  }

  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }

  set disabled(v: boolean) {
    this.toggleAttribute("disabled", Boolean(v));
  }

  get name(): string {
    return this.getAttribute("name") ?? "";
  }

  set name(v: string) {
    this.setAttribute("name", v);
  }

  get value(): string {
    return this.getAttribute("value") ?? "on";
  }

  set value(v: string) {
    this.setAttribute("value", v);
  }

  override focus(options?: FocusOptions): void {
    this.#btn.focus(options);
  }

  #toggle(): void {
    this.#indeterminate = false;
    this.removeAttribute("indeterminate");
    this.#checked = !this.#checked;
    this.toggleAttribute("checked", this.#checked);
    this.#sync();
    this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    this.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  }

  #sync(): void {
    this.#btn.disabled = this.disabled;
    const state = this.#indeterminate ? "mixed" : this.#checked ? "true" : "false";
    this.#btn.setAttribute("aria-checked", state);
    const label = this.getAttribute("aria-label") ?? (this.textContent ?? "").trim();
    if (label) this.#btn.setAttribute("aria-label", label);
    this.#internals?.setFormValue(this.#checked ? this.value : null);
  }
}

export function registerToggleElements(): void {
  defineElement("fl-switch", FlSwitchElement);
  defineElement("fl-checkbox", FlCheckboxElement);
}
