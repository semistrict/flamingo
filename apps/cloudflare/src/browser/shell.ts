import { HttpTransport } from "@flamingo/client";
import {
  SHELL_CONFIG_ELEMENT_ID,
  SITE_FRAME_ELEMENT_ID,
  type ShellConfig,
} from "../sites/shell-config.ts";
import { keepSessionFresh } from "../lib/session-refresh.ts";
import { createScopedShellCache } from "./cache.ts";
import { ShellRealtime } from "./chrome.ts";
import { mountComments, type CommentsHandle } from "./comments/index.ts";
import { shareView, takeViewInvitation } from "./shared-view.ts";
import { createShellHistory, isReservedShellHash } from "./shell-history.ts";
import { sessionAccess } from "./shell/access.ts";
import { ApiConnections } from "./shell/api-connections.ts";
import { createAppearanceController } from "./shell/appearance.ts";
import { mountShellChrome, readViewAsMember } from "./shell/chrome-wiring.ts";
import { mountShellCollab, type ShellCollabHandle } from "./shell/collab.ts";
import { createFrameBridge } from "./shell/frame-bridge.ts";
import { PageLogBuffer } from "./shell/page-logs.ts";
import { ServerConnection } from "./shell/server-connection.ts";
import { SiteBridge } from "./shell/site-bridge.ts";

/**
 * The shell of a hosted site (`/sites/<orgId>/<databaseId>/...`). It holds the viewer's
 * session and frames the site in a sandbox with no network access; this script is the site's
 * only way out: a Cap'n Web `SiteBridge` over a `MessagePort`, acting as the viewer, within
 * this one database.
 */

const config = JSON.parse(document.getElementById(SHELL_CONFIG_ELEMENT_ID)!.textContent!) as ShellConfig;
const initialFrameEl = document.getElementById(SITE_FRAME_ELEMENT_ID) as HTMLIFrameElement;

// Load the page via `mountInitialFrame` after `createShellHistory` resolves initial `history.state`:
// the URL fragment (`#...`, e.g. a client-side route) never reaches the server, so only the shell
// can pass both the fragment and synchronous initial `history.state` (`frame.name`) on.
const invitation = takeViewInvitation();
const pageHash = isReservedShellHash(location.hash) ? "" : location.hash;
const initialSandboxUrl = `${initialFrameEl.dataset.src ?? ""}${pageHash}`;
let sharedView = invitation ? shareView(config.realtimeUrl, invitation, config.siteBase) : null;

const viewAsMember = readViewAsMember(config);

// Never lend a normal presence connection to a rules-enforced or simulated viewer.
// Each simulated shell owns its own transport and cache partition.
const isolated = viewAsMember || config.cachePartition !== undefined;
const realtime = config.chrome || !isolated ? new ShellRealtime(config.realtimeUrl, config.chrome) : null;
window.addEventListener("pagehide", () => realtime?.hide());
window.addEventListener("pageshow", () => realtime?.show());

const http = new HttpTransport({
  WebSocket: isolated ? WebSocket : realtime?.transportSocket(),
  url: location.origin,
  orgId: config.orgId,
  siteId: config.databaseId,
  mode: "site",
  ...(viewAsMember ? { enforceRules: true } : {}),
});
const cacheBase = config.cachePartition ?? config.viewer.uid;
const shellCache = createScopedShellCache(
  config.orgId,
  config.databaseId,
  viewAsMember ? `${cacheBase}:member` : cacheBase,
  undefined,
  config.cacheVersion,
);

const server = new ServerConnection();
const access = sessionAccess(config, server, { enforceRules: viewAsMember });
const isSharedViewActive = () => Boolean(sharedView?.active);
const apis = new ApiConnections({ config, access, isSharedViewActive });
const pageLogs = new PageLogBuffer(access);
// Best effort: send what the page logged before the viewer leaves.
addEventListener("pagehide", () => pageLogs.flush());

let getFrame = (): HTMLIFrameElement => initialFrameEl;

const appearance = createAppearanceController({
  configAppearance: config.appearance,
  sandboxBase: config.sandboxBase,
  getFrame: () => getFrame(),
});
appearance.applyShell();

let requestPageBridge: () => void = () => {};
const collab: ShellCollabHandle | null =
  config.chrome && config.presence !== false && realtime && !isolated
    ? mountShellCollab({
        config,
        realtime,
        navigateToRoute: (route) => shellHistory.handleNavigateMessage({ path: route, replace: false }),
        requestPageBridge: () => requestPageBridge(),
      })
    : null;

const { chrome, requestApiAccess } = mountShellChrome({
  config,
  realtime,
  collab,
  viewAsMember,
  appearance,
  access,
  apis,
  getFrame: () => getFrame(),
});

if (sharedView?.active) chrome?.setPinned("shared-view", true);

const comments: CommentsHandle | null =
  config.chrome && config.comments !== false
    ? mountComments({
        config,
        getFrame: () => getFrame(),
        navigateToRoute: (route) => shellHistory.handleNavigateMessage({ path: route, replace: false }),
        http,
        serverRoot: () => server.root(),
      })
    : null;

const frameBridge = createFrameBridge({
  initialFrame: initialFrameEl,
  config,
  appearance,
  pageLogs,
  chrome,
  comments,
  collab,
  getSharedView: () => sharedView,
  createSiteBridge: () =>
    new SiteBridge({
      config,
      access,
      http,
      shellCache,
      isSharedViewActive,
      apis,
      requestApiAccess,
    }),
});
getFrame = frameBridge.getFrame;
requestPageBridge = frameBridge.loadPageBridge;

// Following a second invitation to this same URL can be a fragment-only navigation.
window.addEventListener("hashchange", () => {
  const next = takeViewInvitation();
  if (!next) return;
  sharedView?.close();
  sharedView = shareView(config.realtimeUrl, next, config.siteBase);
  chrome?.setPinned("shared-view", Boolean(sharedView?.active));
  const currentBridge = frameBridge.getPageBridge();
  if (currentBridge) sharedView.connect(currentBridge);
  else frameBridge.loadPageBridge();
});

const shellHistory = createShellHistory({
  siteBase: config.siteBase,
  sandboxBase: config.sandboxBase,
  databaseName: config.databaseName,
  getFrame: frameBridge.getFrame,
  replaceFrame: frameBridge.replaceFrame,
  onRouteChanged: (path) => {
    chrome?.pageChanged();
    collab?.routeChanged(path);
    sharedView?.routeChanged();
    comments?.routeChanged(path);
  },
});

frameBridge.mountInitialFrame(initialSandboxUrl, shellHistory.getPageState());
frameBridge.attachMessageListener(shellHistory);
if (config.refreshSession) keepSessionFresh();
