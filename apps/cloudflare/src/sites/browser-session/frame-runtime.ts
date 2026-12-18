import type { ElementHandle, Frame, KeyInput, Page } from "@cloudflare/puppeteer";
import {
  FlamingoError,
  type AuthContext,
  type BrowserDialogEvent,
  type BrowserKeyModifier,
  type BrowserRoleInfo,
  type BrowserSnapshotResult,
} from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import type {
  FlamingoPreviewRuntimeContract as FlamingoPreviewRuntime,
  PreviewBrowserSessionState,
  PreviewBrowserTabState,
  PreviewRuntimeConsoleItem,
  PreviewRuntimeResult,
  PreviewRuntimeSnapshotOutput,
} from "../browser-session-types.ts";
import { PAGE_EVAL_HINT } from "../page-expression.ts";
import {
  isNavigationTimeout,
  NAVIGATION_TIMEOUT_MS,
  sanitizeDiagnosticUrl,
  settleFrame,
  STANDALONE_PREVIEW_PATH,
  type PreparedPreview,
} from "../preview.ts";
import { PREVIEW_RUNTIME_JS } from "../preview-runtime-bundle.ts";
import { mintSitePreviewToken, SITE_PREVIEW_COOKIE } from "../preview-token.ts";
import { SITE_FRAME_ELEMENT_ID } from "../shell-config.ts";
import { filterAriaSnapshot } from "../snapshot-filter.ts";
import { resolvePreviewAuth } from "../viewer.ts";
import type { AttachedTurnHooks } from "./cdp-page.ts";
import {
  ACTION_SETTLE_MS,
  EXPECTED_PREVIEW_RUNTIME_VERSION,
  FRAME_WAIT_TIMEOUT_MS,
  PREVIEW_SESSION_KEEP_ALIVE_MS,
  sleep,
  TAB_NAME_PREFIX,
} from "./connector.ts";
import { appendConsole, appendPageError, buildTabSummaries, consoleSummaryOf, defaultRoleInfo } from "./tab-state.ts";

