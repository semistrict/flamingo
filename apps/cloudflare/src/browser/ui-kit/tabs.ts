import { adoptStyles, defineElement, nextUid, SHARED_SHADOW_RESET } from "./shared.ts";

const TABS_CSS = `${SHARED_SHADOW_RESET}
:host {
  display: block;
  font-family: var(--font-sans);
}
.tablist {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) - 1px);
  background: var(--muted);
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}
.tablist::-webkit-scrollbar { display: none; }
.panels {
  margin-top: 12px;
}
.panels[hidden] {
  display: none;
}
`;

const TAB_CSS = `${SHARED_SHADOW_RESET}
:host {
  display: inline-flex;
}
:host([disabled]) {
  opacity: 0.45;
  pointer-events: none;
}
.tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 26px;
  padding: 0 10px;
  border: 0;
  border-radius: calc(var(--radius) - 4px);
  background: transparent;
  color: var(--muted-foreground);
  font-family: var(--font-sans);
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  transition: background-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
}
.tab:hover:not(:disabled) {
  color: var(--foreground);
}
:host([selected]) .tab {
  background: var(--card);
  color: var(--card-foreground);
  box-shadow: 0 1px 2px color-mix(in oklch, black 14%, transparent);
}
.tab:disabled {
  cursor: not-allowed;
}
`;

export class FlTabElement extends HTMLElement {
  static observedAttributes = ["value", "disabled", "selected"];

  #btn: HTMLButtonElement;
  #uid = nextUid("tab");

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open", delegatesFocus: true });
    adoptStyles(shadow, TAB_CSS);

    this.#btn = document.createElement("button");
    this.#btn.type = "button";
    this.#btn.className = "tab";
    this.#btn.setAttribute("role", "tab");
    this.#btn.setAttribute("aria-selected", "false");
    this.#btn.tabIndex = -1;
    this.#btn.appendChild(document.createElement("slot"));
    shadow.appendChild(this.#btn);
  }

  connectedCallback(): void {
    if (!this.id) this.id = this.#uid;
    if (!this.hasAttribute("slot") && this.parentElement?.tagName === "FL-TABS") {
      this.setAttribute("slot", "tab");
    }
    this.#sync();
  }

  attributeChangedCallback(): void {
    this.#sync();
  }

  get value(): string {
    return this.getAttribute("value") ?? (this.textContent ?? "").trim();
  }

  set value(v: string) {
    this.setAttribute("value", v);
  }

  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }

  set disabled(v: boolean) {
    this.toggleAttribute("disabled", Boolean(v));
  }

  setSelected(selected: boolean, panelId?: string): void {
    this.toggleAttribute("selected", selected);
    this.#btn.setAttribute("aria-selected", selected ? "true" : "false");
    this.#btn.tabIndex = selected ? 0 : -1;
    if (panelId) this.#btn.setAttribute("aria-controls", panelId);
    else this.#btn.removeAttribute("aria-controls");
  }

  override focus(options?: FocusOptions): void {
    this.#btn.focus(options);
  }

  #sync(): void {
    const selected = this.hasAttribute("selected");
    this.#btn.disabled = this.disabled;
    this.#btn.setAttribute("aria-selected", selected ? "true" : "false");
    this.#btn.tabIndex = selected ? 0 : -1;
  }
}

export class FlTabPanelElement extends HTMLElement {
  #uid = nextUid("panel");

  connectedCallback(): void {
    if (!this.id) this.id = this.#uid;
    if (!this.hasAttribute("role")) this.setAttribute("role", "tabpanel");
    if (!this.hasAttribute("tabindex")) this.setAttribute("tabindex", "0");
  }

  get value(): string {
    return this.getAttribute("value") ?? "";
  }

  set value(v: string) {
    this.setAttribute("value", v);
  }
}

export class FlTabsElement extends HTMLElement {
  static observedAttributes = ["value"];

  #tablist: HTMLDivElement;
  #tabSlot: HTMLSlotElement;
  #panelsWrap: HTMLDivElement;
  #panelSlot: HTMLSlotElement;
  #value = "";

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    adoptStyles(shadow, TABS_CSS);

