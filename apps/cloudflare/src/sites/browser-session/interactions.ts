import {
  FlamingoError,
  resolvePreviewDevice,
  type AuthContext,
  type BrowserClickInput,
  type BrowserDialogResult,
  type BrowserDragInput,
  type BrowserFileUploadInput,
  type BrowserFillFormInput,
  type BrowserHandleDialogInput,
  type BrowserHoverInput,
  type BrowserMouseClickInput,
  type BrowserMouseDragInput,
  type BrowserMouseMoveInput,
  type BrowserPressKeyInput,
  type BrowserResizeInput,
  type BrowserSelectOptionInput,
  type BrowserSetRoleInput,
  type BrowserSnapshotInput,
  type BrowserSnapshotResult,
  type BrowserTypeInput,
} from "@flamingo/protocol";
import type {
  FlamingoPreviewRuntimeContract as FlamingoPreviewRuntime,
  PreviewBrowserRoleOverride,
} from "../browser-session-types.ts";
import { preparePreview, settleFrame, type PreparedPreview } from "./prepare.ts";
import { applyPageEmulation, restoreEmulationViaCdp } from "./cdp-page.ts";
import {
  ACTION_SETTLE_MS,
  memberStub,
  noActiveSessionError,
  PREVIEW_SESSION_KEEP_ALIVE_MS,
} from "./connector.ts";
import {
  captureTabSnapshot,
  mapModifierToKey,
  navigatePageToPrepared,
  pressKeySpec,
  requireTargetFrame,
  resolveElementHandle,
  throwIfRuntimeError,
} from "./frame-runtime.ts";
import type { PreviewSessionRunner } from "./lease-runner.ts";

export async function snapshot(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserSnapshotInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
    return captureTabSnapshot(page, frame, state, tab, auth, {
      onlyInteractive: input.onlyInteractive,
      includePatterns: input.includePatterns,
      turnDialogs: hooks.turnDialogs,
    });
  });
}

export async function click(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserClickInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
    const handle = await resolveElementHandle(frame, input.ref);
    const modifiers = (input.modifiers ?? []).map(mapModifierToKey);
    try {
      for (const mod of modifiers) await page.keyboard.down(mod);
      await handle.click({
        button: input.button ?? "left",
        count: input.doubleClick ? 2 : 1,
      });
    } finally {
      for (const mod of [...modifiers].reverse()) await page.keyboard.up(mod).catch(() => {});
      await handle.dispose().catch(() => {});
    }
    const nextFrame = await requireTargetFrame(page, tab, runner.origin);
    await settleFrame(nextFrame, ACTION_SETTLE_MS);
    return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
  });
}

export async function hover(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserHoverInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
    const handle = await resolveElementHandle(frame, input.ref);
    try {
      await handle.hover();
    } finally {
      await handle.dispose().catch(() => {});
    }
    await settleFrame(frame, ACTION_SETTLE_MS);
    return captureTabSnapshot(page, frame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
  });
}

export async function drag(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserDragInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
    const startInfo = await frame.evaluate((ref: string) => {
      const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
      return rt && typeof rt.refInfo === "function" ? rt.refInfo(ref) : null;
    }, input.startRef);
    const useHtml5Drag = Boolean(startInfo && startInfo.ok && startInfo.isDraggable);

    if (useHtml5Drag) {
      const res = await frame.evaluate(
        (sRef: string, eRef: string) => {
          const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
          return rt ? rt.dragElements(sRef, eRef) : null;
        },
        input.startRef,
        input.endRef,
      );
      throwIfRuntimeError(res, "browser_drag");
    } else {
      const startHandle = await resolveElementHandle(frame, input.startRef);
      const endHandle = await resolveElementHandle(frame, input.endRef);
      try {
        const startBox = await startHandle.boundingBox();
        const endBox = await endHandle.boundingBox();
        if (!startBox || !endBox) {
          throw new FlamingoError(
            "INVALID_QUERY",
            "Cannot drag elements that have no visible bounding box.",
          );
        }
        await page.mouse.move(startBox.x + startBox.width / 2, startBox.y + startBox.height / 2);
        await page.mouse.down();
        await page.mouse.move(endBox.x + endBox.width / 2, endBox.y + endBox.height / 2, { steps: 5 });
        await page.mouse.up();
      } finally {
        await startHandle.dispose().catch(() => {});
        await endHandle.dispose().catch(() => {});
      }
    }

    const nextFrame = await requireTargetFrame(page, tab, runner.origin);
    await settleFrame(nextFrame, ACTION_SETTLE_MS);
    return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
  });
}

export async function type(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserTypeInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
    if (input.slowly) {
      const handle = await resolveElementHandle(frame, input.ref);
      try {
        await handle.click();
        await page.keyboard.type(input.text, { delay: 15 });
      } finally {
        await handle.dispose().catch(() => {});
      }
    } else {
      const res = await frame.evaluate(
        (ref: string, text: string) => {
          const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
          return rt ? rt.fillElement(ref, text) : null;
        },
        input.ref,
        input.text,
      );
      throwIfRuntimeError(res, "browser_type");
    }

    if (input.submit) {
      await page.keyboard.press("Enter");
    }
    const nextFrame = await requireTargetFrame(page, tab, runner.origin);
    await settleFrame(nextFrame, ACTION_SETTLE_MS);
    return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
  });
}

