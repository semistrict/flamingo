import {
  FlamingoError,
  isValidApiId,
  type ApiAccessContext,
  type ApiAccessRequestOptions,
  type ApiRequestAdminBody,
  type PageApiStatus,
  type ThemeAppearance,
} from "@flamingo/protocol";
import { createAccessModalApiClient } from "./access-modal/api-client.ts";
import {
  apiDisplayTitle,
  createShieldIcon,
  dbDisplayTitle,
  el,
  errorMessage,
  fallbackStatus,
  FOCUSABLE_SELECTOR,
  sanitizeOptions,
  titleCase,
  type ModalViewContext,
  type SanitizedOptions,
} from "./access-modal/dom-helpers.ts";
import { openResourcePicker } from "./access-modal/resource-picker.ts";
import {
  renderFatalError,
  renderLoading,
  renderNeedsConnect,
  renderNeedsGrant,
  renderNeedsSetup,
  renderReadySummary,
} from "./access-modal/state-views.ts";
import { applyAppearanceAttr, MODAL_STYLES } from "./access-modal/styles.ts";

/**
 * Spoof-proof Flamingo Shell Connection & Sub-Account Resource Picker Modal (`<flamingo-access-modal>`).
 *
 * Mounted directly in the parent Flamingo Shell frame inside Shadow DOM so sandboxed pages can
 * neither inspect nor mimic Flamingo's own trust chrome. All untrusted strings (such as the app's
 * optional `reason`) are rendered strictly with `textContent` inside an attributed "App's note" box.
 */

export interface OpenAccessModalParams {
  apiBase: string;
  databaseName: string;
  apiId: string;
  options?: ApiAccessRequestOptions;
  appearance: ThemeAppearance;
  connectPopup: () => Promise<void>;
}

interface ActiveModal {
  key: string;
  promise: Promise<PageApiStatus>;
  setAppearance(pref: ThemeAppearance): void;
  dismiss(): void;
}

let activeModal: ActiveModal | null = null;
const pendingByKey = new Map<string, Promise<PageApiStatus>>();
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

/**
 * Open the trusted Flamingo Shell Connection & Resource Access modal.
 * Coalesces duplicate calls for the same `(apiId, resource.kind)` while open or queued,
 * and serializes distinct calls so only one `<flamingo-access-modal>` is ever shown at a time.
 */
