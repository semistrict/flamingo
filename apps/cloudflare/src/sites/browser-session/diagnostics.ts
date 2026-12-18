import {
  FlamingoError,
  type AuthContext,
  type BrowserConsoleMessagesInput,
  type BrowserConsoleResult,
  type BrowserEvaluateInput,
  type BrowserEvaluateResult,
  type BrowserNetworkRequestsInput,
  type BrowserNetworkResult,
  type BrowserScreenshotResult,
  type BrowserSnapshotResult,
  type BrowserTakeScreenshotInput,
  type BrowserWaitForInput,
} from "@flamingo/protocol";
import type { FlamingoPreviewRuntimeContract as FlamingoPreviewRuntime } from "../browser-session-types.ts";
import { MAX_CAPTURE_HEIGHT, settleFrame } from "../preview.ts";
import { ACTION_SETTLE_MS, sleep, WAIT_FOR_TIMEOUT_MS } from "./connector.ts";
import {
  captureTabSnapshot,
  drainInPageConsole,
  requireTargetFrame,
  resolveElementHandle,
  throwIfRuntimeError,
} from "./frame-runtime.ts";
import type { PreviewSessionRunner } from "./lease-runner.ts";
import { CONSOLE_LEVEL_RANK, consoleSummaryOf } from "./tab-state.ts";

export async function takeScreenshot(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserTakeScreenshotInput,
): Promise<BrowserScreenshotResult> {
  if (input.fullPage && input.ref) {
    throw new FlamingoError("INVALID_QUERY", "'fullPage' cannot be combined with an element 'ref' screenshot.");
  }
  return runner.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab }) => {
    const format: "png" | "jpeg" = input.raw ? "png" : (input.type ?? "png");
    const mimeType: "image/png" | "image/jpeg" = format === "png" ? "image/png" : "image/jpeg";

    if (input.ref) {
      const handle = await resolveElementHandle(frame, input.ref);
      try {
        const box = await handle.boundingBox();
        const base64 = (await handle.screenshot({
          type: format,
          encoding: "base64",
          ...(format === "jpeg" ? { quality: 80 } : {}),
        })) as string;
        return {
          sessionId: state.sessionId,
          screenshotBase64: base64,
          mimeType,
          width: Math.ceil(box?.width ?? tab.device.width),
          height: Math.ceil(box?.height ?? tab.device.height),
          url: tab.url,
          title: tab.title,
          ...(input.element ? { element: input.element } : {}),
          ref: input.ref,
        };
      } finally {
        await handle.dispose().catch(() => {});
      }
    }

    let captureHeight = tab.device.height;
    if (input.fullPage) {
      const contentHeight = await frame
        .evaluate(() => {
          const docEl = document.documentElement;
          const body = document.body;
          return Math.ceil(
            Math.max(docEl?.scrollHeight ?? 0, body?.scrollHeight ?? 0, docEl?.offsetHeight ?? 0, body?.offsetHeight ?? 0),
          );
        })
        .catch(() => tab.device.height);
      captureHeight = Math.min(Math.max(contentHeight, tab.device.height), MAX_CAPTURE_HEIGHT);
      if (captureHeight !== tab.device.height) {
        await page.setViewport({
          width: tab.device.width,
          height: captureHeight,
          deviceScaleFactor: tab.device.deviceScaleFactor,
          isMobile: tab.device.isMobile,
          hasTouch: tab.device.hasTouch,
          isLandscape: tab.device.isLandscape,
        });
        await settleFrame(frame, 0);
      }
    }

    try {
      const base64 = (await page.screenshot({
        type: format,
        encoding: "base64",
        fullPage: false,
        ...(format === "jpeg" ? { quality: 80 } : {}),
      })) as string;
      return {
        sessionId: state.sessionId,
        screenshotBase64: base64,
        mimeType,
        width: tab.device.width,
        height: captureHeight,
        url: tab.url,
        title: tab.title,
      };
    } finally {
      if (captureHeight !== tab.device.height) {
        await page
          .setViewport({
            width: tab.device.width,
            height: tab.device.height,
            deviceScaleFactor: tab.device.deviceScaleFactor,
            isMobile: tab.device.isMobile,
            hasTouch: tab.device.hasTouch,
            isLandscape: tab.device.isLandscape,
          })
          .catch(() => {});
      }
    }
  });
}

