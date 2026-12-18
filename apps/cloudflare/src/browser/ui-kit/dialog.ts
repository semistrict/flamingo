import { adoptStyles, createSvg, defineElement, SHARED_SHADOW_RESET } from "./shared.ts";

const DIALOG_CSS = `${SHARED_SHADOW_RESET}
dialog {
  width: min(var(--fl-dialog-width, 520px), calc(100vw - 28px));
  max-height: calc(100dvh - 40px);
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--card);
  color: var(--card-foreground);
  box-shadow:
    0 24px 64px color-mix(in oklch, black 48%, transparent),
    0 4px 16px color-mix(in oklch, black 22%, transparent);
  overflow: hidden;
  font-family: var(--font-sans);
}
dialog::backdrop {
  background: color-mix(in oklch, black 56%, transparent);
  backdrop-filter: blur(4px);
}
dialog[open] {
  display: flex;
  flex-direction: column;
  animation: fl-dialog-in 160ms cubic-bezier(0.16, 1, 0.3, 1);
}
@keyframes fl-dialog-in {
  from { opacity: 0; transform: translateY(6px) scale(0.975); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
.header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 18px 12px;
  border-bottom: 1px solid var(--border);
}
.header[hidden] { display: none; }
.head-text {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
::slotted([slot="title"]) {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--card-foreground);
}
::slotted([slot="description"]) {
  margin: 0;
  font-size: 13px;
  line-height: 1.45;
  color: var(--muted-foreground);
}
.close-btn {
  flex-shrink: 0;
  width: 28px;
  height: 28px;
  margin: -4px -6px 0 0;
  padding: 0;
  border: 0;
  border-radius: calc(var(--radius) - 4px);
  background: transparent;
  color: var(--muted-foreground);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.close-btn:hover {
  background: var(--accent);
  color: var(--accent-foreground);
}
.close-btn[hidden] { display: none; }
.body {
  padding: 16px 18px;
  overflow-y: auto;
  flex: 1;
  min-height: 0;
}
.body.flush {
  padding: 0;
}
.footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px;
  border-top: 1px solid var(--border);
}
.footer[hidden] { display: none; }
`;

export class FlDialogElement extends HTMLElement {
  static observedAttributes = ["open", "hide-close", "flush"];

  #dialog: HTMLDialogElement;
  #header: HTMLDivElement;
  #body: HTMLDivElement;
  #footer: HTMLDivElement;
  #closeBtn: HTMLButtonElement;
  #titleSlot: HTMLSlotElement;
  #descSlot: HTMLSlotElement;
  #footerSlot: HTMLSlotElement;

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    adoptStyles(shadow, DIALOG_CSS);

    this.#dialog = document.createElement("dialog");
    this.#dialog.part.add("dialog");

    this.#header = document.createElement("div");
    this.#header.className = "header";
    const headText = document.createElement("div");
    headText.className = "head-text";
    this.#titleSlot = document.createElement("slot");
    this.#titleSlot.name = "title";
    this.#descSlot = document.createElement("slot");
    this.#descSlot.name = "description";
    headText.append(this.#titleSlot, this.#descSlot);

    this.#closeBtn = document.createElement("button");
    this.#closeBtn.type = "button";
    this.#closeBtn.className = "close-btn";
    this.#closeBtn.setAttribute("aria-label", "Close dialog");
    this.#closeBtn.appendChild(createSvg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', 15));
    this.#closeBtn.addEventListener("click", () => this.close());
    this.#header.append(headText, this.#closeBtn);

    this.#body = document.createElement("div");
    this.#body.className = "body";
    this.#body.appendChild(document.createElement("slot"));

    this.#footer = document.createElement("div");
    this.#footer.className = "footer";
    this.#footerSlot = document.createElement("slot");
    this.#footerSlot.name = "footer";
    this.#footer.appendChild(this.#footerSlot);

    this.#dialog.append(this.#header, this.#body, this.#footer);
    shadow.appendChild(this.#dialog);

    this.#titleSlot.addEventListener("slotchange", () => this.#syncChrome());
    this.#descSlot.addEventListener("slotchange", () => this.#syncChrome());
    this.#footerSlot.addEventListener("slotchange", () => this.#syncChrome());

    this.#dialog.addEventListener("cancel", (e) => {
      if (this.hasAttribute("static")) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      this.close();
    });

