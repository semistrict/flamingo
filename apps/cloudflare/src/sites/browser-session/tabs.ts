import type { Browser, BrowserContext, Page } from "@cloudflare/puppeteer";
import {
  createId,
  FlamingoError,
  type AuthContext,
  type BrowserTabsInput,
  type BrowserTabsResult,
} from "@flamingo/protocol";
import { MAX_TABS_PER_PREVIEW_SESSION } from "../../dos/member-do.ts";
import type { PreviewBrowserRoleOverride, PreviewBrowserTabState } from "../browser-session-types.ts";
import { mapBrowserError, preparePreview, resolveBrowserBinding, type PreparedPreview } from "../preview.ts";
import {
  applyPageEmulation,
  attachTurnHooks,
  createIsolatedTabPage,
  getPageTargetId,
  resolveTabContextAndPage,
} from "./cdp-page.ts";
import {
  disconnectBrowser,
  isPermanentSessionGoneError,
  memberStub,
  noActiveSessionError,
  PREVIEW_SESSION_KEEP_ALIVE_MS,
  TAB_NAME_PREFIX,
} from "./connector.ts";
import { captureTabSnapshot, navigatePageToPrepared, requireTargetFrame } from "./frame-runtime.ts";
import type { PreviewSessionRunner } from "./lease-runner.ts";
import {
  buildTabSummaries,
  defaultRoleInfo,
  parseNavigateTarget,
  recordTabHistory,
  validateDraftHtmlSize,
} from "./tab-state.ts";

async function listTabs(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserTabsInput,
): Promise<BrowserTabsResult> {
  const state = await runner.loadActiveSession(auth, input.sessionId);
  return {
    sessionId: state.sessionId,
    activeTabIndex: state.activeTabIndex,
    tabs: buildTabSummaries(state),
  };
}