export async function consoleMessages(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserConsoleMessagesInput,
): Promise<BrowserConsoleResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ frame, state, tab }) => {
    await drainInPageConsole(frame, tab);
    const maxRank = CONSOLE_LEVEL_RANK[input.level ?? "info"];
    const filtered = tab.consoleMessages.filter((m) => CONSOLE_LEVEL_RANK[m.level] <= maxRank);
    const summary = consoleSummaryOf(tab);
    const pageErrors = [...tab.pageErrors];
    if (input.clear) {
      tab.consoleMessages = [];
      tab.pageErrors = [];
    }
    return {
      sessionId: state.sessionId,
      url: tab.url,
      total: summary.total,
      errors: summary.errors,
      warnings: summary.warnings,
      messages: filtered,
      pageErrors,
    };
  });
}

export async function networkRequests(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserNetworkRequestsInput,
): Promise<BrowserNetworkResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ state, tab }) => {
    const includeStatic = input.includeStatic ?? false;
    const filtered = includeStatic
      ? [...tab.networkRequests]
      : tab.networkRequests.filter((req) => {
          const isFailed = Boolean(req.failure || req.blocked || (req.status !== undefined && req.status >= 400));
          const isDynamic = req.resourceType === "fetch" || req.resourceType === "xhr" || req.resourceType === "document";
          return isFailed || isDynamic;
        });
    if (input.clear) {
      tab.networkRequests = [];
    }
    return {
      sessionId: state.sessionId,
      url: tab.url,
      total: filtered.length,
      requests: filtered,
    };
  });
}

export async function evaluate(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserEvaluateInput,
): Promise<BrowserEvaluateResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ frame, state, tab, hooks }) => {
    const res = await frame.evaluate(
      (fnSource: string, ref: string | null) => {
        const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
        return rt ? rt.evaluateFn(fnSource, ref) : null;
      },
      input.function,
      input.ref ?? null,
    );
    const ok = throwIfRuntimeError(res, "browser_evaluate");
    await drainInPageConsole(frame, tab);
    return {
      sessionId: state.sessionId,
      url: tab.url,
      value: ok.value,
      valueJson: ok.valueJson,
      ...(hooks.turnDialogs.length > 0 ? { dialogs: hooks.turnDialogs } : {}),
    };
  });
}

export async function waitFor(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserWaitForInput,
): Promise<BrowserSnapshotResult> {
  if (input.time === undefined && !input.text && !input.textGone) {
    throw new FlamingoError("INVALID_QUERY", "Provide at least one of 'time', 'text', or 'textGone' to browser_wait_for.");
  }
  return runner.withActiveTab(auth, input.sessionId, async ({ page, state, tab, hooks }) => {
    if (input.time !== undefined && input.time > 0) {
      await sleep(Math.min(input.time * 1000, 30_000));
    }
    const deadline = Date.now() + WAIT_FOR_TIMEOUT_MS;
    const pageHasText = async (needle: string): Promise<boolean> => {
      const activeFrame = await requireTargetFrame(page, tab, runner.origin);
      return activeFrame
        .evaluate((n: string) => {
          const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
          return rt ? rt.hasText(n) : (document.body?.innerText || "").includes(n);
        }, needle)
        .catch(() => false);
    };

    if (input.textGone) {
      while (await pageHasText(input.textGone)) {
        if (Date.now() > deadline) {
          throw new FlamingoError(
            "INTERNAL_ERROR",
            `Timed out after ${WAIT_FOR_TIMEOUT_MS}ms waiting for text to disappear: "${input.textGone}".`,
            { retryable: true },
          );
        }
        await sleep(150);
      }
    }
    if (input.text) {
      while (!(await pageHasText(input.text))) {
        if (Date.now() > deadline) {
          throw new FlamingoError(
            "INTERNAL_ERROR",
            `Timed out after ${WAIT_FOR_TIMEOUT_MS}ms waiting for text to appear: "${input.text}".`,
            { retryable: true },
          );
        }
        await sleep(150);
      }
    }

    const nextFrame = await requireTargetFrame(page, tab, runner.origin);
    await settleFrame(nextFrame, ACTION_SETTLE_MS);
    return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
  });
}
