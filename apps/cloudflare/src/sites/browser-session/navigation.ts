import type { Browser, BrowserContext, Page } from "@cloudflare/puppeteer";
import {
  createId,
  FlamingoError,
  resolvePreviewDevice,
  type AuthContext,
  type BrowserNavigateInput,
  type BrowserSessionInput,
  type BrowserSnapshotResult,
} from "@flamingo/protocol";
import type {
  PreviewBrowserHistoryEntry,
  PreviewBrowserRoleOverride,
  PreviewBrowserSessionState,
} from "../browser-session-types.ts";
import type { BrowserBackendAdapter } from "./backend.ts";
import {
  applyPageEmulation,
  attachTurnHooks,
  getPageTargetId,
  resolveTabContextAndPage,
} from "./cdp-page.ts";
import {
  ACTION_SETTLE_MS,
  disconnectBrowser,
  isPermanentSessionGoneError,
  memberStub,
  PREVIEW_SESSION_KEEP_ALIVE_MS,
} from "./connector.ts";
import { captureTabSnapshot, navigatePageToPrepared, requireTargetFrame } from "./frame-runtime.ts";
import type { PreviewSessionRunner } from "./lease-runner.ts";
import {
  isNavigationTimeout,
  mapBrowserError,
  NAVIGATION_TIMEOUT_MS,
  preparePreview,
  settleFrame,
  type PreparedPreview,
} from "./prepare.ts";
import { parseNavigateTarget, recordTabHistory, validateDraftHtmlSize } from "./tab-state.ts";

