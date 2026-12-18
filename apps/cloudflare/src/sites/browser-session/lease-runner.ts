import type { Browser, BrowserWorker, Frame, Page } from "@cloudflare/puppeteer";
import {
  createId,
  FlamingoError,
  type AuthContext,
  type BrowserCloseResult,
  type BrowserRoleInfo,
  type BrowserSessionInput,
} from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import type {
  PreviewBrowserDisposableHandle,
  PreviewBrowserSessionState,
  PreviewBrowserTabState,
} from "../browser-session-types.ts";
import { mapBrowserError, resolveBrowserBinding } from "../preview.ts";
import {
  attachTurnHooks,
  getPageTargetId,
  resolveTabContextAndPage,
  restoreEmulationViaCdp,
  type AttachedTurnHooks,
} from "./cdp-page.ts";
import {
  disconnectBrowser,
  isPermanentSessionGoneError,
  memberStub,
  noActiveSessionError,
  PREVIEW_SESSION_KEEP_ALIVE_MS,
  sleep,
  type PreviewBrowserConnector,
} from "./connector.ts";
import { refreshPreviewCookieIfNeeded, requireTargetFrame } from "./frame-runtime.ts";
import { defaultRoleInfo } from "./tab-state.ts";

export interface ActiveTabContext<P = undefined> {
  browser: Browser;
  state: PreviewBrowserSessionState;
  tab: PreviewBrowserTabState;
  page: Page;
  frame: Frame;
  hooks: AttachedTurnHooks;
  roleInfo: BrowserRoleInfo;
  preparedData: P;
}

export interface WithActiveTabOptions<P = undefined> {
  skipRuntime?: boolean;
  skipCookieRefresh?: boolean;
  interceptedHtml?: Map<string, { body: string; headers: Record<string, string> }>;
  prepareForTab?: (ctx: {
    state: PreviewBrowserSessionState;
    tab: PreviewBrowserTabState;
  }) => Promise<{
    interceptedHtml?: Map<string, { body: string; headers: Record<string, string> }>;
    skipRuntime?: boolean;
    skipCookieRefresh?: boolean;
    data: P;
  }>;
}

export class PreviewSessionRunner {
  readonly env: Env;
  readonly origin: string;
  readonly connector: PreviewBrowserConnector;

  constructor(env: Env, origin: string, connector: PreviewBrowserConnector) {
    this.env = env;
    this.origin = origin;
    this.connector = connector;
  }

  async disposeRemoteHandles(
    auth: AuthContext,
    handles: readonly PreviewBrowserDisposableHandle[],
  ): Promise<void> {
    if (handles.length === 0) return;
    let binding: BrowserWorker;
    let isExternalCdp: boolean;
    try {
      ({ binding, isExternalCdp } = resolveBrowserBinding(this.env));
    } catch {
      return;
    }
    const acked: string[] = [];
    for (const handle of handles) {
      let browser: Browser | undefined;
      try {
        browser = await this.connector.reconnect(binding, {
          cdpSessionId: handle.cdpSessionId,
          isExternalCdp: handle.backendKind === "external_cdp" || isExternalCdp,
        });
        if (handle.backendKind === "external_cdp") {
          const contexts = typeof browser.browserContexts === "function" ? browser.browserContexts() : [];
          for (const ctxId of handle.browserContextIds) {
            const ctx = contexts.find((c) => c.id === ctxId);
            if (ctx) {
              try {
                await ctx.close();
              } catch (err) {
                if (!isPermanentSessionGoneError(err)) throw err;
              }
            }
          }
          await disconnectBrowser(browser);
          browser = undefined;
        } else {
          try {
            await browser.close();
          } catch (err) {
            if (!isPermanentSessionGoneError(err)) throw err;
          }
          browser = undefined;
        }
        acked.push(handle.sessionId);
      } catch (err) {
        await disconnectBrowser(browser);
        if (isPermanentSessionGoneError(err)) {
          acked.push(handle.sessionId);
        }
      }
    }
    if (acked.length > 0) {
      await memberStub(this.env, auth).ackPreviewDisposals(acked).catch(() => {});
    }
  }