export async function fillForm(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserFillFormInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
    for (const field of input.fields) {
      if (field.type === "textbox" || field.type === "slider") {
        const res = await frame.evaluate(
          (ref: string, value: string) => {
            const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
            return rt ? rt.fillElement(ref, value) : null;
          },
          field.ref,
          field.value,
        );
        throwIfRuntimeError(res, `browser_fill_form(${field.name})`);
      } else if (field.type === "checkbox" || field.type === "radio") {
        const res = await frame.evaluate(
          (ref: string, checked: boolean) => {
            const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
            return rt ? rt.setChecked(ref, checked) : null;
          },
          field.ref,
          field.value === "true",
        );
        throwIfRuntimeError(res, `browser_fill_form(${field.name})`);
      } else if (field.type === "combobox") {
        const res = await frame.evaluate(
          (ref: string, values: string[]) => {
            const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
            return rt ? rt.selectOption(ref, values) : null;
          },
          field.ref,
          [field.value],
        );
        throwIfRuntimeError(res, `browser_fill_form(${field.name})`);
      }
    }
    const nextFrame = await requireTargetFrame(page, tab, runner.origin);
    await settleFrame(nextFrame, ACTION_SETTLE_MS);
    return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
  });
}

export async function selectOption(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserSelectOptionInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
    const res = await frame.evaluate(
      (ref: string, values: string[]) => {
        const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
        return rt ? rt.selectOption(ref, values) : null;
      },
      input.ref,
      input.values,
    );
    throwIfRuntimeError(res, "browser_select_option");
    const nextFrame = await requireTargetFrame(page, tab, runner.origin);
    await settleFrame(nextFrame, ACTION_SETTLE_MS);
    return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
  });
}

export async function pressKey(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserPressKeyInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ page, tab, state, hooks }) => {
    await pressKeySpec(page, input.key);
    const nextFrame = await requireTargetFrame(page, tab, runner.origin);
    await settleFrame(nextFrame, ACTION_SETTLE_MS);
    return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
  });
}

export async function mouseMoveXy(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserMouseMoveInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
    await page.mouse.move(input.x, input.y);
    await settleFrame(frame, ACTION_SETTLE_MS);
    return captureTabSnapshot(page, frame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
  });
}

export async function mouseClickXy(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserMouseClickInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ page, state, tab, hooks }) => {
    await page.mouse.click(input.x, input.y, {
      button: input.button ?? "left",
      count: input.doubleClick ? 2 : 1,
    });
    const nextFrame = await requireTargetFrame(page, tab, runner.origin);
    await settleFrame(nextFrame, ACTION_SETTLE_MS);
    return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
  });
}

export async function mouseDragXy(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserMouseDragInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ page, state, tab, hooks }) => {
    await page.mouse.move(input.startX, input.startY);
    await page.mouse.down();
    await page.mouse.move(input.endX, input.endY, { steps: 5 });
    await page.mouse.up();
    const nextFrame = await requireTargetFrame(page, tab, runner.origin);
    await settleFrame(nextFrame, ACTION_SETTLE_MS);
    return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
  });
}

export async function handleDialog(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserHandleDialogInput,
): Promise<BrowserDialogResult> {
  const member = memberStub(runner.env, auth);
  const { leaseId, state } = await runner.acquireSessionLease(auth, input.sessionId);
  if (!state || state.tabs.length === 0) {
    throw noActiveSessionError(input.sessionId);
  }
  let leaseHeld = true;
  try {
    const tab = state.tabs[state.activeTabIndex]!;
    tab.dialogPolicy = {
      accept: input.accept,
      ...(input.promptText !== undefined ? { promptText: input.promptText } : {}),
    };
    await runner.saveSession(auth, state, {
      leaseId,
      expectedVersion: state.version ?? 0,
      releaseLease: true,
    });
    leaseHeld = false;
    return {
      sessionId: state.sessionId,
      status: "queued",
      accept: input.accept,
      ...(input.promptText !== undefined ? { promptText: input.promptText } : {}),
      note: `Next alert/confirm/prompt dialog triggered during a subsequent attached browser tool action on this tab will be ${input.accept ? "accepted" : "dismissed"}${input.promptText !== undefined ? ` with promptText=${JSON.stringify(input.promptText)}` : ""}.`,
    };
  } finally {
    if (leaseHeld) {
      await member.releasePreviewSessionLease(state.sessionId, leaseId).catch(() => {});
    }
  }
}