export async function navigate(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserNavigateInput,
): Promise<BrowserSnapshotResult> {
  const member = memberStub(runner.env, auth);
  const acquiredLease = await runner.acquireSessionLease(auth, input.sessionId, { createIfMissing: true });
  let leaseId = acquiredLease.leaseId;
  const existing = acquiredLease.state;
  let leasedSessionId = existing?.sessionId ?? acquiredLease.reservedSessionId!;
  let leasedExpectedVersion = existing ? (existing.version ?? 0) : 0;
  let leaseHeld = true;
  let stopHeartbeat = runner.startLeaseHeartbeat(auth, leasedSessionId, leaseId);
  const existingTab = existing ? existing.tabs[existing.activeTabIndex] : undefined;

  let browser: Browser | undefined;
  let backend: BrowserBackendAdapter | undefined;
  let newlyAcquiredBrowser = false;
  let newlyAcquiredCdpSessionId: string | undefined;
  let newlyCreatedContext: BrowserContext | null = null;
  let newlyCreatedContextId: string | undefined;
  let state: PreviewBrowserSessionState | null = existing;
  try {
    const target = parseNavigateTarget(runner.origin, auth, input, existingTab);
    validateDraftHtmlSize(target.html);

    // Determine effective role override: explicit override on call wins, else keep tab's override if staying in same DB.
    const roleOverride: PreviewBrowserRoleOverride | undefined =
      input.asRoles !== undefined || input.asUser !== undefined
        ? { asRoles: input.asRoles, asUser: input.asUser }
        : target.databaseId && existingTab?.databaseId === target.databaseId
          ? existingTab.roleOverride
          : undefined;

    const device = resolvePreviewDevice({
      device: input.device ?? existingTab?.device.device ?? "desktop",
      width: input.width ?? (input.device ? undefined : existingTab?.device.width),
      height: input.height ?? (input.device ? undefined : existingTab?.device.height),
      deviceScaleFactor: input.deviceScaleFactor ?? (input.device ? undefined : existingTab?.device.deviceScaleFactor),
      isMobile: input.isMobile ?? (input.device ? undefined : existingTab?.device.isMobile),
      hasTouch: input.hasTouch ?? (input.device ? undefined : existingTab?.device.hasTouch),
      userAgent: input.userAgent ?? (input.device ? undefined : existingTab?.device.userAgent),
    });
    const colorScheme = input.colorScheme ?? existingTab?.colorScheme ?? "dark";
    const hideChrome = input.hideChrome ?? existingTab?.hideChrome ?? true;

    // Validate permissions, role simulation authority, and page existence BEFORE launching/connecting Chromium.
    const prepared = await preparePreview(
      runner.env,
      runner.origin,
      auth,
      {
        databaseId: target.databaseId,
        route: target.route,
        html: target.html,
        colorScheme,
        hideChrome,
        asRoles: roleOverride?.asRoles,
        asUser: roleOverride?.asUser,
      },
      { cookieTtlMs: PREVIEW_SESSION_KEEP_ALIVE_MS },
    );

    let page: Page | null = null;

    if (state) {
      const existingBackend = runner.backendFor(state);
      backend = existingBackend;
      try {
        browser = await existingBackend.connectExisting(state.cdpSessionId);
        const tab = state.tabs[state.activeTabIndex];
        if (tab) {
          const resolved = await resolveTabContextAndPage(browser, state, tab);
          page = resolved.page;
          if (!page) {
            if (resolved.context) {
              page = await resolved.context.newPage();
            } else {
              const created = await existingBackend.openContext(browser);
              page = created.page;
              newlyCreatedContext = created.context;
              newlyCreatedContextId = created.browserContextId;
              if (created.browserContextId) tab.browserContextId = created.browserContextId;
            }
          }
        }
      } catch (err) {
        if (!isPermanentSessionGoneError(err)) {
          throw err;
        }
        // Permanently gone remote session — cleanly spin up a fresh one while queuing surviving handles for disposal.
        await stopHeartbeat();
        await existingBackend.disconnect(browser);
        browser = undefined;
        await member
          .deletePreviewSession(state.sessionId, {
            leaseId,
            expectedVersion: leasedExpectedVersion,
            queueDisposal: true,
          })
          .catch(() => {});
        leaseHeld = false;
        state = null;

        const replacement = await runner.acquireSessionLease(auth, leasedSessionId, { createIfMissing: true });
        leaseId = replacement.leaseId;
        leasedSessionId = replacement.state?.sessionId ?? replacement.reservedSessionId!;
        leasedExpectedVersion = replacement.state ? (replacement.state.version ?? 0) : 0;
        leaseHeld = true;
        stopHeartbeat = runner.startLeaseHeartbeat(auth, leasedSessionId, leaseId);
        if (replacement.state) {
          throw new FlamingoError(
            "VERSION_CONFLICT",
            `Preview browser session '${leasedSessionId}' was recreated by another operation.`,
            { retryable: true, hint: "Retry browser_navigate against the refreshed session." },
          );
        }
      }
    }

    if (!state || !browser) {
      backend = runner.backendFor();
      const originUrl = new URL(runner.origin);
      const acquired = await backend.connect({ allowedDomains: [originUrl.hostname] });
      browser = acquired.browser;
      newlyAcquiredBrowser = true;
      newlyAcquiredCdpSessionId = acquired.cdpSessionId;
      const created = await backend.openContext(browser);
      page = created.page;
      newlyCreatedContext = created.context;
      newlyCreatedContextId = created.browserContextId;
      const now = Date.now();
      const tabId = createId("session");
      state = {
        sessionId: leasedSessionId,
        orgId: auth.orgId,
        ownerUid: auth.uid!,
        backendKind: backend.kind,
        ...(acquired.cdpSessionId ? { cdpSessionId: acquired.cdpSessionId } : {}),
        activeTabIndex: 0,
        tabs: [
          {
            tabId,
            targetId: getPageTargetId(page),
            ...(created.browserContextId ? { browserContextId: created.browserContextId } : {}),
            mode: prepared.mode,
            databaseId: prepared.databaseId,
            route: prepared.routeDisplay,
            siteUrl: prepared.siteUrl,
            framed: prepared.framed,
            sandboxBase: prepared.sandboxBase,
            device,
            colorScheme,
            hideChrome,
            roleOverride,
            roleInfo: prepared.roleInfo,
            title: "",
            url: prepared.siteUrl ?? prepared.targetUrl,
            consoleMessages: [],
            pageErrors: [],
            networkRequests: [],
            draftHtml: target.html,
          },
        ],
        createdAt: now,
        updatedAt: now,
        expiresAt: now + backend.keepAliveMs,
      };
    }

    const tab = state.tabs[state.activeTabIndex]!;
    tab.targetId = getPageTargetId(page!) ?? tab.targetId;
    tab.device = device;
    tab.colorScheme = colorScheme;
    tab.hideChrome = hideChrome;
    tab.roleOverride = roleOverride;
    tab.draftHtml = target.html;
    tab.consoleMessages = [];
    tab.pageErrors = [];
    tab.networkRequests = [];
    tab.lastConsoleSeq = 0;

    await applyPageEmulation(page!, device, colorScheme);
    const hooks = await attachTurnHooks(page!, new URL(runner.origin), tab, prepared.interceptedHtml);
    try {
      await navigatePageToPrepared(page!, runner.origin, prepared, tab, hooks);
      recordTabHistory(tab, {
        mode: prepared.mode,
        databaseId: prepared.databaseId,
        route: prepared.routeDisplay,
        siteUrl: prepared.siteUrl,
        framed: prepared.framed,
        roleOverride,
        draftHtml: target.html,
      });
      const frame = await requireTargetFrame(page!, tab, runner.origin);
      const result = await captureTabSnapshot(page!, frame, state, tab, auth, {
        turnDialogs: hooks.turnDialogs,
      });
      await runner.saveSession(auth, state, {
        leaseId,
        expectedVersion: leasedExpectedVersion,
        releaseLease: true,
      });
      leaseHeld = false;
      newlyAcquiredBrowser = false;
      newlyAcquiredCdpSessionId = undefined;
      newlyCreatedContext = null;
      newlyCreatedContextId = undefined;
      return result;
    } finally {
      hooks.detach();
    }
  } catch (err) {
    if (backend) {
      let contextClosed = true;
      if (newlyCreatedContext) {
        try {
          await backend.closeContext(newlyCreatedContext, { throwOnTransient: true });
        } catch {
          contextClosed = false;
        }
      }
      if (newlyAcquiredBrowser && browser) {
        try {
          await backend.closeBrowser(browser, { throwOnTransient: true });
          browser = undefined;
        } catch {
          if (newlyAcquiredCdpSessionId || (!contextClosed && newlyCreatedContextId)) {
            await member
              .enqueuePreviewDisposal({
                sessionId: leasedSessionId,
                backendKind: backend.kind,
                ...(newlyAcquiredCdpSessionId ? { cdpSessionId: newlyAcquiredCdpSessionId } : {}),
                browserContextIds: newlyCreatedContextId ? [newlyCreatedContextId] : [],
              })
              .catch(() => {});
          }
        }
      } else if (!contextClosed && newlyCreatedContextId && state) {
        await member
          .enqueuePreviewDisposal({
            sessionId: `${state.sessionId}:ctx:${newlyCreatedContextId}`,
            backendKind: backend.kind,
            ...(state.cdpSessionId ? { cdpSessionId: state.cdpSessionId } : {}),
            browserContextIds: [newlyCreatedContextId],
          })
          .catch(() => {});
      }
    }
    throw mapBrowserError(err);
  } finally {
    await stopHeartbeat();
    if (leaseHeld) {
      await member.releasePreviewSessionLease(leasedSessionId, leaseId).catch(() => {});
    }
    await (backend ? backend.disconnect(browser) : disconnectBrowser(browser));
  }
}