export function openAccessModal(params: OpenAccessModalParams): Promise<PageApiStatus> {
  if (typeof params.apiId !== "string" || !isValidApiId(params.apiId)) {
    return Promise.reject(
      new FlamingoError("INVALID_QUERY", "Invalid API identifier.", {
        hint: "Use a valid installed API ID from site.apis.list().",
      }),
    );
  }
  const apiId = params.apiId;
  const sanitizedOptions = sanitizeOptions(params.options);
  currentAppearance = params.appearance;
  const key = `${apiId}::${sanitizedOptions.resource?.kind ?? ""}`;

  const existing = pendingByKey.get(key);
  if (existing) return existing;

  const run = modalQueue
    .then(
      () => mountModal({ ...params, apiId }, sanitizedOptions, key),
      () => mountModal({ ...params, apiId }, sanitizedOptions, key),
    )
    .finally(() => {
      if (pendingByKey.get(key) === run) pendingByKey.delete(key);
    });
  pendingByKey.set(key, run);
  modalQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function mountModal(
  params: OpenAccessModalParams,
  options: SanitizedOptions,
  key: string,
): Promise<PageApiStatus> {
  const { apiBase, apiId, databaseName, connectPopup } = params;
  const api = createAccessModalApiClient(apiBase, apiId);

  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const host = document.createElement("flamingo-access-modal");
  applyAppearanceAttr(host, currentAppearance);
  const shadow = host.attachShadow({ mode: "open" });

  const style = el("style");
  style.textContent = MODAL_STYLES;

  const backdrop = el("div", "backdrop");
  const dialog = el("div", "dialog");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", "Flamingo Connection Access");
  dialog.tabIndex = -1;

  // Header
  const header = el("div", "header");
  const headerMain = el("div", "header-main");
  const badgeRow = el("div", "badge-row");
  badgeRow.append(createShieldIcon(), document.createTextNode("Flamingo · Connection Access"));
  const titleEl = el("h2", "title", titleCase(apiId));
  const subtitleEl = el("p", "subtitle", `For ${databaseName}`);
  headerMain.append(badgeRow, titleEl, subtitleEl);

  const closeBtn = el("button", "close-btn", "×");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close");

  header.append(headerMain, closeBtn);

  const bodyEl = el("div", "body");
  const footerEl = el("div", "footer");

  dialog.append(header, bodyEl, footerEl);
  backdrop.append(dialog);
  shadow.append(style, backdrop);
  document.body.append(host);

  let settled = false;
  let closing = false;
  let lastAccess: ApiAccessContext | null = null;
  let resolvePromise!: (status: PageApiStatus) => void;

  const promise = new Promise<PageApiStatus>((resolve) => {
    resolvePromise = resolve;
  });

  async function fetchAccess(): Promise<ApiAccessContext> {
    const access = await api.fetchAccess();
    lastAccess = access;
    titleEl.textContent = apiDisplayTitle(access);
    subtitleEl.textContent = `For ${dbDisplayTitle(access, databaseName)}`;
    return access;
  }

  async function fetchLatestStatus(): Promise<PageApiStatus> {
    try {
      const found = await api.fetchLatestStatus();
      if (found) return found;
    } catch {
      // Fall back to last known snapshot so cancel/close never causes an unhandled rejection.
    }
    return fallbackStatus(apiId, lastAccess);
  }

  function cleanup(): void {
    document.removeEventListener("keydown", onKeyDown, true);
    host.remove();
    if (activeModal?.promise === promise) activeModal = null;
    previouslyFocused?.focus();
  }

  async function closeAndResolve(explicitStatus?: PageApiStatus): Promise<void> {
    if (settled || closing) return;
    closing = true;
    const status = explicitStatus ?? (await fetchLatestStatus());
    if (settled) return;
    settled = true;
    cleanup();
    resolvePromise(status);
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.preventDefault();
      void closeAndResolve();
      return;
    }
    if (event.key === "Tab") {
      const focusables = [...shadow.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = shadow.activeElement as HTMLElement | null;
      if (event.shiftKey) {
        if (!active || active === first || active === dialog) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  document.addEventListener("keydown", onKeyDown, true);
  closeBtn.addEventListener("click", () => void closeAndResolve());
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) void closeAndResolve();
  });

  activeModal = {
    key,
    promise,
    setAppearance: (pref) => applyAppearanceAttr(host, pref),
    dismiss: () => void closeAndResolve(),
  };

  const viewCtx: ModalViewContext = {
    databaseName,
    options,
    api,
    bodyEl,
    footerEl,
    connectPopup,
    isClosed: () => settled || closing,
    clearContent() {
      bodyEl.replaceChildren();
      footerEl.replaceChildren();
    },
    appendAppNote() {
      if (!options.reason) return;
      const note = el("div", "note-box");
      note.append(el("span", "note-label", "App's note"), el("p", "note-text", options.reason));
      bodyEl.append(note);
    },
    makeFooter(leftText: string, buttons: HTMLButtonElement[]) {
      footerEl.replaceChildren();
      if (leftText) {
        footerEl.append(el("span", "footer-left", leftText));
      }
      const actions = el("div", "footer-actions");
      for (const btn of buttons) actions.append(btn);
      footerEl.append(actions);
    },
    fetchAccess,
    closeAndResolve,
    async submitAdminRequest(button, statusContainer, successText) {
      const original = button.textContent ?? "";
      button.disabled = true;
      button.textContent = "Sending request…";
      statusContainer.replaceChildren();
      try {
        const body: ApiRequestAdminBody = options.reason ? { reason: options.reason } : {};
        await api.requestAdmin(body);
        button.textContent = "Request sent";
        statusContainer.append(el("div", "callout success", successText));
      } catch (err) {
        button.disabled = false;
        button.textContent = original;
        statusContainer.append(el("div", "callout danger", errorMessage(err)));
      }
    },
    renderLoading(message) {
      renderLoading(viewCtx, message);
    },
    renderFatalError(err) {
      renderFatalError(viewCtx, err);
    },
    openResourcePicker(access, kind, multiple) {
      return openResourcePicker(viewCtx, access, kind, multiple);
    },
    routeAccess,
    loadAndRoute,
  };

  async function routeAccess(
    access: ApiAccessContext,
    opts: { autoFinishReady: boolean },
  ): Promise<void> {
    if (settled || closing) return;
    switch (access.grantState) {
      case "needs_setup":
        renderNeedsSetup(viewCtx, access);
        return;
      case "needs_grant":
        renderNeedsGrant(viewCtx, access);
        return;
      case "needs_connect":
        renderNeedsConnect(viewCtx, access);
        return;
      case "needs_resource": {
        const kind =
          options.resource?.kind ?? access.availableResourceTypes[0]?.kind ?? "resource";
        await openResourcePicker(viewCtx, access, kind, Boolean(options.resource?.multiple));
        return;
      }
      case "ready": {
        const requestedKind = options.resource?.kind;
        if (requestedKind) {
          await openResourcePicker(viewCtx, access, requestedKind, Boolean(options.resource?.multiple));
          return;
        }
        if (opts.autoFinishReady) {
          await closeAndResolve();
          return;
        }
        renderReadySummary(viewCtx, access);
        return;
      }
    }
  }

  async function loadAndRoute(): Promise<void> {
    renderLoading(viewCtx);
    try {
      const access = await fetchAccess();
      await routeAccess(access, { autoFinishReady: false });
    } catch (err) {
      if (!settled && !closing) renderFatalError(viewCtx, err);
    }
  }

  dialog.focus();
  void loadAndRoute();

  return promise;
}