    this.#dialog.addEventListener("click", (e) => {
      if (e.target === this.#dialog && !this.hasAttribute("static")) {
        this.close();
      }
    });
  }

  connectedCallback(): void {
    this.#syncChrome();
    if (this.hasAttribute("open")) this.#syncOpen(true);
  }

  disconnectedCallback(): void {
    if (this.#dialog.open) this.#dialog.close();
  }

  attributeChangedCallback(name: string, _oldVal: string | null, newVal: string | null): void {
    if (name === "open") {
      this.#syncOpen(newVal !== null);
    } else if (name === "hide-close" || name === "flush") {
      this.#syncChrome();
    }
  }

  get open(): boolean {
    return this.hasAttribute("open");
  }

  set open(v: boolean) {
    this.toggleAttribute("open", Boolean(v));
  }

  show(): void {
    this.open = true;
  }

  close(): void {
    const wasOpen = this.open || this.#dialog.open;
    if (this.#dialog.open) this.#dialog.close();
    if (this.hasAttribute("open")) this.removeAttribute("open");
    if (wasOpen) {
      this.dispatchEvent(new CustomEvent("fl-close", { bubbles: true, composed: true }));
      this.dispatchEvent(new Event("close", { bubbles: true, composed: true }));
    }
  }

  #syncOpen(shouldOpen: boolean): void {
    if (shouldOpen) {
      if (!this.#dialog.open && this.isConnected) {
        if (typeof this.#dialog.showModal === "function") {
          try {
            this.#dialog.showModal();
          } catch {
            this.#dialog.setAttribute("open", "");
          }
        } else {
          this.#dialog.setAttribute("open", "");
        }
      }
    } else if (this.#dialog.open) {
      this.#dialog.close();
    }
  }

  #syncChrome(): void {
    const hasTitle = this.#titleSlot.assignedNodes({ flatten: true }).length > 0;
    const hasDesc = this.#descSlot.assignedNodes({ flatten: true }).length > 0;
    const hasFooter = this.#footerSlot.assignedNodes({ flatten: true }).length > 0;
    const hideClose = this.hasAttribute("hide-close");
    this.#closeBtn.hidden = hideClose;
    this.#header.hidden = !hasTitle && !hasDesc;
    this.#footer.hidden = !hasFooter;
    this.#body.classList.toggle("flush", this.hasAttribute("flush"));
  }
}

export interface FlConfirmOptions {
  title?: string;
  description?: string;
  confirmText?: string;
  cancelText?: string;
  destructive?: boolean;
}

/** Imperative themed confirmation dialog replacing `window.confirm()`. */
export function flConfirm(options: FlConfirmOptions | string = {}): Promise<boolean> {
  const opts: FlConfirmOptions = typeof options === "string" ? { title: options } : options;
  const {
    title = "Are you sure?",
    description,
    confirmText = "Confirm",
    cancelText = "Cancel",
    destructive = false,
  } = opts;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const dialog = document.createElement("fl-dialog") as FlDialogElement;
    dialog.style.setProperty("--fl-dialog-width", "420px");
    dialog.setAttribute("flush", "");

    const titleEl = document.createElement("span");
    titleEl.slot = "title";
    titleEl.textContent = title;
    dialog.appendChild(titleEl);

    if (description) {
      const descEl = document.createElement("p");
      descEl.slot = "description";
      descEl.textContent = description;
      dialog.appendChild(descEl);
    }

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.slot = "footer";
    cancelBtn.className = "fl-btn fl-btn-ghost";
    cancelBtn.textContent = cancelText;

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.slot = "footer";
    confirmBtn.className = destructive ? "fl-btn fl-btn-destructive" : "fl-btn fl-btn-primary";
    confirmBtn.textContent = confirmText;

    const finish = (accepted: boolean) => {
      if (settled) return;
      settled = true;
      dialog.close();
      dialog.remove();
      resolve(accepted);
    };

    cancelBtn.addEventListener("click", () => finish(false));
    confirmBtn.addEventListener("click", () => finish(true));
    dialog.addEventListener("fl-close", () => finish(false));

    dialog.append(cancelBtn, confirmBtn);
    document.body.appendChild(dialog);
    dialog.show();

    queueMicrotask(() => {
      (destructive ? cancelBtn : confirmBtn).focus();
    });
  });
}

export function registerDialogElements(): void {
  defineElement("fl-dialog", FlDialogElement);
}
