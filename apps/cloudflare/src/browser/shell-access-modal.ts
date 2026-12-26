import { throwHttpError } from "@flamingo/client";
import {
  FlamingoError, isValidApiId, toFlamingoError,
  type ApiAccessContext, type ApiAccessRequestOptions, type ApiApproveBody,
  type ApiPersonalConnectBody, type ApiRequestAdminBody, type SiteApiStatus,
  type ThemeAppearance,
} from "@flamingo/protocol";
import type { ShellAccess } from "./shell/access.ts";
import { connectionSetupFrame, type ConnectionSetupFrame } from "./shell/connection-setup.ts";
import { buildPersonalConnectionSection, PERSONAL_SECTION_STYLES } from "./shell-access-personal.ts";

/**
 * Spoof-proof Flamingo Shell Connection Access Modal (`<flamingo-access-modal>`).
 * Mounted in the parent Flamingo Shell frame inside Shadow DOM; all untrusted strings
 * (including the page's optional `reason`) are rendered strictly via `textContent`.
 */

export interface OpenAccessModalParams {
  access: ShellAccess;
  apiBase: string;
  databaseName: string;
  apiId: string;
  options?: ApiAccessRequestOptions;
  appearance: ThemeAppearance;
  /** The provider's sign-in, in a window of its own; stops waiting for it on `signal`. */
  connect: (signal: AbortSignal) => Promise<void>;
}