async function selectTab(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserTabsInput,
): Promise<BrowserTabsResult> {
  const member = memberStub(runner.env, auth);
  const { leaseId, state } = await runner.acquireSessionLease(auth, input.sessionId);
  if (!state || state.tabs.length === 0) {
    throw noActiveSessionError(input.sessionId);
  }
  let leaseHeld = true;
  try {
    if (input.index === undefined || !Number.isInteger(input.index) || input.index < 0 || input.index >= state.tabs.length) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Tab index '${input.index}' is out of range (0..${state.tabs.length - 1}).`,
        { hint: "Call browser_tabs({ action: 'list' }) to see valid tab indices." },
      );
    }
    state.activeTabIndex = input.index;
    await runner.saveSession(auth, state, {
      leaseId,
      expectedVersion: state.version,
      releaseLease: true,
    });
    leaseHeld = false;
  } finally {
    if (leaseHeld) {
      await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
    }
  }
  const snap = await runner.withActiveTab(auth, state.sessionId, async ({ page, frame, state: s, tab, hooks }) => {
    if (typeof page.bringToFront === "function") await page.bringToFront().catch(() => {});
    return captureTabSnapshot(page, frame, s, tab, auth, { turnDialogs: hooks.turnDialogs });
  });
  const updated = await runner.loadActiveSession(auth, state.sessionId);
  return {
    sessionId: updated.sessionId,
    activeTabIndex: updated.activeTabIndex,
    tabs: buildTabSummaries(updated),
    snapshot: snap.snapshot,
    url: snap.url,
    title: snap.title,
    role: snap.role,
  };
}

async function openNewTab(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserTabsInput,
): Promise<BrowserTabsResult> {
  const member = memberStub(runner.env, auth);
  const { leaseId, state } = await runner.acquireSessionLease(auth, input.sessionId);
  if (!state || state.tabs.length === 0) {
    throw noActiveSessionError(input.sessionId);
  }
  let leaseHeld = true;
  let browser: Browser | undefined;
  let createdContext: BrowserContext | null = null;
  let createdPage: Page | null = null;
  try {
    if (state.tabs.length >= MAX_TABS_PER_PREVIEW_SESSION) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Preview browser sessions are limited to ${MAX_TABS_PER_PREVIEW_SESSION} open tabs.`,
        { hint: "Close an unused tab with browser_tabs({ action: 'close', index }) before opening another." },
      );
    }
    const hasTarget = Boolean(input.databaseId || input.html !== undefined || input.url || input.route !== undefined);
    const activeTab = state.tabs[state.activeTabIndex]!;
    let prepared: PreparedPreview | undefined;
    let targetHtml: string | undefined;
    let roleOverride: PreviewBrowserRoleOverride | undefined;

    if (hasTarget) {
      const target = parseNavigateTarget(runner.origin, auth, input, activeTab);
      validateDraftHtmlSize(target.html);
      targetHtml = target.html;
      roleOverride =
        input.asRoles !== undefined || input.asUser !== undefined
          ? { asRoles: input.asRoles, asUser: input.asUser }
          : undefined;
      prepared = await preparePreview(
        runner.env,
        runner.origin,
        auth,
        {
          databaseId: target.databaseId,
          route: target.route,
          html: target.html,
          colorScheme: activeTab.colorScheme,
          hideChrome: activeTab.hideChrome,
          asRoles: roleOverride?.asRoles,
          asUser: roleOverride?.asUser,
        },
        { cookieTtlMs: PREVIEW_SESSION_KEEP_ALIVE_MS },
      );
    }

    const { binding, isExternalCdp } = resolveBrowserBinding(runner.env);
    browser = await runner.connector.reconnect(binding, {
      cdpSessionId: state.cdpSessionId,
      isExternalCdp: state.backendKind === "external_cdp" || isExternalCdp,
    });
    const created = await createIsolatedTabPage(browser);
    const page = created.page;
    createdContext = created.context;
    createdPage = page;
    const newTab: PreviewBrowserTabState = {
      tabId: createId("session"),
      targetId: getPageTargetId(page),
      ...(created.browserContextId ? { browserContextId: created.browserContextId } : {}),
      mode: prepared?.mode ?? "blank",
      databaseId: prepared?.databaseId,
      route: prepared?.routeDisplay,
      siteUrl: prepared?.siteUrl,
      framed: prepared?.framed ?? false,
      sandboxBase: prepared?.sandboxBase,
      device: activeTab.device,
      colorScheme: activeTab.colorScheme,
      hideChrome: activeTab.hideChrome,
      roleOverride,
      roleInfo: prepared?.roleInfo ?? defaultRoleInfo(auth),
      title: "",
      url: prepared?.siteUrl ?? prepared?.targetUrl ?? "about:blank",
      consoleMessages: [],
      pageErrors: [],
      networkRequests: [],
      draftHtml: targetHtml,
    };
    state.tabs.push(newTab);
    state.activeTabIndex = state.tabs.length - 1;
    await applyPageEmulation(page, newTab.device, newTab.colorScheme);
    await page
      .evaluate((name: string) => {
        window.name = name;
      }, `${TAB_NAME_PREFIX}${newTab.tabId}`)
      .catch(() => {});

    let snapshot: string | undefined;
    if (prepared) {
      const hooks = await attachTurnHooks(page, new URL(runner.origin), newTab, prepared.interceptedHtml);
      try {
        await navigatePageToPrepared(page, runner.origin, prepared, newTab, hooks);
        recordTabHistory(newTab, {
          mode: prepared.mode,
          databaseId: prepared.databaseId,
          route: prepared.routeDisplay,
          siteUrl: prepared.siteUrl,
          framed: prepared.framed,
          roleOverride,
          draftHtml: targetHtml,
        });
        const frame = await requireTargetFrame(page, newTab, runner.origin);
        const snap = await captureTabSnapshot(page, frame, state, newTab, auth, { turnDialogs: hooks.turnDialogs });
        snapshot = snap.snapshot;
      } finally {
        hooks.detach();
      }
    }
    await runner.saveSession(auth, state, {
      leaseId,
      expectedVersion: state.version,
      releaseLease: true,
    });
    leaseHeld = false;
    createdContext = null;
    createdPage = null;
    return {
      sessionId: state.sessionId,
      activeTabIndex: state.activeTabIndex,
      tabs: buildTabSummaries(state),
      ...(snapshot !== undefined ? { snapshot } : {}),
      url: newTab.url,
      title: newTab.title,
      role: newTab.roleInfo,
    };
  } catch (err) {
    if (createdContext) {
      await createdContext.close().catch(() => {});
    } else if (createdPage && typeof createdPage.close === "function") {
      await createdPage.close().catch(() => {});
    }
    throw mapBrowserError(err);
  } finally {
    if (leaseHeld) {
      await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
    }
    await disconnectBrowser(browser);
  }
}

