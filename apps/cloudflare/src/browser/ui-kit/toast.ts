import { createSvg, nextUid, safeHidePopover, safeShowPopover } from "./shared.ts";

export type FlToastVariant = "default" | "success" | "warning" | "error";

export interface FlToastOptions {
  title: string;
  description?: string;
  variant?: FlToastVariant;
  duration?: number;
  /** Optional extra CSS class(es) applied to the toast element. */
  className?: string;
}

export interface FlToastHandle {
  id: string;
  dismiss(): void;
}

const VARIANT_ICONS: Record<FlToastVariant, string> = {
  default: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  success: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  warning: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  error: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
};

const FALLBACK_TOAST_CSS = `
[data-fl-toast-region]{position:fixed;inset:auto 16px 16px auto;margin:0;padding:0;border:0;background:transparent;overflow:visible;display:flex;flex-direction:column;align-items:flex-end;gap:8px;max-width:min(380px,calc(100vw - 32px));pointer-events:none}
[data-fl-toast-region]:not(:popover-open){display:none}
.fl-toast{pointer-events:auto;display:flex;align-items:flex-start;gap:10px;width:100%;min-width:240px;padding:11px 13px;border-radius:var(--radius,10px);border:1px solid var(--border,#333);background:var(--popover,#1f1f24);color:var(--popover-foreground,#f4f4f6);box-shadow:0 12px 32px rgba(0,0,0,.35);font-size:13px;line-height:1.4}
.fl-toast-icon{flex-shrink:0;width:16px;height:16px;margin-top:1px;display:inline-flex;align-items:center;justify-content:center}
.fl-toast-content{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.fl-toast-title{font-weight:500}
.fl-toast-description{font-size:12px;color:var(--muted-foreground,#999)}
.fl-toast-close{flex-shrink:0;width:22px;height:22px;border:0;border-radius:5px;background:transparent;color:inherit;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;opacity:.7}
.fl-toast-close:hover{opacity:1}
`;

function ensureToastRegion(): HTMLDivElement {
  if (!document.getElementById("fl-toast-fallback-style") && !document.querySelector('link[href*="ui.css"]')) {
    const style = document.createElement("style");
    style.id = "fl-toast-fallback-style";
    style.textContent = FALLBACK_TOAST_CSS;
    document.head.appendChild(style);
  }
  let region = document.querySelector<HTMLDivElement>("[data-fl-toast-region]");
  if (!region) {
    region = document.createElement("div");
    region.setAttribute("data-fl-toast-region", "");
    region.setAttribute("popover", "manual");
    region.setAttribute("aria-live", "polite");
    region.setAttribute("aria-relevant", "additions removals");
    document.body.appendChild(region);
  }
  return region;
}

/** Display a crisp Top Layer toast notification. */
export function flToast(input: string | FlToastOptions): FlToastHandle {
  const opts: FlToastOptions = typeof input === "string" ? { title: input } : input;
  const variant: FlToastVariant = opts.variant ?? "default";
  const duration = opts.duration ?? 3500;
  const id = nextUid("toast");

  const region = ensureToastRegion();
  // Re-open on top of any open <dialog> in the Top Layer.
  safeHidePopover(region);
  safeShowPopover(region);

  const toastEl = document.createElement("div");
  toastEl.id = id;
  toastEl.className = ["fl-toast", `fl-toast-${variant}`, opts.className ?? ""].filter(Boolean).join(" ");
  toastEl.setAttribute("role", variant === "error" ? "alert" : "status");

  const iconWrap = document.createElement("span");
  iconWrap.className = "fl-toast-icon";
  iconWrap.appendChild(createSvg(VARIANT_ICONS[variant], 15));

  const content = document.createElement("div");
  content.className = "fl-toast-content";

  const titleEl = document.createElement("div");
  titleEl.className = "fl-toast-title";
  titleEl.textContent = opts.title;
  content.appendChild(titleEl);

  if (opts.description) {
    const descEl = document.createElement("div");
    descEl.className = "fl-toast-description";
    descEl.textContent = opts.description;
    content.appendChild(descEl);
  }

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "fl-toast-close";
  closeBtn.setAttribute("aria-label", "Dismiss notification");
  closeBtn.appendChild(createSvg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', 13));

  let timer = 0;
  let dismissed = false;

  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    clearTimeout(timer);
    toastEl.remove();
    if (region.childElementCount === 0) safeHidePopover(region);
  };

  closeBtn.addEventListener("click", dismiss);

  const startTimer = () => {
    if (duration > 0 && Number.isFinite(duration)) {
      timer = window.setTimeout(dismiss, duration);
    }
  };
  toastEl.addEventListener("pointerenter", () => clearTimeout(timer));
  toastEl.addEventListener("pointerleave", startTimer);

  toastEl.append(iconWrap, content, closeBtn);
  region.appendChild(toastEl);
  startTimer();

  return { id, dismiss };
}