interface ActiveModal {
  promise: Promise<SiteApiStatus>;
  setAppearance(pref: ThemeAppearance): void;
  dismiss(): void;
}

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), summary, iframe, [tabindex]:not([tabindex="-1"], .focus-return)';
const LIGHT = `color-scheme:light;--b:rgba(15,23,42,.48);--bg:#fff;--sf:#f5f6fa;--sfh:#eceef6;--fg:#141726;--mu:#5b6178;--bd:rgba(15,23,42,.12);--bds:rgba(15,23,42,.22);--pr:var(--primary,#d6336c);--prh:color-mix(in oklch,var(--pr) 90%,#000);--ib:rgba(2,132,199,.08);--ibd:rgba(2,132,199,.24);--ifg:#0369a1;--sb:rgba(5,150,105,.09);--sbd:rgba(5,150,105,.28);--sfg:#047857;--wb:rgba(217,119,6,.1);--wbd:rgba(217,119,6,.34);--wfg:#b45309;--db:rgba(220,38,38,.08);--dbd:rgba(220,38,38,.28);--dfg:#b91c1c;--sh:0 24px 64px rgba(15,23,42,.22),0 0 0 1px rgba(15,23,42,.08);`;
const STYLES = `:host{all:initial;color-scheme:dark;--b:rgba(7,8,15,.72);--bg:#141624;--sf:#1b1e30;--sfh:#23273d;--fg:#f4f4f8;--mu:#9a9fb8;--bd:rgba(255,255,255,.12);--bds:rgba(255,255,255,.22);--pr:var(--primary,#e5487f);--prh:color-mix(in oklch,var(--pr) 88%,#fff);--ib:rgba(56,189,248,.1);--ibd:rgba(56,189,248,.28);--ifg:#bae6fd;--sb:rgba(52,211,153,.12);--sbd:rgba(52,211,153,.32);--sfg:#6ee7b7;--wb:rgba(251,191,36,.12);--wbd:rgba(251,191,36,.36);--wfg:#fcd34d;--db:rgba(248,113,113,.12);--dbd:rgba(248,113,113,.34);--dfg:#fca5a5;--sh:0 24px 64px rgba(0,0,0,.55),0 0 0 1px rgba(255,255,255,.06);--r:min(var(--radius,14px),16px);position:fixed;inset:0;z-index:2147483002;font:13.5px/1.5 var(--font-sans,-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif);color:var(--fg)}
@media (prefers-color-scheme:light){:host(:not([data-flamingo-appearance="dark"])){${LIGHT}}}
:host([data-flamingo-appearance="light"]){${LIGHT}}
*,*::before,*::after{box-sizing:border-box}
.backdrop{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;padding:16px;background:var(--b);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);animation:fi 140ms ease-out}
.dialog{width:100%;max-width:460px;max-height:min(620px,calc(100dvh - 32px));display:flex;flex-direction:column;background:var(--bg);color:var(--fg);border:1px solid var(--bd);border-radius:var(--r);box-shadow:var(--sh);overflow:hidden;outline:none;animation:fp 160ms cubic-bezier(.16,1,.3,1)}
@keyframes fi{from{opacity:0}to{opacity:1}}@keyframes fp{from{opacity:0;transform:translateY(8px) scale(.985)}to{opacity:1;transform:none}}@keyframes sp{to{transform:rotate(360deg)}}
.header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px 18px 14px;border-bottom:1px solid var(--bd)}
.header-main,.check-text,.row{min-width:0;display:flex;flex-direction:column;gap:4px}
.badge{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;font-weight:600;color:var(--pr)}.shield{width:14px;height:14px;flex-shrink:0}
.title{margin:0;font-size:16px;font-weight:650;line-height:1.3;letter-spacing:-.015em;overflow-wrap:anywhere}
.sub,.check-desc{margin:0;font-size:12px;color:var(--mu);overflow-wrap:anywhere}
.close{all:unset;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:8px;color:var(--mu);font-size:18px;line-height:1;cursor:pointer;flex-shrink:0}
.close:hover{background:var(--sfh);color:var(--fg)}
.body{padding:16px 18px;overflow-y:auto;display:flex;flex-direction:column;gap:14px;min-height:0}
.dialog.setup{max-width:680px;max-height:min(880px,calc(100dvh - 32px))}.dialog.setup .body{flex-shrink:0}
.setup-frame{display:block;width:100%;height:0;min-height:0;flex:0 1 auto;border:0;border-top:1px solid var(--bd)}.setup-frame:not([style*="height"]){visibility:hidden;border:0}
.footer:empty{display:none}
.note,.card{padding:11px 13px;border-radius:10px;background:var(--sf);border:1px solid var(--bd);display:flex;flex-direction:column;gap:8px}
.note{border-left:3px solid var(--bds);gap:3px}
.label{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--mu)}
.note p,.copy{margin:0;overflow-wrap:anywhere;white-space:pre-wrap}
.pills{display:flex;flex-wrap:wrap;gap:6px}
.pill{padding:2px 8px;border-radius:999px;background:var(--bg);border:1px solid var(--bd);font:11.5px/1.4 var(--font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);max-width:100%;overflow-wrap:anywhere}
.callout{padding:10px 12px;border-radius:10px;font-size:12.5px;line-height:1.45;border:1px solid var(--ibd);background:var(--ib);color:var(--ifg)}
.callout.success{border-color:var(--sbd);background:var(--sb);color:var(--sfg)}.callout.warning{border-color:var(--wbd);background:var(--wb);color:var(--wfg)}.callout.danger{border-color:var(--dbd);background:var(--db);color:var(--dfg)}
.check{display:flex;align-items:flex-start;gap:9px;padding:10px 12px;border-radius:10px;background:var(--sf);border:1px solid var(--bd);cursor:pointer;user-select:none}
.check input{margin-top:2px;width:15px;height:15px;accent-color:var(--pr);cursor:pointer;flex-shrink:0}.check-title{font-size:13px;font-weight:550}
.loading{display:flex;align-items:center;gap:10px;padding:14px 2px;color:var(--mu);font-size:13px}
.spinner{width:16px;height:16px;border-radius:999px;border:2px solid var(--bds);border-top-color:var(--pr);animation:sp 680ms linear infinite;flex-shrink:0}
.footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;padding:12px 18px 14px;border-top:1px solid var(--bd);background:color-mix(in oklch,var(--sf) 45%,var(--bg))}
.btn{all:unset;display:inline-flex;align-items:center;justify-content:center;padding:7px 14px;border-radius:9px;font-size:13px;font-weight:600;line-height:1.3;cursor:pointer;white-space:nowrap;transition:background 120ms,opacity 120ms}
.btn:disabled{opacity:.5;cursor:not-allowed}.btn-primary{background:var(--pr);color:#fff}.btn-primary:hover:not(:disabled){background:var(--prh)}
.btn-secondary{background:var(--sf);color:var(--fg);border:1px solid var(--bds)}.btn-secondary:hover:not(:disabled){background:var(--sfh)}
.btn-ghost{color:var(--mu);padding:7px 10px}.btn-ghost:hover:not(:disabled){background:var(--sfh);color:var(--fg)}
.close:focus-visible,.btn:focus-visible{outline:2px solid var(--pr);outline-offset:2px}
@media (max-width:480px){.backdrop{padding:10px}.header,.body,.footer{padding-left:14px;padding-right:14px}}
${PERSONAL_SECTION_STYLES}`;