async function navigateHistoryStep(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserSessionInput,
  delta: -1 | 1,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab<
    BrowserSnapshotResult,
    | { kind: "recorded"; nextIndex: number; entry: PreviewBrowserHistoryEntry; prepared: PreparedPreview }
    | { kind: "boundary"; note: string }
    | { kind: "native" }
  >(
    auth,
    input.sessionId,
    async ({ page, frame, state, tab, hooks, preparedData }) => {
      if (preparedData.kind === "boundary") {
        return captureTabSnapshot(page, frame, state, tab, auth, {
          turnDialogs: hooks.turnDialogs,
          note: preparedData.note,
        });
      }
      if (preparedData.kind === "recorded") {
        tab.roleOverride = preparedData.entry.roleOverride;
        tab.draftHtml = preparedData.entry.draftHtml;
        tab.historyIndex = preparedData.nextIndex;
        await navigatePageToPrepared(page, runner.origin, preparedData.prepared, tab, hooks);
        const nextFrame = await requireTargetFrame(page, tab, runner.origin);
        await settleFrame(nextFrame, ACTION_SETTLE_MS);
        return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
      }
      if (delta < 0) {
        await page.goBack({ waitUntil: "networkidle2", timeout: NAVIGATION_TIMEOUT_MS }).catch((err) => {
          if (!isNavigationTimeout(err)) throw err;
        });
      } else {
        await page.goForward({ waitUntil: "networkidle2", timeout: NAVIGATION_TIMEOUT_MS }).catch((err) => {
          if (!isNavigationTimeout(err)) throw err;
        });
      }
      const nextFrame = await requireTargetFrame(page, tab, runner.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    },
    {
      prepareForTab: async ({ tab }) => {
        const history = tab.history ?? [];
        const curIndex = typeof tab.historyIndex === "number" ? tab.historyIndex : history.length - 1;
        const nextIndex = curIndex + delta;
        if (history.length > 0 && nextIndex >= 0 && nextIndex < history.length) {
          const entry = history[nextIndex]!;
          const prepared = await preparePreview(
            runner.env,
            runner.origin,
            auth,
            {
              databaseId: entry.databaseId,
              route: entry.route,
              html: entry.mode === "draft" || entry.mode === "standalone" ? entry.draftHtml : undefined,
              colorScheme: tab.colorScheme,
              hideChrome: tab.hideChrome,
              asRoles: entry.roleOverride?.asRoles,
              asUser: entry.roleOverride?.asUser,
            },
            { cookieTtlMs: PREVIEW_SESSION_KEEP_ALIVE_MS },
          );
          return {
            skipRuntime: true,
            skipCookieRefresh: true,
            interceptedHtml: prepared.interceptedHtml,
            data: { kind: "recorded", nextIndex, entry, prepared },
          };
        }
        if (history.length > 1) {
          return {
            data: {
              kind: "boundary",
              note:
                delta < 0
                  ? "Already at the oldest recorded entry in this tab's navigation history."
                  : "Already at the newest recorded entry in this tab's navigation history.",
            },
          };
        }
        return { data: { kind: "native" } };
      },
    },
  );
}

export async function navigateBack(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserSessionInput,
): Promise<BrowserSnapshotResult> {
  return navigateHistoryStep(runner, auth, input, -1);
}

export async function navigateForward(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserSessionInput,
): Promise<BrowserSnapshotResult> {
  return navigateHistoryStep(runner, auth, input, 1);
}

export async function reload(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserSessionInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab<BrowserSnapshotResult, PreparedPreview | undefined>(
    auth,
    input.sessionId,
    async ({ page, state, tab, hooks, preparedData }) => {
      tab.lastConsoleSeq = 0;
      if (preparedData) {
        await navigatePageToPrepared(page, runner.origin, preparedData, tab, hooks);
      } else {
        await page.reload({ waitUntil: "networkidle2", timeout: NAVIGATION_TIMEOUT_MS }).catch((err) => {
          if (!isNavigationTimeout(err)) throw err;
        });
      }
      const nextFrame = await requireTargetFrame(page, tab, runner.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    },
    {
      skipRuntime: true,
      prepareForTab: async ({ tab }) => {
        if ((tab.mode === "draft" || tab.mode === "standalone") && tab.draftHtml !== undefined) {
          const prepared = await preparePreview(
            runner.env,
            runner.origin,
            auth,
            {
              databaseId: tab.databaseId,
              route: tab.route,
              html: tab.draftHtml,
              colorScheme: tab.colorScheme,
              hideChrome: tab.hideChrome,
              asRoles: tab.roleOverride?.asRoles,
              asUser: tab.roleOverride?.asUser,
            },
            { cookieTtlMs: PREVIEW_SESSION_KEEP_ALIVE_MS },
          );
          return {
            skipRuntime: true,
            skipCookieRefresh: true,
            interceptedHtml: prepared.interceptedHtml,
            data: prepared,
          };
        }
        return { skipRuntime: true, data: undefined };
      },
    },
  );
}