async function closeTab(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserTabsInput,
): Promise<BrowserTabsResult> {
  const member = memberStub(runner.env, auth);
  // Acquire lease FIRST so last-tab detection and disposal are atomic.
  const { leaseId, state } = await runner.acquireSessionLease(auth, input.sessionId);
  if (!state || state.tabs.length === 0) {
    throw noActiveSessionError(input.sessionId);
  }
  let leaseHeld = true;
  const idx = input.index ?? state.activeTabIndex;
  if (!Number.isInteger(idx) || idx < 0 || idx >= state.tabs.length) {
    await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
    throw new FlamingoError(
      "INVALID_QUERY",
      `Tab index '${idx}' is out of range (0..${state.tabs.length - 1}).`,
    );
  }
  if (state.tabs.length === 1) {
    await runner.closeLeasedSession(auth, state, leaseId);
    leaseHeld = false;
    return { sessionId: state.sessionId, activeTabIndex: -1, tabs: [] };
  }

  const { binding, isExternalCdp } = resolveBrowserBinding(runner.env);
  let browser: Browser | undefined;
  try {
    browser = await runner.connector.reconnect(binding, {
      cdpSessionId: state.cdpSessionId,
      isExternalCdp: state.backendKind === "external_cdp" || isExternalCdp,
    });
    const targetTab = state.tabs[idx]!;
    const resolved = await resolveTabContextAndPage(browser, state, targetTab).catch((err) => {
      if (isPermanentSessionGoneError(err)) return { context: null, page: null };
      throw err;
    });
    const remainingShareContext =
      targetTab.browserContextId !== undefined &&
      state.tabs.some((t, i) => i !== idx && t.browserContextId === targetTab.browserContextId);
    if (resolved.context && targetTab.browserContextId && !remainingShareContext) {
      try {
        await resolved.context.close();
      } catch (err) {
        if (!isPermanentSessionGoneError(err)) throw err;
      }
    } else if (resolved.page && typeof resolved.page.close === "function") {
      try {
        await resolved.page.close();
      } catch (err) {
        if (!isPermanentSessionGoneError(err)) throw err;
      }
    }
    state.tabs.splice(idx, 1);
    if (idx < state.activeTabIndex) {
      state.activeTabIndex -= 1;
    } else if (state.activeTabIndex >= state.tabs.length) {
      state.activeTabIndex = state.tabs.length - 1;
    }
    await runner.saveSession(auth, state, {
      leaseId,
      expectedVersion: state.version,
      releaseLease: true,
    });
    leaseHeld = false;
    return {
      sessionId: state.sessionId,
      activeTabIndex: state.activeTabIndex,
      tabs: buildTabSummaries(state),
    };
  } catch (err) {
    throw mapBrowserError(err);
  } finally {
    if (leaseHeld) {
      await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
    }
    await disconnectBrowser(browser);
  }
}

export async function tabs(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserTabsInput,
): Promise<BrowserTabsResult> {
  if (input.action === "list") {
    return listTabs(runner, auth, input);
  }
  if (input.action === "select") {
    return selectTab(runner, auth, input);
  }
  if (input.action === "new") {
    return openNewTab(runner, auth, input);
  }
  return closeTab(runner, auth, input);
}