let activeModal: ActiveModal | null = null;
const pendingByApi = new Map<string, Promise<SiteApiStatus>>();
let modalQueue: Promise<unknown> = Promise.resolve();
let currentAppearance: ThemeAppearance = "system";

/** Sync light/dark/system appearance onto the currently open modal, if any. */
export function setAccessModalAppearance(appearance: ThemeAppearance): void {
  currentAppearance = appearance;
  activeModal?.setAppearance(appearance);
}

/** Dismiss any open modal (for example, when the sandboxed page unloads). */
export function dismissAccessModal(): void {
  activeModal?.dismiss();
}

/** Open the trusted Flamingo Shell Connection Access modal (coalesced per `apiId`, serialized overall). */
export function openAccessModal(params: OpenAccessModalParams): Promise<SiteApiStatus> {
  if (typeof params.apiId !== "string" || !isValidApiId(params.apiId)) {
    return Promise.reject(new FlamingoError("INVALID_QUERY", "Invalid API identifier.", {
      hint: "Use a valid installed API ID from site.apis.list().",
    }));
  }
  const { apiId } = params;
  const reason = typeof params.options?.reason === "string" ? params.options.reason.trim().slice(0, 240) || undefined : undefined;
  currentAppearance = params.appearance;
  const existing = pendingByApi.get(apiId);
  if (existing) return existing;

  const run = modalQueue
    .then(() => mountModal(params, reason), () => mountModal(params, reason))
    .finally(() => { if (pendingByApi.get(apiId) === run) pendingByApi.delete(apiId); });
  pendingByApi.set(apiId, run);
  modalQueue = run.then(() => undefined, () => undefined);
  return run;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, cls?: string, text?: string, attrs?: Record<string, string>,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  if (attrs) for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function makeBtn(label: string, variant: "primary" | "secondary" | "ghost", onClick: () => void | Promise<void>): HTMLButtonElement {
  const btn = el("button", `btn btn-${variant}`, label, { type: "button" });
  btn.addEventListener("click", () => void onClick());
  return btn;
}

function shieldIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" })) {
    svg.setAttribute(k, v);
  }
  svg.classList.add("shield");
  for (const d of [
    "M8 1.5L2.75 3.6V7.7C2.75 11.05 4.98 13.86 8 14.75C11.02 13.86 13.25 11.05 13.25 7.7V3.6L8 1.5Z",
    "M5.75 8.15L7.25 9.65L10.4 6.5",
  ]) {
    const p = document.createElementNS(ns, "path");
    for (const [k, v] of Object.entries({
      d, stroke: "currentColor", "stroke-width": "1.4", "stroke-linecap": "round", "stroke-linejoin": "round",
    })) p.setAttribute(k, v);
    svg.append(p);
  }
  return svg;
}

const applyAppearance = (host: HTMLElement, pref: ThemeAppearance) =>
  pref === "dark" || pref === "light" ? host.setAttribute("data-flamingo-appearance", pref) : host.removeAttribute("data-flamingo-appearance");