export async function fileUpload(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserFileUploadInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab(auth, input.sessionId, async ({ page, frame, state, tab, hooks }) => {
    const res = await frame.evaluate(
      (ref: string, files: Array<{ name: string; mimeType: string; contentBase64: string }>) => {
        const rt = (window as Window & { __flamingoPreview?: FlamingoPreviewRuntime }).__flamingoPreview;
        return rt ? rt.uploadFiles(ref, files) : null;
      },
      input.ref,
      input.files,
    );
    throwIfRuntimeError(res, "browser_file_upload");
    const nextFrame = await requireTargetFrame(page, tab, runner.origin);
    await settleFrame(nextFrame, ACTION_SETTLE_MS);
    return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
  });
}

export async function resize(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserResizeInput,
): Promise<BrowserSnapshotResult> {
  return runner.withActiveTab<BrowserSnapshotResult, undefined>(
    auth,
    input.sessionId,
    async ({ page, state, tab, hooks }) => {
      const nextDevice = resolvePreviewDevice({
        device: input.device ?? tab.device.device,
        width: input.width ?? (input.device ? undefined : tab.device.width),
        height: input.height ?? (input.device ? undefined : tab.device.height),
        deviceScaleFactor: input.device ? undefined : tab.device.deviceScaleFactor,
        isMobile: input.device ? undefined : tab.device.isMobile,
        hasTouch: input.device ? undefined : tab.device.hasTouch,
        userAgent: input.device ? undefined : tab.device.userAgent,
      });
      const colorScheme = input.colorScheme ?? tab.colorScheme;
      tab.device = nextDevice;
      tab.colorScheme = colorScheme;
      const appliedViaCdp = await restoreEmulationViaCdp(page, nextDevice, colorScheme);
      if (!appliedViaCdp) {
        await applyPageEmulation(page, nextDevice, colorScheme);
      }
      const nextFrame = await requireTargetFrame(page, tab, runner.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, { turnDialogs: hooks.turnDialogs });
    },
    {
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
              colorScheme: input.colorScheme ?? tab.colorScheme,
              hideChrome: tab.hideChrome,
              asRoles: tab.roleOverride?.asRoles,
              asUser: tab.roleOverride?.asUser,
            },
            { cookieTtlMs: PREVIEW_SESSION_KEEP_ALIVE_MS },
          );
          return { interceptedHtml: prepared.interceptedHtml, data: undefined };
        }
        return { data: undefined };
      },
    },
  );
}

export async function setRole(
  runner: PreviewSessionRunner,
  auth: AuthContext,
  input: BrowserSetRoleInput,
): Promise<BrowserSnapshotResult> {
  const nextOverride: PreviewBrowserRoleOverride | undefined =
    input.roles === null
      ? undefined
      : {
          asRoles: input.roles,
          ...(input.user ? { asUser: input.user } : {}),
        };

  return runner.withActiveTab<BrowserSnapshotResult, PreparedPreview>(
    auth,
    input.sessionId,
    async ({ page, state, tab, hooks, preparedData: prepared }) => {
      tab.roleOverride = nextOverride;
      tab.roleInfo = prepared.roleInfo;
      tab.consoleMessages = [];
      tab.pageErrors = [];
      tab.networkRequests = [];
      tab.lastConsoleSeq = 0;
      await navigatePageToPrepared(page, runner.origin, prepared, tab, hooks);
      if (tab.history && typeof tab.historyIndex === "number" && tab.history[tab.historyIndex]) {
        tab.history[tab.historyIndex] = {
          ...tab.history[tab.historyIndex]!,
          roleOverride: nextOverride,
        };
      }
      const nextFrame = await requireTargetFrame(page, tab, runner.origin);
      await settleFrame(nextFrame, ACTION_SETTLE_MS);
      return captureTabSnapshot(page, nextFrame, state, tab, auth, {
        turnDialogs: hooks.turnDialogs,
        note:
          input.roles === null
            ? "Reset preview browser to the logged-in user's real identity and roles."
            : `Switched preview browser to simulated roles [${(prepared.roleInfo?.roles ?? []).join(", ")}].`,
      });
    },
    {
      skipRuntime: true,
      skipCookieRefresh: true,
      prepareForTab: async ({ tab }) => {
        if (!tab.databaseId) {
          throw new FlamingoError(
            "INVALID_QUERY",
            "Active preview tab is not viewing a database-backed hosted site.",
            { hint: "Navigate to a database page with browser_navigate({ databaseId, route }) before switching roles." },
          );
        }
        const prepared = await preparePreview(
          runner.env,
          runner.origin,
          auth,
          {
            databaseId: tab.databaseId,
            route: tab.route,
            html: tab.mode === "draft" ? tab.draftHtml : undefined,
            colorScheme: tab.colorScheme,
            hideChrome: tab.hideChrome,
            asRoles: nextOverride?.asRoles,
            asUser: nextOverride?.asUser,
          },
          { cookieTtlMs: PREVIEW_SESSION_KEEP_ALIVE_MS },
        );
        return {
          skipRuntime: true,
          skipCookieRefresh: true,
          interceptedHtml: prepared.interceptedHtml,
          data: prepared,
        };
      },
    },
  );
}