  async acquireSessionLease(
    auth: AuthContext,
    sessionId: string | undefined,
  ): Promise<{ leaseId: string; state: PreviewBrowserSessionState | null }> {
    const member = memberStub(this.env, auth);
    const leaseId = createId("session");
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const res = await member.acquirePreviewSessionLease(sessionId, leaseId);
      if (res.evicted.length > 0) {
        await this.disposeRemoteHandles(auth, res.evicted).catch(() => {});
      }
      if (res.acquired) {
        return {
          leaseId,
          state: res.state ? (structuredClone(res.state) as PreviewBrowserSessionState) : null,
        };
      }
      if (attempt < 5) {
        await sleep(Math.min(250, res.retryAfterMs));
      }
    }
    throw new FlamingoError(
      "VERSION_CONFLICT",
      "Another browser tool call is currently operating on this preview session.",
      {
        retryable: true,
        hint: "Retry once the in-flight browser call completes, or pass a distinct sessionId for parallel sessions.",
      },
    );
  }

  async saveSession(
    auth: AuthContext,
    state: PreviewBrowserSessionState,
    opts?: { leaseId?: string; expectedVersion?: number; releaseLease?: boolean },
  ): Promise<void> {
    const now = Date.now();
    state.updatedAt = now;
    state.expiresAt = now + PREVIEW_SESSION_KEEP_ALIVE_MS;
    const { evicted } = await memberStub(this.env, auth).savePreviewSession(state, opts);
    if (evicted.length > 0) {
      await this.disposeRemoteHandles(auth, evicted).catch(() => {});
    }
  }

  async loadActiveSession(
    auth: AuthContext,
    sessionId?: string,
  ): Promise<PreviewBrowserSessionState> {
    const raw = await memberStub(this.env, auth).getPreviewSession(sessionId);
    const state = raw ? (structuredClone(raw) as PreviewBrowserSessionState) : null;
    if (!state || state.tabs.length === 0) {
      throw noActiveSessionError(sessionId);
    }
    return state;
  }

  async withActiveTab<T, P = undefined>(
    auth: AuthContext,
    sessionId: string | undefined,
    fn: (ctx: ActiveTabContext<P>) => Promise<T>,
    opts?: WithActiveTabOptions<P>,
  ): Promise<T> {
    const { leaseId, state } = await this.acquireSessionLease(auth, sessionId);
    if (!state || state.tabs.length === 0) {
      throw noActiveSessionError(sessionId);
    }

    const member = memberStub(this.env, auth);
    let leaseHeld = true;
    let browser: Browser | undefined;
    try {
      const tabIndex = Math.min(Math.max(state.activeTabIndex, 0), state.tabs.length - 1);
      state.activeTabIndex = tabIndex;
      const tab = state.tabs[tabIndex]!;

      let interceptedHtml = opts?.interceptedHtml;
      let skipRuntime = Boolean(opts?.skipRuntime);
      let skipCookieRefresh = Boolean(opts?.skipCookieRefresh);
      let preparedData = undefined as P;
      if (opts?.prepareForTab) {
        const prep = await opts.prepareForTab({ state, tab });
        if (prep.interceptedHtml !== undefined) interceptedHtml = prep.interceptedHtml;
        if (prep.skipRuntime !== undefined) skipRuntime = prep.skipRuntime;
        if (prep.skipCookieRefresh !== undefined) skipCookieRefresh = prep.skipCookieRefresh;
        preparedData = prep.data;
      }

      const { binding, isExternalCdp } = resolveBrowserBinding(this.env);
      try {
        browser = await this.connector.reconnect(binding, {
          cdpSessionId: state.cdpSessionId,
          isExternalCdp: state.backendKind === "external_cdp" || isExternalCdp,
        });
      } catch (err) {
        if (isPermanentSessionGoneError(err)) {
          await member
            .deletePreviewSession(state.sessionId, {
              leaseId,
              expectedVersion: state.version,
              queueDisposal: true,
            })
            .catch(() => {});
          leaseHeld = false;
          throw new FlamingoError(
            "NOT_FOUND",
            `Preview browser session '${state.sessionId}' is no longer reachable and was cleared: ${err instanceof Error ? err.message : String(err)}`,
            { hint: "Call browser_navigate to start a fresh preview browser session." },
          );
        }
        throw mapBrowserError(err);
      }

      let page: Page | null;
      try {
        ({ page } = await resolveTabContextAndPage(browser, state, tab));
      } catch (err) {
        if (isPermanentSessionGoneError(err)) {
          await member
            .deletePreviewSession(state.sessionId, {
              leaseId,
              expectedVersion: state.version,
              queueDisposal: true,
            })
            .catch(() => {});
          leaseHeld = false;
        }
        throw err;
      }
      if (!page) {
        await member
          .deletePreviewSession(state.sessionId, {
            leaseId,
            expectedVersion: state.version,
            queueDisposal: true,
          })
          .catch(() => {});
        leaseHeld = false;
        throw new FlamingoError("NOT_FOUND", "Active preview browser tab was closed.", {
          hint: "Call browser_navigate to open a new preview tab.",
        });
      }
      tab.targetId = getPageTargetId(page) ?? tab.targetId;

      // Restore exact device viewport/DPR/touch/colorScheme/UA via CDP without reloading.
      await restoreEmulationViaCdp(page, tab.device, tab.colorScheme);

      const roleInfo = skipCookieRefresh
        ? (tab.roleInfo ?? defaultRoleInfo(auth))
        : await refreshPreviewCookieIfNeeded(this.env, this.origin, auth, page, tab);
      const hooks = await attachTurnHooks(page, new URL(this.origin), tab, interceptedHtml);
      try {
        const frame = skipRuntime ? page.mainFrame() : await requireTargetFrame(page, tab, this.origin);
        const result = await fn({ browser, state, tab, page, frame, hooks, roleInfo, preparedData });
        await this.saveSession(auth, state, {
          leaseId,
          expectedVersion: state.version,
          releaseLease: true,
        });
        leaseHeld = false;
        return result;
      } finally {
        hooks.detach();
      }
    } catch (err) {
      throw mapBrowserError(err);
    } finally {
      if (leaseHeld) {
        await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
      }
      await disconnectBrowser(browser);
    }
  }

  async closeLeasedSession(
    auth: AuthContext,
    state: PreviewBrowserSessionState,
    leaseId: string,
  ): Promise<void> {
    const member = memberStub(this.env, auth);
    let leaseHeld = true;
    let browser: Browser | undefined;
    try {
      const { binding, isExternalCdp } = resolveBrowserBinding(this.env);
      try {
        browser = await this.connector.reconnect(binding, {
          cdpSessionId: state.cdpSessionId,
          isExternalCdp: state.backendKind === "external_cdp" || isExternalCdp,
        });
        const contextIds = new Set<string>();
        if (state.browserContextId) contextIds.add(state.browserContextId);
        for (const tab of state.tabs) {
          if (tab.browserContextId) contextIds.add(tab.browserContextId);
        }
        if (state.backendKind === "external_cdp") {
          const contexts = typeof browser.browserContexts === "function" ? browser.browserContexts() : [];
          for (const ctxId of contextIds) {
            const ctx = contexts.find((c) => c.id === ctxId);
            if (ctx) {
              try {
                await ctx.close();
              } catch (err) {
                if (!isPermanentSessionGoneError(err)) throw err;
              }
            }
          }
          await disconnectBrowser(browser);
          browser = undefined;
        } else {
          try {
            await browser.close();
          } catch (err) {
            if (!isPermanentSessionGoneError(err)) throw err;
          }
          browser = undefined;
        }
      } catch (err) {
        if (!isPermanentSessionGoneError(err)) {
          throw mapBrowserError(err);
        }
      }

      await member.deletePreviewSession(state.sessionId, { leaseId, expectedVersion: state.version });
      leaseHeld = false;
    } finally {
      if (leaseHeld) {
        await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
      }
      await disconnectBrowser(browser);
    }
  }

  async close(auth: AuthContext, input: BrowserSessionInput = {}): Promise<BrowserCloseResult> {
    const { leaseId, state } = await this.acquireSessionLease(auth, input.sessionId);
    if (!state) {
      return { closed: false };
    }
    await this.closeLeasedSession(auth, state, leaseId);
    return { closed: true, sessionId: state.sessionId };
  }
}
