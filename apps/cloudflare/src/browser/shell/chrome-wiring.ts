import {
  SITE_SCROLL_MESSAGE,
  type ApiAccessRequestOptions,
  type PageApiStatus,
  type ThemeAppearance,
} from "@flamingo/protocol";
import type { ShellConfig } from "../../sites/shell-config.ts";
import { mountChrome, type ChromeHandle, type ShellRealtime } from "../chrome.ts";
import { openAccessModal, setAccessModalAppearance } from "../shell-access-modal.ts";
import type { ShellAccess } from "./access.ts";
import type { ApiConnections } from "./api-connections.ts";
import type { ShellAppearanceController } from "./appearance.ts";
import type { ShellCollabHandle } from "./collab.ts";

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
  collab?: ShellCollabHandle | null;
  viewAsMember: boolean;
  appearance: ShellAppearanceController;
  access: ShellAccess;
  apis: ApiConnections;
  getFrame: () => HTMLIFrameElement;
}

export interface ShellChromeMount {
  chrome: ChromeHandle | null;
  requestApiAccess: (apiId: string, options?: ApiAccessRequestOptions) => Promise<PageApiStatus>;
}

export function mountShellChrome(opts: ShellChromeOptions): ShellChromeMount {
  const { config, realtime, collab, viewAsMember, appearance, access, apis, getFrame } = opts;

  let chrome: ChromeHandle | null = null;

  async function requestApiAccess(apiId: string, options?: ApiAccessRequestOptions): Promise<PageApiStatus> {
    apis.assertMayChange(apiId, "connecting");
    chrome?.setPinned("access-modal", true);
    try {
      return await openAccessModal({
        access,
        apiBase: config.apiBase,
        databaseName: config.databaseName,
        apiId,
        options,
        appearance: appearance.effective(),
        connect: (signal) => apis.connect(apiId, signal),
      });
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
          ...(collab ? { collab } : {}),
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
                onOpenApiAccess: (apiId: string) => requestApiAccess(apiId),
                onDisconnectApi: (apiId) => apis.disconnect(apiId),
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

  return { chrome, requestApiAccess };
}