    this.#tablist = document.createElement("div");
    this.#tablist.className = "tablist";
    this.#tablist.part.add("tablist");
    this.#tablist.setAttribute("role", "tablist");

    this.#tabSlot = document.createElement("slot");
    this.#tabSlot.name = "tab";
    this.#tablist.appendChild(this.#tabSlot);

    this.#panelsWrap = document.createElement("div");
    this.#panelsWrap.className = "panels";
    this.#panelsWrap.part.add("panels");
    this.#panelsWrap.hidden = true;
    this.#panelSlot = document.createElement("slot");
    this.#panelsWrap.appendChild(this.#panelSlot);

    shadow.append(this.#tablist, this.#panelsWrap);

    this.#tabSlot.addEventListener("slotchange", () => this.#sync());
    this.#panelSlot.addEventListener("slotchange", () => this.#sync());
    this.#tablist.addEventListener("click", (e) => this.#onTabClick(e));
    this.#tablist.addEventListener("keydown", (e) => this.#onKeyDown(e));
  }

  connectedCallback(): void {
    if (this.hasAttribute("value")) this.#value = this.getAttribute("value") ?? "";
    for (const child of Array.from(this.children)) {
      if (child.tagName === "FL-TAB" && !child.hasAttribute("slot")) {
        child.setAttribute("slot", "tab");
      }
    }
    this.#sync();
  }

  attributeChangedCallback(name: string, _oldVal: string | null, newVal: string | null): void {
    if (name === "value") {
      this.#value = newVal ?? "";
      this.#sync();
    }
  }

  get value(): string {
    return this.#value;
  }

  set value(next: string) {
    const str = next == null ? "" : String(next);
    if (this.#value !== str) {
      this.#value = str;
      this.#sync();
    }
  }

  #tabs(): FlTabElement[] {
    return Array.from(this.children).filter((el): el is FlTabElement => el.tagName === "FL-TAB");
  }

  #panels(): FlTabPanelElement[] {
    return Array.from(this.children).filter((el): el is FlTabPanelElement => el.tagName === "FL-TAB-PANEL");
  }

  #sync(): void {
    const tabs = this.#tabs();
    const panels = this.#panels();
    this.#panelsWrap.hidden = panels.length === 0;

    if (!this.#value || !tabs.some((t) => t.value === this.#value)) {
      const first = tabs.find((t) => !t.disabled);
      if (first) this.#value = first.value;
    }

    const panelByValue = new Map<string, FlTabPanelElement>();
    for (const panel of panels) panelByValue.set(panel.value, panel);

    for (const tab of tabs) {
      const active = tab.value === this.#value;
      const panel = panelByValue.get(tab.value);
      tab.setSelected(active, panel?.id);
      if (panel) {
        panel.hidden = !active;
        if (tab.id) panel.setAttribute("aria-labelledby", tab.id);
      }
    }
  }

  #selectTab(tab: FlTabElement, focusTab = false): void {
    if (tab.disabled) return;
    const changed = this.#value !== tab.value;
    this.#value = tab.value;
    this.#sync();
    if (focusTab) tab.focus();
    if (changed) {
      this.dispatchEvent(new CustomEvent("change", { bubbles: true, composed: true, detail: { value: this.#value } }));
    }
  }

  #onTabClick(e: Event): void {
    const tab = (e.target as Element | null)?.closest("fl-tab") as FlTabElement | null;
    if (tab && tab.parentElement === this) this.#selectTab(tab);
  }

  #onKeyDown(e: KeyboardEvent): void {
    const enabled = this.#tabs().filter((t) => !t.disabled);
    if (enabled.length === 0) return;
    const currentIdx = enabled.findIndex((t) => t.value === this.#value);
    let nextIdx = -1;
    if (e.key === "ArrowRight") nextIdx = (currentIdx + 1) % enabled.length;
    else if (e.key === "ArrowLeft") nextIdx = (currentIdx - 1 + enabled.length) % enabled.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = enabled.length - 1;
    else return;

    e.preventDefault();
    this.#selectTab(enabled[nextIdx]!, true);
  }
}

export function registerTabsElements(): void {
  defineElement("fl-tab", FlTabElement);
  defineElement("fl-tab-panel", FlTabPanelElement);
  defineElement("fl-tabs", FlTabsElement);
}
