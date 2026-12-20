import { FlamingoError, SITE_SCROLL_MESSAGE, type PageApiStatus, type ThemeAppearance } from "@flamingo/protocol";
import type { ShellConfig } from "../../sites/shell-config.ts";
import { mountChrome, type ChromeHandle, type ShellRealtime } from "../chrome.ts";
import { openAccessModal, setAccessModalAppearance } from "../shell-access-modal.ts";
import { assertValidApiId, connectApiPopup, disconnectApiConnection } from "./api-connections.ts";
import type { ShellAppearanceController } from "./appearance.ts";

function viewAsMemberStorageKey(databaseId: string): string {
  return `flamingo:view-as-member:${databaseId}`;
}

export function readViewAsMember(config: ShellConfig): boolean {
  if (!config.viewerIsOwner) return false;
  try {
    const param = new URLSearchParams(location.search).get("viewAs");
    if (param === "member") return true;
    if (param === "owner") return false;
    return localStorage.getItem(viewAsMemberStorageKey(config.databaseId)) === "1";
  } catch {
    return false;
  }
}

export function saveViewAsMember(databaseId: string, enabled: boolean): void {
  try {
    const key = viewAsMemberStorageKey(databaseId);
    if (enabled) localStorage.setItem(key, "1");
    else localStorage.removeItem(key);
  } catch {
    // Ignore storage failures.
  }
}

export interface ShellChromeOptions {
  config: ShellConfig;
  realtime: ShellRealtime | null;
  viewAsMember: boolean;
  appearance: ShellAppearanceController;
  isSharedViewActive: () => boolean;
  getFrame: () => HTMLIFrameElement;
}

export interface ShellChromeMount {
  chrome: ChromeHandle | null;
  openShellAccessModal: (opts: Parameters<typeof openAccessModal>[0]) => Promise<PageApiStatus>;
}

export function mountShellChrome(opts: ShellChromeOptions): ShellChromeMount {
  const { config, realtime, viewAsMember, appearance, isSharedViewActive, getFrame } = opts;

  let chrome: ChromeHandle | null = null;

  async function openShellAccessModal(
    modalOpts: Parameters<typeof openAccessModal>[0],
  ): Promise<PageApiStatus> {
    chrome?.setPinned("access-modal", true);
    try {
      return await openAccessModal(modalOpts);
    } finally {
      chrome?.setPinned("access-modal", false);
    }
  }

  chrome =
    config.chrome && realtime
      ? mountChrome({
          databaseName: config.databaseName,
          databaseId: config.databaseId,
          realtime,
          ...(typeof config.starred === "boolean"
            ? {
                starred: config.starred,
                onToggleStar: async (nextStarred) => {
                  const res = await fetch(
                    `/api/console/databases/${encodeURIComponent(config.databaseId)}/star`,
                    {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ starred: nextStarred }),
                    },
                  );
                  return res.ok;
                },
              }
            : {}),
          ...(config.viewerIsOwner
            ? {
                viewAsMember,
                onToggleViewAsMember: () => {
                  const next = !viewAsMember;
                  saveViewAsMember(config.databaseId, next);
                  const url = new URL(location.href);
                  url.searchParams.delete("viewAs");
                  if (url.href !== location.href) history.replaceState(null, "", url);
                  location.reload();
                },
              }
            : {}),
          ...(appearance.canToggle
            ? {
                appearancePreference: appearance.getPreference(),
                onSetAppearance: (next: ThemeAppearance) => {
                  appearance.setPreference(next);
                  setAccessModalAppearance(next);
                  chrome?.setAppearance?.(next);
                },
              }
            : {}),
          ...(config.viewer.principalType === "user" && !config.cachePartition
            ? {
                apisUrl: `${config.apiBase}/apis`,
                onOpenApiAccess: async (apiId: string) => {
                  if (isSharedViewActive()) {
                    throw new FlamingoError(
                      "FORBIDDEN_SCOPE",
                      "Stop sharing this tab before connecting an account.",
                    );
                  }
                  assertValidApiId(apiId);
                  return await openShellAccessModal({
                    apiBase: config.apiBase,
                    databaseName: config.databaseName,
                    apiId,
                    appearance: appearance.effective(),
                    connectPopup: () =>
                      connectApiPopup({ apiBase: config.apiBase, databaseId: config.databaseId }, apiId),
                  });
                },
                onDisconnectApi: (apiId) =>
                  disconnectApiConnection({ apiBase: config.apiBase, isSharedViewActive }, apiId),
              }
            : {}),
          onCollapsedChange: (nextCollapsed) => {
            const frameWindow = getFrame().contentWindow;
            if (!nextCollapsed && frameWindow) {
              frameWindow.postMessage(
                { type: SITE_SCROLL_MESSAGE, sandboxBase: config.sandboxBase, collapsed: false },
                "*",
              );
            }
          },
        })
      : null;

  return { chrome, openShellAccessModal };
}