export async function ensurePreviewRuntime(frame: Frame): Promise<void> {
  const version = await frame
    .evaluate(
      () =>
        (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview?.version ?? 0,
    )
    .catch(() => 0);
  if (version === EXPECTED_PREVIEW_RUNTIME_VERSION) return;
  await frame.evaluate(PREVIEW_RUNTIME_JS);
}

export async function drainInPageConsole(frame: Frame, tab: PreviewBrowserTabState): Promise<void> {
  const afterSeq = tab.lastConsoleSeq ?? 0;
  const drained = await frame
    .evaluate((seq: number) => {
      const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
      return rt ? rt.drainConsole(seq) : null;
    }, afterSeq)
    .catch(() => null);
  if (!drained) return;
  tab.lastConsoleSeq = drained.lastSeq;
  for (const item of drained.entries as PreviewRuntimeConsoleItem[]) {
    appendConsole(tab, {
      level: item.level,
      type: item.type,
      text: item.text,
      timestamp: item.timestamp,
    });
  }
  for (const err of drained.pageErrors) {
    appendPageError(tab, err);
  }
}

/**
 * Strictly resolve and verify the preview target frame:
 * - For framed hosted sites (`tab.framed === true`), NEVER fall back to `page.mainFrame()`
 *   (the same-origin Flamingo shell holding cookies/Cap'n Web bridge). Require `#flamingo-site`
 *   to exist, omit `allow-same-origin` in its `sandbox` attribute, and point at `${origin}/sandbox/`.
 * - For standalone HTML previews (`tab.mode === "standalone"`), require the page URL to stay on
 *   `${origin}${STANDALONE_PREVIEW_PATH}`.
 */
export async function requireTargetFrame(page: Page, tab: PreviewBrowserTabState, origin: string): Promise<Frame> {
  const originUrl = new URL(origin);

  if (!tab.framed) {
    const outerUrl = page.url?.() ?? "";
    if (tab.mode === "standalone") {
      const expectedPrefix = `${originUrl.origin}${STANDALONE_PREVIEW_PATH}`;
      if (outerUrl && !outerUrl.startsWith(expectedPrefix)) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Standalone preview page navigated outside '${STANDALONE_PREVIEW_PATH}' to '${sanitizeDiagnosticUrl(outerUrl)}'.`,
          { hint: "Call browser_navigate to return to an allowed Flamingo preview page." },
        );
      }
    }
    const frame = page.mainFrame();
    await ensurePreviewRuntime(frame);
    return frame;
  }

  const outerUrl = page.url?.() ?? "";
  if (outerUrl && !outerUrl.startsWith(`${originUrl.origin}/sites/`)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Preview browser page navigated outside Flamingo hosted sites to '${sanitizeDiagnosticUrl(outerUrl)}'.`,
      { hint: "Call browser_navigate to return to a Flamingo site route." },
    );
  }

  const expectedSandboxPrefix = tab.sandboxBase
    ? `${originUrl.origin}${tab.sandboxBase}`
    : `${originUrl.origin}/sandbox/`;

  const deadline = Date.now() + FRAME_WAIT_TIMEOUT_MS;
  let lastReason = `iframe '#${SITE_FRAME_ELEMENT_ID}' was not found in the Flamingo shell.`;
  while (Date.now() < deadline) {
    const handle = await page.$(`#${SITE_FRAME_ELEMENT_ID}`).catch(() => null);
    if (handle) {
      try {
        const sandboxAttr =
          typeof handle.evaluate === "function"
            ? await handle
                .evaluate((el) => (el instanceof Element ? el.getAttribute("sandbox") : null))
                .catch(() => null)
            : null;
        if (sandboxAttr === null) {
          throw new FlamingoError(
            "FORBIDDEN_SCOPE",
            "Refused to interact with preview iframe missing a verifiable 'sandbox' attribute.",
          );
        }
        if (/\ballow-same-origin\b/i.test(sandboxAttr)) {
          throw new FlamingoError(
            "FORBIDDEN_SCOPE",
            "Refused to interact with preview iframe carrying 'allow-same-origin'.",
          );
        }
        const frame = await handle.contentFrame();
        if (frame && frame !== page.mainFrame()) {
          const frameUrl = frame.url?.() ?? "";
          if (frameUrl.startsWith(expectedSandboxPrefix)) {
            const ready = await frame
              .evaluate(() => document.readyState === "interactive" || document.readyState === "complete")
              .catch(() => false);
            if (ready) {
              await ensurePreviewRuntime(frame);
              return frame;
            }
            lastReason = "sandboxed preview iframe document is not yet ready.";
          } else if (frameUrl && frameUrl !== "about:blank") {
            throw new FlamingoError(
              "FORBIDDEN_SCOPE",
              `Refused to access preview iframe outside '${sanitizeDiagnosticUrl(expectedSandboxPrefix)}': '${sanitizeDiagnosticUrl(frameUrl)}'.`,
              { hint: "Call browser_navigate or browser_reload to restore the sandboxed site iframe." },
            );
          } else {
            lastReason = "sandboxed preview iframe has not finished loading its /sandbox/ document.";
          }
        } else {
          lastReason = `iframe '#${SITE_FRAME_ELEMENT_ID}' has no isolated contentFrame.`;
        }
      } finally {
        if (typeof handle.dispose === "function") {
          await handle.dispose().catch(() => {});
        }
      }
    }
    await sleep(50);
  }

  throw new FlamingoError(
    "FORBIDDEN_SCOPE",
    `Refused to access Flamingo outer shell: ${lastReason}`,
    { hint: "Call browser_navigate or browser_reload to restore the sandboxed site iframe." },
  );
}

export async function resolveElementHandle(frame: Frame, ref: string): Promise<ElementHandle<Element>> {
  if (typeof frame.evaluateHandle !== "function") {
    throw new FlamingoError("UPSTREAM_UNAVAILABLE", "Browser frame does not support element handles.");
  }
  const handle = await frame.evaluateHandle((targetRef: string) => {
    const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
    return rt ? rt.resolveRef(targetRef) : null;
  }, ref);
  const el = handle.asElement() as ElementHandle<Element> | null;
  if (!el) {
    await handle.dispose().catch(() => {});
    throw new FlamingoError(
      "NOT_FOUND",
      `Element ref '${ref}' was not found or is detached from the page.`,
      { hint: "Call browser_snapshot to capture the current page and obtain fresh [ref=eN] element references." },
    );
  }
  return el;
}

export function throwIfRuntimeError<T extends { ok: true }>(
  res: PreviewRuntimeResult<T> | null | undefined,
  op: string,
): T {
  if (!res) {
    throw new FlamingoError("INTERNAL_ERROR", `Preview runtime returned no result for '${op}'.`);
  }
  if (!res.ok) {
    if (res.code === "EVAL_ERROR") {
      throw new FlamingoError("INVALID_QUERY", res.message, { hint: PAGE_EVAL_HINT });
    }
    const code = res.code === "ELEMENT_NOT_FOUND" ? "NOT_FOUND" : "INVALID_QUERY";
    throw new FlamingoError(code, res.message, {
      ...(res.code === "ELEMENT_NOT_FOUND"
        ? { hint: "Call browser_snapshot to capture fresh element refs before interacting." }
        : {}),
    });
  }
  return res;
}

export async function refreshPreviewCookieIfNeeded(
  env: Env,
  origin: string,
  callerAuth: AuthContext,
  page: Page,
  tab: PreviewBrowserTabState,
): Promise<BrowserRoleInfo> {
  if (!tab.databaseId) {
    return tab.roleInfo ?? defaultRoleInfo(callerAuth);
  }
  const { auth: previewAuth, roleInfo } = await resolvePreviewAuth(env, callerAuth, tab.databaseId, tab.roleOverride);
  tab.roleInfo = roleInfo;
  const originUrl = new URL(origin);
  const token = await mintSitePreviewToken(env, {
    orgId: callerAuth.orgId,
    databaseId: tab.databaseId,
    auth: previewAuth,
    hideChrome: tab.hideChrome,
    ttlMs: PREVIEW_SESSION_KEEP_ALIVE_MS,
  });
  await page.setCookie({
    name: SITE_PREVIEW_COOKIE,
    value: token,
    url: origin,
    path: "/",
    httpOnly: true,
    sameSite: "Strict",
    secure: originUrl.protocol === "https:",
  });
  return roleInfo;
}

export async function captureTabSnapshot(
  page: Page,
  frame: Frame,
  state: PreviewBrowserSessionState,
  tab: PreviewBrowserTabState,
  callerAuth: AuthContext,
  opts?: {
    onlyInteractive?: boolean;
    includePatterns?: string[];
    turnDialogs?: BrowserDialogEvent[];
    note?: string;
  },
): Promise<BrowserSnapshotResult> {
  await drainInPageConsole(frame, tab);
  const rawSnap = (await frame.evaluate(() => {
    const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
    return rt ? rt.snapshot() : null;
  })) as PreviewRuntimeSnapshotOutput | null;

  const pageTitle = rawSnap?.title || (await page.title().catch(() => "")) || tab.title;
  const outerUrl = sanitizeDiagnosticUrl(page.url?.() || tab.url);
  tab.title = pageTitle;
  if (outerUrl && outerUrl !== "about:blank") {
    tab.url = outerUrl;
  }

  const rawYaml = rawSnap?.yaml ?? "- document: (empty)";
  const filteredYaml = filterAriaSnapshot(rawYaml, {
    onlyInteractive: opts?.onlyInteractive,
    includePatterns: opts?.includePatterns,
  });

  const dialogNotes: string[] = [];
  if (opts?.turnDialogs && opts.turnDialogs.length > 0) {
    for (const d of opts.turnDialogs) {
      if (d.autoHandled) {
        dialogNotes.push(
          `Modal ${d.type} dialog "${d.message}" was auto-${d.action} to prevent blocking. Call browser_handle_dialog before triggering to explicitly accept/dismiss or pass promptText.`,
        );
      }
    }
  }
  const combinedNote = [opts?.note, ...dialogNotes].filter(Boolean).join(" ") || undefined;

  return {
    sessionId: state.sessionId,
    url: tab.url,
    title: tab.title,
    ...(tab.route ? { route: tab.route } : {}),
    ...(tab.databaseId ? { databaseId: tab.databaseId } : {}),
    mode: tab.mode,
    role: tab.roleInfo ?? defaultRoleInfo(callerAuth),
    snapshot: filteredYaml || "- document: (no matching elements)",
    ...(state.tabs.length > 1 ? { tabs: buildTabSummaries(state) } : {}),
    ...(opts?.turnDialogs && opts.turnDialogs.length > 0 ? { dialogs: opts.turnDialogs } : {}),
    consoleSummary: consoleSummaryOf(tab),
    ...(combinedNote ? { note: combinedNote } : {}),
  };
}

export async function navigatePageToPrepared(
  page: Page,
  origin: string,
  prepared: PreparedPreview,
  tab: PreviewBrowserTabState,
  turnHooks: AttachedTurnHooks,
): Promise<void> {
  const originUrl = new URL(origin);
  if (prepared.previewCookieToken) {
    await page.setCookie({
      name: SITE_PREVIEW_COOKIE,
      value: prepared.previewCookieToken,
      url: origin,
      path: "/",
      httpOnly: true,
      sameSite: "Strict",
      secure: originUrl.protocol === "https:",
    });
  }

  tab.mode = prepared.mode;
  tab.databaseId = prepared.databaseId;
  tab.route = prepared.routeDisplay;
  tab.siteUrl = prepared.siteUrl;
  tab.framed = prepared.framed;
  tab.sandboxBase = prepared.sandboxBase;
  tab.roleInfo = prepared.roleInfo;
  tab.url = prepared.siteUrl ?? prepared.targetUrl;
  tab.lastConsoleSeq = 0;

  try {
    await page.goto(prepared.targetUrl, {
      waitUntil: "networkidle2",
      timeout: NAVIGATION_TIMEOUT_MS,
    });
  } catch (err) {
    if (!isNavigationTimeout(err)) throw err;
    appendConsole(tab, {
      level: "warning",
      type: "warning",
      text: `Navigation did not reach network idle within ${NAVIGATION_TIMEOUT_MS}ms; continuing with current page state.`,
      timestamp: Date.now(),
    });
  }

  await page.evaluate((name: string) => {
    window.name = name;
  }, `${TAB_NAME_PREFIX}${tab.tabId}`).catch(() => {});

  const frame = await requireTargetFrame(page, tab, origin);
  await settleFrame(frame, ACTION_SETTLE_MS);
  void turnHooks;
}

export function mapModifierToKey(mod: BrowserKeyModifier): KeyInput {
  if (mod === "ControlOrMeta") return "Control";
  return mod as KeyInput;
}

export async function pressKeySpec(page: Page, keySpec: string): Promise<void> {
  const parts = keySpec.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) {
    await page.keyboard.press(keySpec as KeyInput);
    return;
  }
  const modifiers = parts.slice(0, -1).map((m) => (m === "ControlOrMeta" ? "Control" : m) as KeyInput);
  const mainKey = parts[parts.length - 1]! as KeyInput;
  for (const mod of modifiers) {
    await page.keyboard.down(mod);
  }
  try {
    await page.keyboard.press(mainKey);
  } finally {
    for (const mod of [...modifiers].reverse()) {
      await page.keyboard.up(mod);
    }
  }
}