const titleCase = (v: string) =>
  v.split(/[-_\s]+/).filter(Boolean).map((p) => p[0]!.toUpperCase() + p.slice(1)).join(" ");
const connectionLabel = (ctx: ApiAccessContext) =>
  ctx.providerName?.trim() || ctx.connectionName?.trim() || ctx.apiName?.trim() || titleCase(ctx.apiId);
const errText = (err: unknown) => {
  const flg = toFlamingoError(err);
  return flg.hint ? `${flg.message} ${flg.hint}` : flg.message;
};

function safeUrl(raw: string | null, allowHttps: boolean): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw, location.origin);
    if (parsed.origin === location.origin || (allowHttps && parsed.protocol === "https:")) return parsed.href;
  } catch { /* fall through */ }
  return null;
}

function mountModal(params: OpenAccessModalParams, reason?: string): Promise<SiteApiStatus> {
  const { access, apiBase, apiId, databaseName, connect } = params;
  const apiUrl = `${apiBase}/apis/${encodeURIComponent(apiId)}`;
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const host = document.createElement("flamingo-access-modal");
  applyAppearance(host, currentAppearance);
  const shadow = host.attachShadow({ mode: "open" });

  const backdrop = el("div", "backdrop");
  const dialog = el("div", "dialog", undefined, { role: "dialog", "aria-modal": "true", "aria-label": "Flamingo Connection Access", tabindex: "-1" });
  const header = el("div", "header");
  const headerMain = el("div", "header-main");
  const badge = el("div", "badge");
  badge.append(shieldIcon(), document.createTextNode("Flamingo · Connection Access"));
  const titleEl = el("h2", "title", titleCase(apiId));
  const subEl = el("p", "sub", `For ${databaseName}`);
  headerMain.append(badge, titleEl, subEl);
  const closeBtn = el("button", "close", "×", { type: "button", "aria-label": "Close" });
  header.append(headerMain, closeBtn);

  const bodyEl = el("div", "body");
  const footerEl = el("div", "footer");
  dialog.append(header, bodyEl, footerEl);
  backdrop.append(dialog);
  shadow.append(el("style", undefined, STYLES), backdrop);
  document.body.append(host);

  let settled = false;
  let closing = false;
  let lastAccess: ApiAccessContext | null = null;
  let setupFrame: ConnectionSetupFrame | null = null;
  const closed = new AbortController();
  let resolvePromise!: (status: SiteApiStatus) => void;
  const promise = new Promise<SiteApiStatus>((r) => { resolvePromise = r; });

  async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
    const headers: HeadersInit = init?.body ? { "Content-Type": "application/json" } : {};
    const res = await access.fetch(url, { ...init, headers });
    if (!res.ok) await throwHttpError(res);
    return (await res.json()) as T;
  }

  async function fetchAccess(): Promise<ApiAccessContext> {
    const ctx = await fetchJson<ApiAccessContext>(`${apiUrl}/access`);
    lastAccess = ctx;
    titleEl.textContent = connectionLabel(ctx);
    subEl.textContent = `For ${ctx.siteTitle.trim() || databaseName}`;
    return ctx;
  }

  async function latestStatus(): Promise<SiteApiStatus> {
    try {
      const found = (await fetchJson<{ apis: SiteApiStatus[] }>(`${apiBase}/apis`)).apis.find((a) => a.id === apiId);
      if (found) return found;
    } catch { /* fall back to last snapshot */ }
    return {
      id: apiId, ...(lastAccess?.provider ? { provider: lastAccess.provider } : {}),
      name: lastAccess?.apiName ?? null, hosts: lastAccess?.hosts ?? [], auth: lastAccess?.auth ?? "connection",
      tokens: lastAccess?.tokens ?? null, connected: lastAccess?.connected ?? null,
      connectUrl: lastAccess?.connectUrl ?? null, connectionName: lastAccess?.connectionName ?? null,
      grantState: lastAccess?.grantState ?? "needs_setup",
    };
  }

  async function closeModal(): Promise<void> {
    if (settled || closing) return;
    closing = true;
    closed.abort();
    const status = await latestStatus();
    if (settled) return;
    settled = true;
    document.removeEventListener("keydown", onKeyDown, true);
    leaveSetupForm();
    host.remove();
    if (activeModal?.promise === promise) activeModal = null;
    prevFocus?.focus();
    resolvePromise(status);
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (e.key === "Escape") { e.preventDefault(); void closeModal(); return; }
    if (e.key !== "Tab") return;
    const nodes = [...shadow.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (!nodes.length) return;
    const active = shadow.activeElement as HTMLElement | null;
    if (e.shiftKey && (!active || active === nodes[0] || active === dialog)) { e.preventDefault(); nodes.at(-1)!.focus(); }
    else if (!e.shiftKey && active === nodes.at(-1)) { e.preventDefault(); nodes[0]!.focus(); }
  }

  document.addEventListener("keydown", onKeyDown, true);
  closeBtn.addEventListener("click", () => void closeModal());
  backdrop.addEventListener("click", (e) => { if (e.target === backdrop && !setupFrame) void closeModal(); });
  activeModal = { promise, setAppearance: (p) => { applyAppearance(host, p); setupFrame?.setAppearance(p); }, dismiss: () => void closeModal() };

  function leaveSetupForm(): void {
    setupFrame?.remove();
    setupFrame = null;
    dialog.classList.remove("setup");
    shadow.querySelector(".focus-return")?.remove();
  }

  function showLoading(text: string): void {
    const row = el("div", "loading");
    row.append(el("span", "spinner"), el("span", undefined, text));
    bodyEl.append(row);
  }

  function resetBody(): HTMLDivElement {
    leaveSetupForm();
    bodyEl.replaceChildren();
    footerEl.replaceChildren();
    if (reason) {
      const note = el("div", "note");
      note.append(el("span", "label", "App's note"), el("p", undefined, reason));
      bodyEl.append(note);
    }
    return el("div");
  }

  function appendMetaCard(rows: Array<[string, string[]]>): void {
    const valid = rows.filter(([, vals]) => vals.length > 0);
    if (!valid.length) return;
    const card = el("div", "card");
    for (const [label, vals] of valid) {
      const row = el("div", "row");
      const pills = el("div", "pills");
      for (const v of vals) pills.append(el("span", "pill", v));
      row.append(el("span", "label", label), pills);
      card.append(row);
    }
    bodyEl.append(card);
  }

  async function runAction(btn: HTMLButtonElement, busyText: string, statusEl: HTMLElement, fn: () => Promise<void>): Promise<void> {
    const orig = btn.textContent ?? "";
    btn.disabled = true; btn.textContent = busyText; statusEl.replaceChildren();
    try { await fn(); }
    catch (err) {
      btn.disabled = false; btn.textContent = orig;
      statusEl.replaceChildren(el("div", "callout danger", errText(err)));
    }
  }

  function askAdminBtn(statusEl: HTMLElement, variant: "primary" | "secondary" = "primary"): HTMLButtonElement {
    const btn = makeBtn("Ask an admin", variant, () => runAction(btn, "Sending request…", statusEl, async () => {
      const body: ApiRequestAdminBody = reason ? { reason } : {};
      await fetchJson(`${apiUrl}/request-admin`, { method: "POST", body: JSON.stringify(body) });
      btn.textContent = "Request sent";
      statusEl.append(el("div", "callout success", "Admins notified in Inbox."));
    }));
    return btn;
  }

  function appendPersonalSection(
    ctx: ApiAccessContext,
    dbTitle: string,
    statusEl: HTMLElement,
    opts?: { target?: HTMLElement; buttonVariant?: "primary" | "secondary" },
  ): HTMLElement | null {
    const built = buildPersonalConnectionSection(
      ctx,
      dbTitle,
      statusEl,
      {
        el,
        makeBtn,
        safeUrl,
        connectionLabel,
        runAction,
        postPersonalConnect: (body: ApiPersonalConnectBody) =>
          fetchJson<ApiAccessContext>(`${apiUrl}/personal-connect`, {
            method: "POST",
            body: JSON.stringify(body),
          }),
        onConnected: async (next) => {
          lastAccess = next;
          await route(next, true);
        },
        onConflict: async (notice) => {
          const next = await fetchAccess();
          await route(next, false, notice);
        },
      },
      opts?.buttonVariant ? { buttonVariant: opts.buttonVariant } : undefined,
    );
    if (!built) return null;
    (opts?.target ?? bodyEl).append(built.container);
    return built.primaryFocus;
  }

  function openSettingsBtn(ctx: ApiAccessContext, label: string, variant: "primary" | "secondary" | "ghost", onOpened?: () => void): HTMLButtonElement {
    return makeBtn(label, variant, () => {
      window.open(safeUrl(ctx.setupUrl || "/console/settings/connections", true) ?? new URL("/console/settings/connections", location.origin).href, "_blank", "noopener");
      onOpened?.();
    });
  }

  /** The Console's own form, right here. Once it has made the connection, what is left is to approve this site's access. */
  function renderSetupForm(ctx: ApiAccessContext, url: string, cancel: () => void): void {
    resetBody();
    const db = ctx.siteTitle.trim() || databaseName;
    const label = connectionLabel(ctx);
    bodyEl.append(el("p", "copy", `Your organization has not connected ${label} yet. Set it up here so ${db} can use it.`));
    showLoading("Loading setup…");
    footerEl.append(makeBtn("Cancel", "ghost", cancel), openSettingsBtn(ctx, "Open in Settings instead", "secondary"));
    setupFrame = connectionSetupFrame({
      url,
      title: `Set up ${label}`,
      appearance: currentAppearance,
      onShown: () => {
        bodyEl.querySelector(".loading")?.remove();
        footerEl.replaceChildren();
        setupFrame?.element.focus();
      },
      onSaved: () => void load(true),
      onCancel: cancel,
    });
    // Tabbing past the end of the form comes back to the top of the dialog, not to the page behind it.
    const focusReturn = el("span", "focus-return", undefined, { tabindex: "0" });
    focusReturn.addEventListener("focus", () => closeBtn.focus());
    dialog.classList.add("setup");
    bodyEl.after(setupFrame.element);
    dialog.append(focusReturn);
  }

  function renderNeedsSetup(ctx: ApiAccessContext, notice?: string): void {
    const hasPersonal = Boolean(ctx.personalConnection?.supported);
    const formUrl = ctx.canSetup ? safeUrl(ctx.setupFormUrl, true) : null;
    // With nothing else to choose, the form is the first thing to see.
    if (formUrl && !hasPersonal && !notice) return renderSetupForm(ctx, formUrl, () => void closeModal());
    const statusEl = resetBody();
    const db = ctx.siteTitle.trim() || databaseName;
    const label = connectionLabel(ctx);
    if (hasPersonal) {
      bodyEl.append(el("p", "copy", `${db} needs ${label} access. Connect with your own personal token now, or set up a shared organization connection.`));
    } else {
      bodyEl.append(el("p", "copy", `Your organization has not connected ${label} yet. ${db} needs it.`));
    }
    const personalFocus = appendPersonalSection(ctx, db, statusEl);
    bodyEl.append(statusEl);
    if (notice) statusEl.append(el("div", "callout", notice));
    const cancel = makeBtn("Cancel", "ghost", closeModal);
    if (!ctx.canSetup) {
      const ask = askAdminBtn(statusEl, hasPersonal ? "secondary" : "primary");
      footerEl.append(cancel, ask);
      (personalFocus ?? ask).focus();
      return;
    }
    if (formUrl) {
      const setup = makeBtn("Set up organization connection", hasPersonal ? "secondary" : "primary", () =>
        renderSetupForm(ctx, formUrl, () => renderNeedsSetup(ctx, notice)));
      footerEl.append(cancel, setup);
      (personalFocus ?? setup).focus();
      return;
    }
    const retry = makeBtn("Retry", "secondary", () => runAction(retry, "Checking…", statusEl, async () => {
      const next = await fetchAccess();
      if (next.grantState === "needs_setup") renderNeedsSetup(next, "Still waiting for the connection to be set up. Finish setup in Settings, then retry.");
      else await route(next, true);
    }));
    const setup = openSettingsBtn(ctx, "Open Connections in Settings", hasPersonal ? "secondary" : "primary", () => {
      statusEl.replaceChildren(el("div", "callout", "Opened Settings → Connections in a new tab. Return here and click Retry once saved."));
    });
    footerEl.append(cancel, retry, setup);
    (personalFocus ?? setup).focus();
  }

  function renderNeedsGrant(ctx: ApiAccessContext, notice?: string): void {
    const statusEl = resetBody();
    const db = ctx.siteTitle.trim() || databaseName;
    const hasPersonal = Boolean(ctx.personalConnection?.supported);
    bodyEl.append(el("p", "copy", `${db} is asking to use your organization's ${connectionLabel(ctx)} connection.`));
    appendMetaCard([["Connection", ctx.connectionName ? [ctx.connectionName] : []], ["Target hosts", ctx.hosts], ["Requested scopes", ctx.requestedScopes]]);
    let autoBox: HTMLInputElement | null = null;
    if (ctx.canApprove && ctx.auth !== "oauth2" && ctx.requestedAutomation) {
      const row = el("label", "check");
      autoBox = el("input", undefined, undefined, { type: "checkbox" }); autoBox.checked = true;
      const text = el("div", "check-text");
      text.append(el("span", "check-title", "Allow automated access"), el("span", "check-desc", "Permits stored server bindings in this site to use this connection."));
      row.append(autoBox, text);
      bodyEl.append(row);
    }
    let personalFocus: HTMLElement | null = null;
    if (hasPersonal) {
      bodyEl.append(el("div", "personal-divider", "or use a personal token"));
      personalFocus = appendPersonalSection(ctx, db, statusEl);
    }
    bodyEl.append(statusEl);
    if (notice) statusEl.append(el("div", "callout", notice));
    const cancel = makeBtn("Cancel", "ghost", closeModal);
    if (!ctx.canApprove) {
      const ask = askAdminBtn(statusEl, hasPersonal ? "secondary" : "primary");
      footerEl.append(cancel, ask);
      (personalFocus ?? ask).focus();
      return;
    }
    const approve = makeBtn("Approve org connection", "primary", () => runAction(approve, "Approving…", statusEl, async () => {
      const body: ApiApproveBody = { automation: Boolean(autoBox?.checked) };
      await fetchJson(`${apiUrl}/approve`, { method: "POST", body: JSON.stringify(body) });
      await route(await fetchAccess(), true);
    }));
    footerEl.append(cancel, approve); approve.focus();
  }

  function appendCollapsiblePersonalSection(
    ctx: ApiAccessContext,
    dbTitle: string,
    statusEl: HTMLElement,
    defaultOpen: boolean,
  ): void {
    if (!ctx.personalConnection?.supported) return;
    const details = el("details", "personal-details");
    details.open = defaultOpen;
    const summary = el("summary", "personal-summary", "Or use a personal token (PAT / API key)");
    details.append(summary);
    const personalFocus = appendPersonalSection(ctx, dbTitle, statusEl, {
      target: details,
      buttonVariant: "secondary",
    });
    details.addEventListener("toggle", () => {
      if (details.open) personalFocus?.focus();
    });
    bodyEl.append(details);
  }

  function renderNeedsConnect(ctx: ApiAccessContext, notice?: string): void {
    const statusEl = resetBody();
    const db = ctx.siteTitle.trim() || databaseName;
    const label = connectionLabel(ctx);
    bodyEl.append(el("p", "copy", `Sign in with ${label} so ${db} can make requests on your behalf.`));
    appendCollapsiblePersonalSection(ctx, db, statusEl, Boolean(ctx.personalConnection?.hasSaved));
    bodyEl.append(statusEl);
    if (notice) statusEl.append(el("div", "callout", notice));
    const signIn = makeBtn(`Sign in with ${label}`, "primary", () => runAction(signIn, "Waiting for sign-in…", statusEl, async () => {
      statusEl.append(el("div", "callout", "Complete sign-in in the popup window to continue."));
      await connect(closed.signal);
      if (settled || closing) return;
      const next = await fetchAccess();
      if (next.grantState === "needs_connect") renderNeedsConnect(next, "Sign-in was not completed. Try again when ready.");
      else await route(next, true);
    }));
    footerEl.append(makeBtn("Cancel", "ghost", closeModal), signIn); signIn.focus();
  }

  function renderReady(ctx: ApiAccessContext): void {
    const statusEl = resetBody();
    const db = ctx.siteTitle.trim() || databaseName;
    const label = connectionLabel(ctx);
    const readyText = ctx.personalConnection?.active
      ? `${label} is connected with your personal token${ctx.personalConnection.savedLabel ? ` (${ctx.personalConnection.savedLabel})` : ""} for ${db}.`
      : `${label} is connected and ready for ${db}.`;
    bodyEl.append(el("div", "callout success", readyText));
    appendMetaCard([["Target hosts", ctx.hosts]]);
    if (ctx.personalConnection?.supported && !ctx.personalConnection.active) {
      appendCollapsiblePersonalSection(ctx, db, statusEl, false);
    }
    bodyEl.append(statusEl);
    if (ctx.personalConnection?.active) {
      const removePersonal = makeBtn("Remove personal token", "secondary", () =>
        runAction(removePersonal, "Removing…", statusEl, async () => {
          await fetchJson(`${apiUrl}/connection`, { method: "DELETE" });
          if (!settled && !closing) await route(await fetchAccess(), false);
        }),
      );
      footerEl.append(removePersonal);
    }
    if (ctx.auth === "oauth2" && ctx.connectUrl) {
      const reconnect = makeBtn("Reconnect", "secondary", () => runAction(reconnect, "Reconnecting…", statusEl, async () => {
        await connect(closed.signal);
        if (!settled && !closing) await route(await fetchAccess(), false);
      }));
      footerEl.append(reconnect);
    }
    const done = makeBtn("Done", "primary", closeModal);
    footerEl.append(done); done.focus();
  }

  async function route(ctx: ApiAccessContext, autoFinishReady: boolean, notice?: string): Promise<void> {
    if (settled || closing) return;
    if (ctx.grantState === "needs_setup") return renderNeedsSetup(ctx, notice);
    if (ctx.grantState === "needs_grant") return renderNeedsGrant(ctx, notice);
    if (ctx.grantState === "needs_connect") return renderNeedsConnect(ctx, notice);
    if (autoFinishReady) return void (await closeModal());
    renderReady(ctx);
  }

  async function load(afterSetup = false): Promise<void> {
    resetBody();
    showLoading("Checking connection access…");
    footerEl.append(makeBtn("Cancel", "ghost", closeModal));
    try {
      const ctx = await fetchAccess();
      const unfinished = afterSetup && ctx.grantState === "needs_setup";
      await route(ctx, afterSetup, unfinished ? "The connection is not set up yet." : undefined);
    }
    catch (err) {
      if (settled || closing) return;
      resetBody();
      bodyEl.append(el("div", "callout danger", errText(err)));
      footerEl.append(makeBtn("Cancel", "ghost", closeModal), makeBtn("Retry", "primary", () => load(afterSetup)));
    }
  }

  dialog.focus();
  void load();
  return promise;
}
