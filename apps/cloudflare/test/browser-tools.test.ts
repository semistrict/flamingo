import { env } from "./env.ts";
import { describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Dialog, ElementHandle, Frame, HTTPRequest, Page } from "@cloudflare/puppeteer";
import { createId, doNames, toFlamingoError, type AuthContext, type QueryRequest, type RecordEnvelope } from "@flamingo/protocol";
import { SiteDatabaseCapability } from "../src/rpc-gateway.ts";
import { PreviewBrowserService, type PreviewBrowserConnector } from "../src/sites/browser-session.ts";
import { previewPage, sanitizeDiagnosticUrl } from "../src/sites/preview.ts";
import { mintSitePreviewToken, SITE_PREVIEW_COOKIE, readSitePreviewToken } from "../src/sites/preview-token.ts";
import { mintSandboxToken } from "../src/sites/sandbox-token.ts";
import { filterAriaSnapshot } from "../src/sites/snapshot-filter.ts";
import { currentSiteAuth, resolvePreviewAuth, resolveSitePreviewCookie, shellCachePartition } from "../src/sites/viewer.ts";
import { createFakeLauncher, FAKE_BROWSER, FAKE_PNG_B64 } from "./fake-browser.ts";

interface FakeTabRecord {
  targetId: string;
  windowName: string;
  url: string;
  sandboxFrameUrl: string;
  sandboxAttr: string | null;
  missingIframe?: boolean;
  history: string[];
  historyIndex: number;
  title: string;
  yaml: string;
  bodyText: string;
  contentHeight: number;
  cookies: Array<Record<string, unknown>>;
  viewport: { width: number; height: number; deviceScaleFactor?: number; isMobile?: boolean; hasTouch?: boolean; isLandscape?: boolean };
  colorScheme: string;
  runtimeVersion: number;
  refs: Set<string>;
  draggableRefs: Set<string>;
  closed: boolean;
  consoleSeq: number;
  inPageConsole: Array<{ seq: number; level: "error" | "warning" | "info" | "debug"; type: string; text: string; timestamp: number }>;
  inPageErrors: Array<{ seq: number; message: string }>;
  nextDialogOnClick?: { type: string; message: string; defaultValue?: string };
}

function createFakeStatefulConnector(opts?: {
  initialYaml?: string;
  initialBodyText?: string;
  initialTitle?: string;
  subresourceRequests?: Array<{ url: string; method?: string; resourceType?: string }>;
  nextReconnectError?: Error | null;
}) {
  const actions: string[] = [];
  const dialogOutcomes: Array<{ message: string; accepted: boolean; promptText?: string }> = [];
  const tabs: FakeTabRecord[] = [];
  const allTabs: FakeTabRecord[] = [];
  const externalContexts = new Map<string, { id: string; closed: boolean; tabs: FakeTabRecord[] }>();
  const acquiredAllowedDomains: Array<string[] | undefined> = [];
  let nextReconnectError: Error | null = opts?.nextReconnectError ?? null;
  let nextCloseError: Error | null = null;
  let nextCloseErrorCount = 0;
  let nextTargetId = 1;
  let nextContextId = 1;
  let acquireCount = 0;
  let reconnectCount = 0;
  let disconnectCount = 0;
  let browserCloseCount = 0;

  const makeTabRecord = (): FakeTabRecord => {
    const rec: FakeTabRecord = {
      targetId: `target_${nextTargetId++}`,
      windowName: "",
      url: "about:blank",
      sandboxFrameUrl: "https://flamingo.test/sandbox/fake_tok/",
      sandboxAttr: "allow-scripts allow-forms allow-modals",
      history: [],
      historyIndex: -1,
      title: opts?.initialTitle ?? "Flamingo App",
      yaml:
        opts?.initialYaml ??
        [
          '- heading "Tasks" [level=1] [ref=e1]',
          '- textbox "New Task" [ref=e2]: ""',
          '- checkbox "Urgent" [ref=e3]',
          '- combobox "Status" [ref=e4]:',
          '  - option "Open" [selected] [ref=e5]',
          '  - option "Done" [ref=e6]',
          '- button "Add Task" [ref=e7] [cursor=pointer]',
          '- link "Settings" [ref=e8]:',
          "  - /url: /settings",
        ].join("\n"),
      bodyText: opts?.initialBodyText ?? "Tasks Add Task Settings",
      contentHeight: 1600,
      cookies: [],
      viewport: { width: 1280, height: 800 },
      colorScheme: "dark",
      runtimeVersion: 0,
      refs: new Set(["e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8"]),
      draggableRefs: new Set(["e1"]),
      closed: false,
      consoleSeq: 0,
      inPageConsole: [],
      inPageErrors: [],
    };
    allTabs.push(rec);
    return rec;
  };

  const makePage = (rec: FakeTabRecord): Page => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const emit = (event: string, ...args: unknown[]) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    };

    const dispatchReq = (spec: { url: string; method?: string; resourceType?: string }) => {
      let handled = false;
      const req = {
        url: () => spec.url,
        method: () => spec.method ?? "GET",
        resourceType: () => spec.resourceType ?? "document",
        isInterceptResolutionHandled: () => handled,
        respond: async () => {
          handled = true;
        },
        continue: async () => {
          handled = true;
          emit("response", {
            url: () => spec.url,
            status: () => 200,
            statusText: () => "OK",
            request: () => ({ method: () => spec.method ?? "GET", resourceType: () => spec.resourceType ?? "document" }),
          });
        },
        abort: async () => {
          handled = true;
          emit("requestfailed", {
            ...req,
            failure: () => ({ errorText: "net::ERR_BLOCKED_BY_CLIENT" }),
          });
        },
      } as unknown as HTTPRequest;
      emit("request", req);
    };

    const triggerDialogIfPending = () => {
      const pending = rec.nextDialogOnClick;
      if (!pending) return;
      rec.nextDialogOnClick = undefined;
      const dialog = {
        type: () => pending.type,
        message: () => pending.message,
        defaultValue: () => pending.defaultValue ?? "",
        accept: async (promptText?: string) => {
          dialogOutcomes.push({ message: pending.message, accepted: true, promptText });
        },
        dismiss: async () => {
          dialogOutcomes.push({ message: pending.message, accepted: false });
        },
      } as unknown as Dialog;
      emit("dialog", dialog);
    };

    const makeElementHandle = (ref: string): ElementHandle<Element> =>
      ({
        asElement() {
          return this;
        },
        click: async (clickOpts?: { button?: string; count?: number }) => {
          actions.push(`click:${ref}:${clickOpts?.button ?? "left"}:${clickOpts?.count ?? 1}`);
          triggerDialogIfPending();
        },
        hover: async () => {
          actions.push(`hover:${ref}`);
        },
        boundingBox: async () => ({ x: 100, y: 200, width: 80, height: 32 }),
        screenshot: async (shotOpts?: { type?: string }) => {
          actions.push(`elementScreenshot:${ref}:${shotOpts?.type ?? "png"}`);
          return FAKE_PNG_B64;
        },
        dispose: async () => {},
      }) as unknown as ElementHandle<Element>;

    const makeFrame = (isSandboxIframe: boolean) =>
      ({
        url: () => (isSandboxIframe ? rec.sandboxFrameUrl : rec.url),
        evaluateHandle: async (_fn: unknown, ref: string) => {
          if (!rec.refs.has(ref)) {
            return { asElement: () => null, dispose: async () => {} };
          }
          return makeElementHandle(ref);
        },
        evaluate: async (fn: string | ((...args: unknown[]) => unknown), ...args: unknown[]) => {
          if (typeof fn === "string") {
            rec.runtimeVersion = 2;
            actions.push("installRuntime");
            return undefined;
          }
          const src = fn.toString();
          if (src.includes("__flamingoPreview?.version")) return rec.runtimeVersion;
          if (src.includes("drainConsole")) {
            const afterSeq = Number(args[0] ?? 0);
            return {
              entries: rec.inPageConsole.filter((e) => e.seq > afterSeq),
              pageErrors: rec.inPageErrors.filter((e) => e.seq > afterSeq).map((e) => e.message),
              lastSeq: rec.consoleSeq,
            };
          }
          if (src.includes("rt.refInfo")) {
            const ref = String(args[0]);
            if (!rec.refs.has(ref)) return { ok: false, code: "ELEMENT_NOT_FOUND", message: `Ref '${ref}' not found.` };
            return {
              ok: true,
              x: 100,
              y: 200,
              width: 80,
              height: 32,
              tagName: "div",
              editable: false,
              isSelect: false,
              isCheckboxOrRadio: false,
              isFileInput: false,
              isDraggable: rec.draggableRefs.has(ref),
              disabled: false,
            };
          }
          if (src.includes("rt.snapshot()")) {
            return { url: rec.url, title: rec.title, yaml: rec.yaml, refCount: rec.refs.size };
          }
          if (src.includes("rt.fillElement")) {
            const [ref, val] = args as [string, string];
            if (!rec.refs.has(ref)) return { ok: false, code: "ELEMENT_NOT_FOUND", message: `Ref '${ref}' not found.` };
            actions.push(`fill:${ref}=${val}`);
            return { ok: true };
          }
          if (src.includes("rt.setChecked")) {
            const [ref, checked] = args as [string, boolean];
            if (!rec.refs.has(ref)) return { ok: false, code: "ELEMENT_NOT_FOUND", message: `Ref '${ref}' not found.` };
            actions.push(`setChecked:${ref}=${String(checked)}`);
            return { ok: true };
          }
          if (src.includes("rt.selectOption")) {
            const [ref, values] = args as [string, string[]];
            if (!rec.refs.has(ref)) return { ok: false, code: "ELEMENT_NOT_FOUND", message: `Ref '${ref}' not found.` };
            actions.push(`selectOption:${ref}=${values.join(",")}`);
            return { ok: true };
          }
          if (src.includes("rt.dragElements")) {
            const [sRef, eRef] = args as [string, string];
            actions.push(`drag:${sRef}->${eRef}`);
            return { ok: true };
          }
          if (src.includes("rt.uploadFiles")) {
            const [ref, files] = args as [string, Array<{ name: string }>];
            if (!rec.refs.has(ref)) return { ok: false, code: "ELEMENT_NOT_FOUND", message: `Ref '${ref}' not found.` };
            actions.push(`upload:${ref}=${files.map((f) => f.name).join(",")}`);
            return { ok: true };
          }
          if (src.includes("rt.hasText")) {
            return rec.bodyText.includes(String(args[0]));
          }
          if (src.includes("rt.evaluateFn")) {
            const [fnSrc, ref] = args as [string, string | null];
            if (ref && !rec.refs.has(ref)) {
              return { ok: false, code: "ELEMENT_NOT_FOUND", message: `Ref '${ref}' not found.` };
            }
            actions.push(`evaluate:${ref ?? "page"}:${fnSrc}`);
            const value = ref ? { ref, tag: "BUTTON" } : { title: rec.title, ok: true };
            return { ok: true, value, valueJson: JSON.stringify(value, null, 2) };
          }
          if (src.includes("scrollHeight")) return rec.contentHeight;
          if (src.includes("readyState")) return true;
          return undefined;
        },
      }) as unknown as Frame;

    const mainFrameObj = makeFrame(false);
    const sandboxFrameObj = makeFrame(true);

    const page = {
      target: () => ({ id: rec.targetId }),
      url: () => rec.url,
      title: async () => rec.title,
      setUserAgent: async (ua: string) => {
        actions.push(`setUserAgent:${ua}`);
      },
      setViewport: async (vp: FakeTabRecord["viewport"]) => {
        rec.viewport = vp;
        actions.push(`setViewport:${vp.width}x${vp.height}`);
      },
      emulateMediaFeatures: async (features: Array<{ name: string; value: string }>) => {
        rec.colorScheme = features[0]?.value ?? rec.colorScheme;
      },
      createCDPSession: async () => ({
        send: async (method: string, params?: Record<string, unknown>) => {
          actions.push(`cdp:${method}`);
          if (method === "Emulation.setDeviceMetricsOverride" && params) {
            rec.viewport = {
              width: Number(params.width ?? rec.viewport.width),
              height: Number(params.height ?? rec.viewport.height),
              deviceScaleFactor: Number(params.deviceScaleFactor ?? 1),
              isMobile: Boolean(params.mobile),
              hasTouch: rec.viewport.hasTouch,
              isLandscape: (params.screenOrientation as { type?: string } | undefined)?.type === "landscapePrimary",
            };
          } else if (method === "Emulation.setEmulatedMedia" && params) {
            const features = params.features as Array<{ name: string; value: string }> | undefined;
            if (features?.[0]?.value) rec.colorScheme = features[0].value;
          } else if (method === "Emulation.setTouchEmulationEnabled" && params) {
            rec.viewport.hasTouch = Boolean(params.enabled);
          }
        },
        detach: async () => {},
      }),
      setCookie: async (...items: Array<Record<string, unknown>>) => {
        rec.cookies.push(...items);
      },
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(fn);
        listeners.set(event, set);
        return page;
      },
      off: (event: string, fn: (...args: unknown[]) => void) => {
        listeners.get(event)?.delete(fn);
        return page;
      },
      setRequestInterception: async () => {},
      goto: async (url: string) => {
        rec.url = url;
        rec.runtimeVersion = 0;
        if (url.includes("/sites/")) {
          // Keep any custom sandbox URL if explicitly overridden by a test; otherwise align with origin /sandbox/
          if (!rec.sandboxFrameUrl.startsWith("https://evil")) {
            rec.sandboxFrameUrl = "https://flamingo.test/sandbox/fake_tok/";
          }
        }
        rec.history = rec.history.slice(0, rec.historyIndex + 1);
        rec.history.push(url);
        rec.historyIndex = rec.history.length - 1;
        actions.push(`goto:${url}`);
        dispatchReq({ url, method: "GET", resourceType: "document" });
        for (const extra of opts?.subresourceRequests ?? []) {
          dispatchReq(extra);
        }
        return { status: () => 200 };
      },
      goBack: async () => {
        if (rec.historyIndex > 0) {
          rec.historyIndex -= 1;
          rec.url = rec.history[rec.historyIndex]!;
        }
        actions.push(`goBack:${rec.url}`);
        return null;
      },
      goForward: async () => {
        if (rec.historyIndex < rec.history.length - 1) {
          rec.historyIndex += 1;
          rec.url = rec.history[rec.historyIndex]!;
        }
        actions.push(`goForward:${rec.url}`);
        return null;
      },
      reload: async () => {
        actions.push(`reload:${rec.url}`);
        return null;
      },
      bringToFront: async () => {
        actions.push(`bringToFront:${rec.targetId}`);
      },
      close: async () => {
        rec.closed = true;
        actions.push(`closeTab:${rec.targetId}`);
      },
      $: async (selector: string) => {
        if (selector === "#flamingo-site" && rec.url.includes("/sites/") && !rec.missingIframe) {
          return {
            evaluate: async () => rec.sandboxAttr,
            contentFrame: async () => sandboxFrameObj,
            dispose: async () => {},
          };
        }
        return null;
      },
      mainFrame: () => mainFrameObj,
      evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
        const src = fn.toString();
        if (src.includes("window.name =")) {
          rec.windowName = String(args[0]);
          return undefined;
        }
        if (src.includes("window.name")) return rec.windowName;
        return undefined;
      },
      screenshot: async (shotOpts?: { type?: string }) => {
        actions.push(`screenshot:${shotOpts?.type ?? "png"}:${rec.viewport.width}x${rec.viewport.height}`);
        return FAKE_PNG_B64;
      },
      keyboard: {
        down: async (key: string) => {
          actions.push(`keyDown:${key}`);
        },
        up: async (key: string) => {
          actions.push(`keyUp:${key}`);
        },
        press: async (key: string) => {
          actions.push(`keyPress:${key}`);
        },
        type: async (text: string) => {
          actions.push(`keyType:${text}`);
        },
      },
      mouse: {
        move: async (x: number, y: number) => {
          actions.push(`mouseMove:${x},${y}`);
        },
        down: async () => {
          actions.push("mouseDown");
        },
        up: async () => {
          actions.push("mouseUp");
        },
        click: async (x: number, y: number, clickOpts?: { button?: string; count?: number }) => {
          actions.push(`mouseClick:${x},${y}:${clickOpts?.button ?? "left"}:${clickOpts?.count ?? 1}`);
        },
      },
    } as unknown as Page;

    return page;
  };

  const makeBrowser = (): Browser =>
    ({
      newPage: async () => {
        const rec = makeTabRecord();
        tabs.push(rec);
        return makePage(rec);
      },
      pages: async () => tabs.filter((t) => !t.closed).map(makePage),
      createBrowserContext: async () => {
        const ctxId = `ctx_${nextContextId++}`;
        const ctxEntry = { id: ctxId, closed: false, tabs: [] as FakeTabRecord[] };
        externalContexts.set(ctxId, ctxEntry);
        return {
          id: ctxId,
          newPage: async () => {
            const rec = makeTabRecord();
            ctxEntry.tabs.push(rec);
            return makePage(rec);
          },
          pages: async () => ctxEntry.tabs.filter((t) => !t.closed).map(makePage),
          close: async () => {
            ctxEntry.closed = true;
            actions.push(`closeContext:${ctxId}`);
          },
        } as unknown as BrowserContext;
      },
      browserContexts: () =>
        [...externalContexts.values()]
          .filter((c) => !c.closed)
          .map(
            (ctxEntry) =>
              ({
                id: ctxEntry.id,
                newPage: async () => {
                  const rec = makeTabRecord();
                  ctxEntry.tabs.push(rec);
                  return makePage(rec);
                },
                pages: async () => ctxEntry.tabs.filter((t) => !t.closed).map(makePage),
                close: async () => {
                  ctxEntry.closed = true;
                  actions.push(`closeContext:${ctxEntry.id}`);
                },
              }) as unknown as BrowserContext,
          ),
      disconnect: async () => {
        disconnectCount += 1;
      },
      close: async () => {
        if (nextCloseError && nextCloseErrorCount > 0) {
          const err = nextCloseError;
          nextCloseErrorCount -= 1;
          if (nextCloseErrorCount === 0) nextCloseError = null;
          throw err;
        }
        browserCloseCount += 1;
      },
    }) as unknown as Browser;

  const connector: PreviewBrowserConnector = {
    launch: async () => {
      if (nextReconnectError) {
        const err = nextReconnectError;
        nextReconnectError = null;
        throw err;
      }
      return makeBrowser();
    },
    acquireAndConnect: async (_binding, options) => {
      acquireCount += 1;
      acquiredAllowedDomains.push(options.allowedDomains);
      return {
        browser: makeBrowser(),
        cdpSessionId: `cf_sess_${acquireCount}`,
      };
    },
    connect: async () => {
      reconnectCount += 1;
      if (nextReconnectError) {
        const err = nextReconnectError;
        nextReconnectError = null;
        throw err;
      }
      return makeBrowser();
    },
  };

  return {
    connector,
    setNextReconnectError: (err: Error | null) => {
      nextReconnectError = err;
    },
    setNextCloseError: (err: Error | null, count = 1) => {
      nextCloseError = err;
      nextCloseErrorCount = err ? count : 0;
    },
    state: () => ({
      actions,
      dialogOutcomes,
      tabs: allTabs,
      externalContexts,
      acquiredAllowedDomains,
      acquireCount,
      reconnectCount,
      disconnectCount,
      browserCloseCount,
    }),
  };
}

async function seedOrgWithMembers() {
  const orgId = createId("org");
  const ownerId = createId("user");
  const memberId = createId("user");
  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: "Browser Test Org", opsLimit: 100_000 });

  await env.MEMBER_DO.getByName(doNames.member(orgId, ownerId)).upsertMember({
    orgId,
    principalId: ownerId,
    principalType: "user",
    roles: ["member"],
    dbGrants: ["*"],
  });
  await env.MEMBER_DO.getByName(doNames.member(orgId, memberId)).upsertMember({
    orgId,
    principalId: memberId,
    principalType: "user",
    roles: ["member"],
    dbGrants: ["*"],
  });

  const dbMeta = await orgStub.createDatabase({ name: "app-db", ownerId });
  const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, dbMeta.id));

  const ownerAuth: AuthContext = {
    orgId,
    principalType: "user",
    uid: ownerId,
    issuer: null,
    member: { id: `mem_${orgId}:${ownerId}`, roles: ["member"], dbGrants: ["*"] },
    dbRoles: ["owner"],
    agent: null,
    session: null,
    claims: { name: "Owner User" },
    scopes: ["*"],
  };

  const memberAuth: AuthContext = {
    orgId,
    principalType: "user",
    uid: memberId,
    issuer: null,
    member: { id: `mem_${orgId}:${memberId}`, roles: ["member"], dbGrants: ["*"] },
    dbRoles: [],
    agent: null,
    session: null,
    claims: { name: "Regular Member" },
    scopes: ["data:read", "data:write"],
  };

  await dbStub.createRecord(ownerAuth, "flamingo:pages", {
    route: "/",
    contentType: "text/html; charset=utf-8",
    body: "<!doctype html><h1>Home</h1>",
  });
  await dbStub.createRecord(ownerAuth, "flamingo:pages", {
    route: "/settings",
    contentType: "text/html; charset=utf-8",
    body: "<!doctype html><h1>Settings</h1>",
  });

  return { orgId, ownerId, memberId, databaseId: dbMeta.id, orgStub, dbStub, ownerAuth, memberAuth };
}

describe("ARIA snapshot filter", () => {
  const sampleYaml = [
    '- navigation "Main" [ref=e1]:',
    '  - link "Home" [ref=e2]',
    '- main [ref=e3]:',
    '  - heading "Dashboard" [level=1] [ref=e4]',
    "  - paragraph [ref=e5]:",
    "    - text: Welcome back",
    '  - textbox "Search" [ref=e6]',
    '  - generic "Card" [ref=e7] [cursor=pointer]',
    '  - button "Save" [ref=e8]',
  ].join("\n");

  it("filters to onlyInteractive elements while keeping ancestor structure", () => {
    const filtered = filterAriaSnapshot(sampleYaml, { onlyInteractive: true });
    expect(filtered).toContain('navigation "Main"');
    expect(filtered).toContain('link "Home"');
    expect(filtered).toContain('textbox "Search"');
    expect(filtered).toContain('generic "Card" [ref=e7] [cursor=pointer]');
    expect(filtered).toContain('button "Save"');
    expect(filtered).not.toContain('heading "Dashboard"');
    expect(filtered).not.toContain("Welcome back");
  });

  it("filters by case-insensitive includePatterns", () => {
    const filtered = filterAriaSnapshot(sampleYaml, { includePatterns: ["save", "dashboard"] });
    expect(filtered).toContain('heading "Dashboard"');
    expect(filtered).toContain('button "Save"');
    expect(filtered).not.toContain('link "Home"');
    expect(filtered).not.toContain('textbox "Search"');
  });

  it("intersects onlyInteractive and includePatterns (AND semantics)", () => {
    const filtered = filterAriaSnapshot(sampleYaml, {
      onlyInteractive: true,
      includePatterns: ["dashboard", "save"],
    });
    expect(filtered).toContain('button "Save"');
    expect(filtered).not.toContain('heading "Dashboard"');
    expect(filtered).not.toContain('link "Home"');
  });
});

describe("Playwright-MCP preview browser tools", () => {
  it("runs a full multi-turn stateful session across navigate, snapshot, click, type, form, mouse, eval, console, network, dialog, upload, resize, tabs, and close", async () => {
    const { orgId, databaseId, ownerAuth } = await seedOrgWithMembers();
    const fake = createFakeStatefulConnector({
      subresourceRequests: [
        { url: "https://flamingo.test/npm/preact@10/+esm", resourceType: "script" },
        { url: "https://flamingo.test/v1/orgs/x/dbs/y/rpc", method: "POST", resourceType: "fetch" },
        { url: "https://tracker.evil/pixel.js", resourceType: "script" },
      ],
    });
    const service = new PreviewBrowserService({ ...env, BROWSER: FAKE_BROWSER }, "https://flamingo.test", fake.connector);

    // 1. Navigate to saved page (acquires persistent CF Browser Rendering session, disconnects after turn)
    const nav1 = await service.navigate(ownerAuth, { databaseId, route: "/" });
    expect(nav1.sessionId).toBeTruthy();
    expect(nav1.url).toBe(`https://flamingo.test/sites/${orgId}/${databaseId}/`);
    expect(nav1.role).toMatchObject({ simulated: false, uid: ownerAuth.uid, isOwner: true });
    expect(nav1.snapshot).toContain('button "Add Task" [ref=e7]');
    expect(fake.state().acquireCount).toBe(1);
    expect(fake.state().disconnectCount).toBe(1);
    expect(fake.state().browserCloseCount).toBe(0);

    // 2. Snapshot with onlyInteractive filter reconnects to the SAME session
    const snap = await service.snapshot(ownerAuth, { onlyInteractive: true });
    expect(snap.sessionId).toBe(nav1.sessionId);
    expect(snap.snapshot).toContain('button "Add Task" [ref=e7]');
    expect(snap.snapshot).not.toContain('heading "Tasks"');
    expect(fake.state().acquireCount).toBe(1);
    expect(fake.state().reconnectCount).toBe(1);

    // 3. Click, hover, drag, type, fillForm, selectOption, pressKey, fileUpload
    await service.click(ownerAuth, { ref: "e7", element: "Add Task", doubleClick: true, modifiers: ["Shift"] });
    await service.hover(ownerAuth, { ref: "e8", element: "Settings" });
    await service.drag(ownerAuth, { startElement: "Task", startRef: "e1", endElement: "Done", endRef: "e6" });
    await service.type(ownerAuth, { ref: "e2", text: "Ship tools", submit: true });
    await service.type(ownerAuth, { ref: "e2", text: "abc", slowly: true });
    await service.fillForm(ownerAuth, {
      fields: [
        { name: "Title", type: "textbox", ref: "e2", value: "Updated" },
        { name: "Urgent", type: "checkbox", ref: "e3", value: "true" },
        { name: "Status", type: "combobox", ref: "e4", value: "Done" },
      ],
    });
    await service.selectOption(ownerAuth, { ref: "e4", values: ["Done"] });
    await service.pressKey(ownerAuth, { key: "Control+a" });
    await service.fileUpload(ownerAuth, {
      ref: "e2",
      files: [{ name: "notes.txt", mimeType: "text/plain", contentBase64: btoa("hello") }],
    });

    expect(fake.state().actions).toEqual(
      expect.arrayContaining([
        "keyDown:Shift",
        "click:e7:left:2",
        "keyUp:Shift",
        "hover:e8",
        "drag:e1->e6",
        "fill:e2=Ship tools",
        "keyPress:Enter",
        "keyType:abc",
        "fill:e2=Updated",
        "setChecked:e3=true",
        "selectOption:e4=Done",
        "keyDown:Control",
        "keyPress:a",
        "keyUp:Control",
        "upload:e2=notes.txt",
      ]),
    );

    // Stale/unknown ref throws NOT_FOUND with self-healing hint
    await expect(service.click(ownerAuth, { ref: "e999" })).rejects.toMatchObject({ code: "NOT_FOUND" });

    // 4. Coordinate mouse tools
    await service.mouseMoveXy(ownerAuth, { x: 10, y: 20 });
    await service.mouseClickXy(ownerAuth, { x: 15, y: 25, button: "right", doubleClick: true });
    await service.mouseDragXy(ownerAuth, { startX: 1, startY: 2, endX: 50, endY: 60 });
    expect(fake.state().actions).toEqual(
      expect.arrayContaining(["mouseMove:10,20", "mouseClick:15,25:right:2", "mouseMove:1,2", "mouseDown", "mouseMove:50,60", "mouseUp"]),
    );

    // 5. Screenshots: viewport PNG, fullPage (expands and restores viewport), element ref, and invalid combo
    const shotViewport = await service.takeScreenshot(ownerAuth, { type: "jpeg" });
    expect(shotViewport).toMatchObject({ mimeType: "image/jpeg", width: 1280, height: 800, screenshotBase64: FAKE_PNG_B64 });

    const shotFull = await service.takeScreenshot(ownerAuth, { fullPage: true });
    expect(shotFull).toMatchObject({ mimeType: "image/png", width: 1280, height: 1600 });
    expect(fake.state().tabs[0]!.viewport.height).toBe(800); // restored

    const shotEl = await service.takeScreenshot(ownerAuth, { ref: "e7", element: "Add Task" });
    expect(shotEl).toMatchObject({ ref: "e7", element: "Add Task", width: 80, height: 32 });

    await expect(service.takeScreenshot(ownerAuth, { fullPage: true, ref: "e7" })).rejects.toMatchObject({
      code: "INVALID_QUERY",
    });

    // 6. Evaluate, console draining, network filtering
    const evalPage = await service.evaluate(ownerAuth, { function: "() => document.title" });
    expect(evalPage.value).toEqual({ title: "Flamingo App", ok: true });
    const evalEl = await service.evaluate(ownerAuth, { function: "(el) => el.tagName", ref: "e7" });
    expect(evalEl.value).toEqual({ ref: "e7", tag: "BUTTON" });

    // Simulate async in-page console messages emitted between tool calls
    fake.state().tabs[0]!.consoleSeq = 2;
    fake.state().tabs[0]!.inPageConsole.push(
      { seq: 1, level: "debug", type: "debug", text: "verbose debug", timestamp: Date.now() },
      { seq: 2, level: "error", type: "error", text: "boom at /sandbox/secret.tok/app.js", timestamp: Date.now() },
    );
    const consoleErrors = await service.consoleMessages(ownerAuth, { level: "error" });
    expect(consoleErrors.messages).toHaveLength(1);
    expect(consoleErrors.messages[0]!.text).toContain("/sandbox/<redacted>/app.js");

    const netDefault = await service.networkRequests(ownerAuth, {});
    // Default hides successful static /npm/ script but keeps fetch + blocked external request
    expect(netDefault.requests.map((r) => r.url)).toContain("https://flamingo.test/v1/orgs/x/dbs/y/rpc");
    expect(netDefault.requests.map((r) => r.url)).toContain("https://tracker.evil/pixel.js");
    expect(netDefault.requests.map((r) => r.url)).not.toContain("https://flamingo.test/npm/preact@10/+esm");

    const netAll = await service.networkRequests(ownerAuth, { includeStatic: true, clear: true });
    expect(netAll.requests.map((r) => r.url)).toContain("https://flamingo.test/npm/preact@10/+esm");
    expect((await service.networkRequests(ownerAuth, { includeStatic: true })).requests).toHaveLength(0);

    // 7. Dialog handling (pre-queued accept with promptText vs auto-dismissed unexpected dialog)
    const queued = await service.handleDialog(ownerAuth, { accept: true, promptText: "Confirmed Name" });
    expect(queued.status).toBe("queued");
    fake.state().tabs[0]!.nextDialogOnClick = { type: "prompt", message: "Enter name" };
    const afterPrompt = await service.click(ownerAuth, { ref: "e7" });
    expect(afterPrompt.dialogs).toEqual([
      { type: "prompt", message: "Enter name", action: "accepted", promptText: "Confirmed Name", autoHandled: false },
    ]);

    // Unexpected confirm dialog without policy auto-dismisses instead of hanging and adds a note
    fake.state().tabs[0]!.nextDialogOnClick = { type: "confirm", message: "Delete all?" };
    const afterUnexpected = await service.click(ownerAuth, { ref: "e7" });
    expect(afterUnexpected.dialogs?.[0]).toMatchObject({
      type: "confirm",
      message: "Delete all?",
      action: "dismissed",
      autoHandled: true,
    });
    expect(afterUnexpected.note).toContain("browser_handle_dialog");

    // 8. WaitFor, Resize, History (back/forward/reload)
    const waited = await service.waitFor(ownerAuth, { text: "Tasks", textGone: "Nonexistent" });
    expect(waited.snapshot).toContain("Tasks");

    await service.resize(ownerAuth, { device: "mobile", colorScheme: "light" });
    expect(fake.state().tabs[0]!.viewport).toMatchObject({ width: 390, height: 844, isMobile: true });
    expect(fake.state().tabs[0]!.colorScheme).toBe("light");

    // Navigate using relative url inside existing database tab
    const navSettings = await service.navigate(ownerAuth, { url: "/settings" });
    expect(navSettings.route).toBe("/settings");
    const backSnap = await service.navigateBack(ownerAuth, {});
    expect(backSnap.route).toBe("/");
    const forwardSnap = await service.navigateForward(ownerAuth, {});
    expect(forwardSnap.route).toBe("/settings");
    await service.reload(ownerAuth, {});
    expect(fake.state().actions).toEqual(expect.arrayContaining([expect.stringMatching(/^reload:/)]));
    expect(fake.state().acquiredAllowedDomains).toEqual([["flamingo.test"]]);

    // Reject external URLs
    await expect(service.navigate(ownerAuth, { url: "https://evil.example/" })).rejects.toMatchObject({
      code: "INVALID_QUERY",
    });

    // 9. Multi-tab management
    const openedTab = await service.tabs(ownerAuth, { action: "new", databaseId, route: "/" });
    expect(openedTab.tabs).toHaveLength(2);
    expect(openedTab.activeTabIndex).toBe(1);
    const listed = await service.tabs(ownerAuth, { action: "list" });
    expect(listed.tabs).toHaveLength(2);
    const selected = await service.tabs(ownerAuth, { action: "select", index: 0 });
    expect(selected.activeTabIndex).toBe(0);
    const closedTab = await service.tabs(ownerAuth, { action: "close", index: 1 });
    expect(closedTab.tabs).toHaveLength(1);

    // 10. Close session terminates CF Browser Rendering browser and deletes MemberDO state
    const closed = await service.close(ownerAuth, {});
    expect(closed).toEqual({ closed: true, sessionId: nav1.sessionId });
    expect(fake.state().browserCloseCount).toBe(1);
    expect(await service.close(ownerAuth, {})).toEqual({ closed: false });
  });

  it("isolates external CDP sessions in a persistent BrowserContext and closes only the context (never the shared daemon)", async () => {
    const { ownerAuth } = await seedOrgWithMembers();
    const fake = createFakeStatefulConnector();
    const service = new PreviewBrowserService(
      { ...env, BROWSER: undefined, BROWSER_CDP_URL: "ws://127.0.0.1:9222/devtools/browser/test" },
      "https://flamingo.test",
      fake.connector,
    );

    const nav = await service.navigate(ownerAuth, { html: "<!doctype html><button>Go</button>" });
    expect(nav.mode).toBe("standalone");
    expect(fake.state().externalContexts.size).toBe(1);
    const ctxId = [...fake.state().externalContexts.keys()][0]!;
    expect(fake.state().externalContexts.get(ctxId)!.closed).toBe(false);

    // Subsequent snapshot reconnects to the SAME BrowserContext without creating a new one
    await service.snapshot(ownerAuth, {});
    expect(fake.state().externalContexts.size).toBe(1);

    // Closing closes the BrowserContext and disconnects — NEVER closes the shared browser daemon
    await service.close(ownerAuth, {});
    expect(fake.state().externalContexts.get(ctxId)!.closed).toBe(true);
    expect(fake.state().browserCloseCount).toBe(0);
  });

  it("enforces per-database owner role simulation end-to-end and isolates sessions per member", async () => {
    const { orgId, ownerId, databaseId, dbStub, ownerAuth, memberAuth } = await seedOrgWithMembers();

    // Apply strict Security Rules: viewers can read tasks, only editors can create tasks.
    await dbStub.rulesApply(ownerAuth, {
      rules: `
        match /flamingo:pages/{id} { allow read: if request.auth != null; }
        match /tasks/{id} {
          allow read: if request.auth != null;
          allow create: if "editor" in request.auth.token.flamingo.roles && request.auth.token.flamingo.is_owner == false;
        }
      `,
      indexes: [],
      indexedFields: [],
      fullTextFields: [],
      vectorFields: [],
    });

    const fake = createFakeStatefulConnector();
    const service = new PreviewBrowserService({ ...env, BROWSER: FAKE_BROWSER }, "https://flamingo.test", fake.connector);

    // 1. Regular member CANNOT simulate roles via browser_navigate, pages_preview, or browser_set_role
    await expect(
      service.navigate(memberAuth, { databaseId, route: "/", asRoles: ["editor"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });
    await expect(
      service.navigate(memberAuth, { databaseId, route: "/", asUser: { uid: "usr_fake" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });
    await expect(
      previewPage(
        { ...env, BROWSER: FAKE_BROWSER },
        "https://flamingo.test",
        memberAuth,
        {
          databaseId,
          route: "/",
          device: "desktop",
          fullPage: false,
          colorScheme: "dark",
          waitMs: 0,
          hideChrome: true,
          asRoles: ["viewer"],
        },
        createFakeLauncher().launcher,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });

    // Regular member CAN navigate as themselves (default)
    const memberNav = await service.navigate(memberAuth, { databaseId, route: "/" });
    expect(memberNav.role).toMatchObject({ simulated: false, uid: memberAuth.uid, isOwner: false });
    await expect(service.setRole(memberAuth, { roles: ["editor"] })).rejects.toMatchObject({
      code: "FORBIDDEN_SCOPE",
    });

    // 2. Database owner defaults to interacting as themselves
    const ownerDefault = await service.navigate(ownerAuth, { databaseId, route: "/" });
    expect(ownerDefault.role).toMatchObject({
      simulated: false,
      uid: ownerId,
      isOwner: true,
      roles: expect.arrayContaining(["owner"]),
    });

    // Member cannot hijack owner's preview session even if they know its sessionId
    await expect(service.snapshot(memberAuth, { sessionId: ownerDefault.sessionId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // 3. Database owner switches to simulated ["viewer"] via browser_set_role
    const asViewer = await service.setRole(ownerAuth, {
      roles: ["viewer"],
      user: { uid: "usr_test_viewer", displayName: "Viewer Alice" },
    });
    expect(asViewer.role).toEqual({
      simulated: true,
      uid: "usr_test_viewer",
      displayName: "Viewer Alice",
      principalType: "user",
      roles: ["viewer"],
      isOwner: false,
    });

    // Inspect the actual sealed SITE_PREVIEW_COOKIE minted for the browser and verify DatabaseDO enforces the simulated role!
    const ownerTab = fake.state().tabs[fake.state().tabs.length - 1]!;
    const viewerCookie = String(ownerTab.cookies[ownerTab.cookies.length - 1]!.value);
    const decodedViewer = await readSitePreviewToken(env, viewerCookie, { orgId, databaseId });
    expect(decodedViewer?.auth.roleSimulation).toMatchObject({
      roles: ["viewer"],
      uid: "usr_test_viewer",
      displayName: "Viewer Alice",
      authorizedByUid: ownerId,
    });

    const resolvedViewer = await resolveSitePreviewCookie(env, viewerCookie, { orgId, databaseId });
    expect(resolvedViewer).not.toBeNull();
    // Viewer CAN read site context (and isOwner is false!)
    const viewerSiteCtx = await dbStub.getSiteContext(resolvedViewer!.auth);
    expect(viewerSiteCtx.currentUser).toMatchObject({
      uid: "usr_test_viewer",
      name: "Viewer Alice",
      isOwner: false,
    });
    // Viewer is DENIED creating a task by Security Rules (even though authorized by the database owner!)
    await expect(
      (async () => {
        try {
          return await dbStub.createRecord(resolvedViewer!.auth, "tasks", { title: "Nope" });
        } catch (err) {
          throw toFlamingoError(err);
        }
      })(),
    ).rejects.toMatchObject({ code: "RULE_DENIED" });

    // 4. Owner switches to simulated ["editor"] -> now ALLOWED by Security Rules!
    const asEditor = await service.setRole(ownerAuth, {
      roles: ["editor"],
      user: { uid: "usr_test_editor", displayName: "Editor Bob" },
    });
    expect(asEditor.role).toMatchObject({ simulated: true, uid: "usr_test_editor", roles: ["editor"], isOwner: false });
    const editorCookie = String(ownerTab.cookies[ownerTab.cookies.length - 1]!.value);
    const resolvedEditor = await resolveSitePreviewCookie(env, editorCookie, { orgId, databaseId });
    const createdTask = await dbStub.createRecord(resolvedEditor!.auth, "tasks", { title: "Allowed for editor" });
    expect(createdTask).toMatchObject({ ownerId: "usr_test_editor" });

    // 5. Owner resets back to real logged-in user with roles: null
    const reset = await service.setRole(ownerAuth, { roles: null });
    expect(reset.role).toMatchObject({
      simulated: false,
      uid: ownerId,
      isOwner: true,
      roles: expect.arrayContaining(["owner"]),
    });

    // 6. Granting the 'owner' role to memberAuth lets them simulate roles; revoking invalidates their simulated token immediately
    await dbStub.setPrincipalRoles(ownerAuth, memberAuth.uid!, ["owner"]);
    const devAsViewer = await service.navigate(memberAuth, { databaseId, route: "/", asRoles: ["viewer"] });
    expect(devAsViewer.role).toMatchObject({ simulated: true, roles: ["viewer"], isOwner: false });
    const memberTab = fake.state().tabs[0]!;
    const devSimulatedCookie = String(memberTab.cookies[memberTab.cookies.length - 1]!.value);
    const decodedDevToken = await readSitePreviewToken(env, devSimulatedCookie, { orgId, databaseId });
    expect(await currentSiteAuth(env, decodedDevToken!.auth, databaseId)).toMatchObject({ dbRoles: ["viewer"] });

    // Revoke the owner role -> simulated token immediately rejected!
    await dbStub.setPrincipalRoles(ownerAuth, memberAuth.uid!, []);
    await expect(currentSiteAuth(env, decodedDevToken!.auth, databaseId)).rejects.toMatchObject({
      code: "FORBIDDEN_SCOPE",
    });

    // Resetting back to real identity still works after the owner role was revoked (does not refresh old simulated cookie)
    const resetAfterRevoke = await service.setRole(memberAuth, { roles: null });
    expect(resetAfterRevoke.role).toMatchObject({ simulated: false, uid: memberAuth.uid, isOwner: false });
  });

  it("enforces OAuth scopes and live revocation on retained SiteDatabaseCapability, records simulatedBy on sealed $identity, and caps preview token expiry", async () => {
    const { orgId, ownerId, memberId, databaseId, dbStub, ownerAuth, memberAuth } = await seedOrgWithMembers();
    await dbStub.rulesApply(ownerAuth, {
      rules: `
        match /tasks/{id} {
          allow read, create: if request.auth != null;
        }
      `,
      indexes: [],
      indexedFields: [],
      fullTextFields: [],
      vectorFields: [],
    });

    // 1. data:read-only caller cannot write via SiteDatabaseCapability
    const readOnlyAuth: AuthContext = {
      ...ownerAuth,
      scopes: ["data:read"],
    };
    const readOnlyCap = new SiteDatabaseCapability(env, readOnlyAuth, databaseId, "https://flamingo.test");
    await expect(
      (async () => {
        try {
          return await readOnlyCap.create("tasks", { title: "should fail" });
        } catch (err) {
          throw toFlamingoError(err);
        }
      })(),
    ).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });
    await expect(
      (async () => {
        try {
          return await readOnlyCap.createAssetIntent({ filename: "a.txt", mimeType: "text/plain", sizeBytes: 5 });
        } catch (err) {
          throw toFlamingoError(err);
        }
      })(),
    ).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });
    const listTasksReq: QueryRequest = {
      collection: "tasks",
      where: {},
      orderBy: [],
      limit: 20,
      recursive: false,
      collectionGroup: false,
      explain: false,
    };

    // Reads still succeed for data:read-only caller
    const readList = await readOnlyCap.query(listTasksReq);
    expect(readList.records).toEqual([]);

    // 2. Retained SiteDatabaseCapability with role simulation immediately fails when authorizer loses the owner role
    await dbStub.setPrincipalRoles(ownerAuth, memberId, ["owner"]);
    const { auth: devSimAuth } = await resolvePreviewAuth(env, memberAuth, databaseId, {
      asRoles: ["editor"],
      asUser: { uid: "usr_sim_target" },
    });
    const retainedSimCap = new SiteDatabaseCapability(env, devSimAuth, databaseId, "https://flamingo.test");
    expect((await retainedSimCap.query(listTasksReq)).records).toEqual([]);

    await dbStub.setPrincipalRoles(ownerAuth, memberId, []);
    await expect(
      (async () => {
        try {
          return await retainedSimCap.query(listTasksReq);
        } catch (err) {
          throw toFlamingoError(err);
        }
      })(),
    ).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });

    // 3. Sealed $identity records simulatedBy when written under role simulation
    const { auth: ownerSimAuth } = await resolvePreviewAuth(env, ownerAuth, databaseId, {
      asRoles: ["editor"],
      asUser: { uid: "usr_sim_author" },
    });
    const simRecord = (await dbStub.createRecord(ownerSimAuth, "tasks", { title: "Sim provenance" })) as RecordEnvelope;
    expect(simRecord.createdBy).toMatchObject({
      actorId: "usr_sim_author",
      simulatedBy: ownerId,
    });
    const verified = await dbStub.verifyIdentity(ownerAuth, simRecord.createdBy!, {
      path: simRecord.path,
      field: "_createdBy",
    });
    expect(verified.valid).toBe(true);
    expect(verified.payload?.simulatedBy).toBe(ownerId);

    // 4. Token expiry is capped by caller's expiresAt and rejects already-expired tokens
    const shortExp = Date.now() + 5_000;
    const shortAuth: AuthContext = { ...ownerAuth, expiresAt: shortExp };
    const cappedToken = await mintSitePreviewToken(env, {
      orgId,
      databaseId,
      auth: shortAuth,
      hideChrome: true,
      ttlMs: 60 * 60 * 1000,
    });
    const decodedCapped = await readSitePreviewToken(env, cappedToken, { orgId, databaseId });
    expect(decodedCapped?.auth.expiresAt).toBeLessThanOrEqual(shortExp);

    const expiredAuth: AuthContext = { ...ownerAuth, expiresAt: Date.now() - 1000 };
    await expect(
      mintSitePreviewToken(env, { orgId, databaseId, auth: expiredAuth, hideChrome: true }),
    ).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });
    await expect(mintSandboxToken(env, expiredAuth, databaseId)).rejects.toMatchObject({
      code: "TOKEN_EXPIRED",
    });

    // 5. Service principal role simulation works consistently without MemberDO lookup
    const serviceAuth: AuthContext = {
      orgId,
      principalType: "service",
      uid: "svc_ci",
      issuer: null,
      member: null,
      dbRoles: [],
      agent: null,
      session: null,
      claims: {},
      scopes: ["*"],
    };
    const { auth: svcSimAuth } = await resolvePreviewAuth(env, serviceAuth, databaseId, {
      asRoles: ["viewer"],
      asUser: { uid: "usr_svc_viewer" },
    });
    expect(svcSimAuth.roleSimulation?.authorizedByPrincipalType).toBe("service");
    expect(await currentSiteAuth(env, svcSimAuth, databaseId)).toMatchObject({
      uid: "usr_svc_viewer",
      dbRoles: ["viewer"],
    });
    expect(shellCachePartition(svcSimAuth)).toBe("sim:usr_svc_viewer:viewer");
    expect(shellCachePartition(ownerAuth)).toBeUndefined();
  });

  it("enforces strict iframe isolation, per-tab BrowserContexts, activeTabIndex math, transient error preservation, bounds, and URL conflict checks", async () => {
    const { orgId, databaseId, ownerAuth } = await seedOrgWithMembers();
    const fake = createFakeStatefulConnector();
    const service = new PreviewBrowserService({ ...env, BROWSER: FAKE_BROWSER }, "https://flamingo.test", fake.connector);

    // 1. Conflicting databaseId + explicit /sites/ URL for another database is rejected
    await expect(
      service.navigate(ownerAuth, {
        databaseId,
        url: `https://flamingo.test/sites/${orgId}/db_other/settings`,
      }),
    ).rejects.toMatchObject({ code: "INVALID_QUERY" });

    // 2. Oversized draft HTML (>512 KiB) is rejected before launching a browser
    await expect(
      service.navigate(ownerAuth, { html: "a".repeat(512 * 1024 + 1) }),
    ).rejects.toMatchObject({ code: "INVALID_QUERY" });
    expect(fake.state().acquireCount).toBe(0);

    // 3. Navigate & verify strict iframe enforcement (#5131, #5202): missing sandbox attr, allow-same-origin, or off-origin refuses outer shell
    const nav = await service.navigate(ownerAuth, { databaseId, route: "/" });
    const tab0 = fake.state().tabs[0]!;
    tab0.sandboxAttr = null;
    await expect(service.snapshot(ownerAuth, { sessionId: nav.sessionId })).rejects.toMatchObject({
      code: "FORBIDDEN_SCOPE",
    });
    tab0.sandboxAttr = "allow-scripts allow-same-origin";
    await expect(service.snapshot(ownerAuth, { sessionId: nav.sessionId })).rejects.toMatchObject({
      code: "FORBIDDEN_SCOPE",
    });
    tab0.sandboxAttr = "allow-scripts allow-forms allow-modals";
    tab0.sandboxFrameUrl = "https://evil.example/phish";
    await expect(service.snapshot(ownerAuth, { sessionId: nav.sessionId })).rejects.toMatchObject({
      code: "FORBIDDEN_SCOPE",
    });
    tab0.sandboxFrameUrl = "https://flamingo.test/sandbox/fake_tok/";
    expect((await service.snapshot(ownerAuth, { sessionId: nav.sessionId })).sessionId).toBe(nav.sessionId);

    // 3b. Recorded history boundaries (#5209): Back at index 0 stays on A instead of jumping via native goBack
    await service.navigate(ownerAuth, { sessionId: nav.sessionId, databaseId, route: "/settings" });
    const backToHome = await service.navigateBack(ownerAuth, { sessionId: nav.sessionId });
    expect(backToHome.route).toBe("/");
    const backAtBoundary = await service.navigateBack(ownerAuth, { sessionId: nav.sessionId });
    expect(backAtBoundary.route).toBe("/");
    expect(backAtBoundary.note).toContain("oldest recorded entry");

    // 4. Transient reconnect error (429 rate limit) preserves MemberDO session row (#5146)
    fake.setNextReconnectError(new Error("HTTP 429 rate limit exceeded"));
    await expect(service.snapshot(ownerAuth, { sessionId: nav.sessionId })).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    // Session is STILL alive on retry!
    expect((await service.snapshot(ownerAuth, { sessionId: nav.sessionId })).sessionId).toBe(nav.sessionId);

    // 5. Per-tab BrowserContext isolation (#5133) + closing lower-index tab updates activeTabIndex (#5144)
    await service.tabs(ownerAuth, { action: "new", sessionId: nav.sessionId, databaseId, route: "/settings" });
    await service.tabs(ownerAuth, { action: "new", sessionId: nav.sessionId, databaseId, route: "/" });
    expect(fake.state().externalContexts.size).toBe(3); // 3 tabs = 3 isolated BrowserContexts!
    // Active tab is index 2; closing index 0 must shift activeTabIndex to 1 (pointing to the SAME tab!)
    const afterCloseLower = await service.tabs(ownerAuth, { action: "close", sessionId: nav.sessionId, index: 0 });
    expect(afterCloseLower.tabs).toHaveLength(2);
    expect(afterCloseLower.activeTabIndex).toBe(1);
    expect(fake.state().actions).toContain("closeContext:ctx_1");

    // 6. Per-session lease fencing (#5145, #5203): stale/expired lease cannot overwrite newer state or resurrect closed session
    const member = env.MEMBER_DO.getByName(doNames.member(orgId, ownerAuth.uid!));
    const lease1 = await member.acquirePreviewSessionLease(nav.sessionId, "lease_a", 10_000);
    expect(lease1.acquired).toBe(true);
    if (!lease1.acquired || !lease1.state) throw new Error("Expected lease1 to acquire session state");
    const lease1State = lease1.state;
    const lease2 = await member.acquirePreviewSessionLease(nav.sessionId, "lease_b", 10_000);
    expect(lease2.acquired).toBe(false);
    await member.releasePreviewSessionLease(nav.sessionId, "lease_a");
    // Stale lease_a write OR delete AFTER release must fail with VERSION_CONFLICT (#5203, #5228)!
    await expect(
      (async () => {
        try {
          return await member.savePreviewSession(lease1State, { leaseId: "lease_a", expectedVersion: lease1State.version ?? 0 });
        } catch (err) {
          throw toFlamingoError(err);
        }
      })(),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await expect(
      (async () => {
        try {
          return await member.deletePreviewSession(nav.sessionId, { leaseId: "lease_a", expectedVersion: lease1State.version });
        } catch (err) {
          throw toFlamingoError(err);
        }
      })(),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(await member.getPreviewSession(nav.sessionId)).not.toBeNull();
    const lease3 = await member.acquirePreviewSessionLease(nav.sessionId, "lease_b", 10_000);
    expect(lease3.acquired).toBe(true);
    await member.releasePreviewSessionLease(nav.sessionId, "lease_b");

    // 6b. Multi-draft history bounds total encoded tab row below 1 MiB (#5206)
    const bigDraft = `<!doctype html><p>${"x".repeat(400 * 1024)}</p>`;
    for (let i = 0; i < 4; i += 1) {
      await service.navigate(ownerAuth, { sessionId: nav.sessionId, html: `${bigDraft}<!--${i}-->` });
    }
    const afterBigDrafts = await member.getPreviewSession(nav.sessionId);
    expect(afterBigDrafts).not.toBeNull();
    expect(new TextEncoder().encode(JSON.stringify(afterBigDrafts!.tabs[afterBigDrafts!.activeTabIndex]!)).byteLength).toBeLessThanOrEqual(
      1024 * 1024,
    );

    // 6c. Read-side expiry pruning retains pending disposal handles (#5207, #5229):
    // peek-then-ack keeps the handle persisted on transient failure and only clears it after close succeeds!
    const expiredSession = {
      ...structuredClone(afterBigDrafts!),
      sessionId: "ses_expired_test",
      expiresAt: Date.now() - 1_000,
    };
    const expiredLease = await member.acquirePreviewSessionLease("ses_expired_test", "lease_exp", 10_000, {
      createIfMissing: true,
    });
    expect(expiredLease.acquired).toBe(true);
    await member.savePreviewSession(expiredSession, { leaseId: "lease_exp", expectedVersion: 0 });
    expect(await member.getPreviewSession("ses_expired_test")).toBeNull();
    const pendingDisposals = await member.listPendingPreviewDisposals();
    expect(pendingDisposals.map((h) => h.sessionId)).toContain("ses_expired_test");
    // Transient disposal failures across acquire + save leave handle unacked in MemberDO
    fake.setNextCloseError(new Error("HTTP 503 transient cleanup failure"), 2);
    await service.snapshot(ownerAuth, { sessionId: nav.sessionId });
    expect((await member.listPendingPreviewDisposals()).map((h) => h.sessionId)).toContain("ses_expired_test");
    // Subsequent turn succeeds and acks the handle
    await service.snapshot(ownerAuth, { sessionId: nav.sessionId });
    expect(await member.listPendingPreviewDisposals()).toEqual([]);

    // 6d. Transient remote close() error fails loudly and keeps session row intact (#5208)
    fake.setNextCloseError(new Error("HTTP 503 upstream temporarily unavailable"));
    await expect(service.close(ownerAuth, { sessionId: nav.sessionId })).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
    });
    expect(await member.getPreviewSession(nav.sessionId)).not.toBeNull();

    // 7. sanitizeDiagnosticUrl redacts /sandbox/ tokens (#5157)
    expect(sanitizeDiagnosticUrl("https://flamingo.test/sandbox/secret_tok/app.js")).toBe(
      "https://flamingo.test/sandbox/<redacted>/app.js",
    );

    await service.close(ownerAuth, { sessionId: nav.sessionId });
    // After close, stale lease write cannot resurrect deleted session (#5203)
    await expect(
      (async () => {
        try {
          return await member.savePreviewSession(lease1State, { leaseId: "lease_a", expectedVersion: lease1State.version ?? 0 });
        } catch (err) {
          throw toFlamingoError(err);
        }
      })(),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // 8. Disappearing active tab in a multi-tab session atomically queues surviving context handles for disposal (#5241)
    const nav2 = await service.navigate(ownerAuth, { databaseId, route: "/" });
    await service.tabs(ownerAuth, { action: "new", sessionId: nav2.sessionId, databaseId, route: "/settings" });
    const latestTab = fake.state().tabs[fake.state().tabs.length - 1]!;
    latestTab.closed = true; // Active tab disappears externally while tab 0's BrowserContext is still live
    await expect(service.snapshot(ownerAuth, { sessionId: nav2.sessionId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const queuedAfterDisappear = await member.listPendingPreviewDisposals();
    const queuedHandle = queuedAfterDisappear.find((h) => h.sessionId === nav2.sessionId);
    expect(queuedHandle).toBeDefined();
    expect(queuedHandle!.browserContextIds.length).toBeGreaterThanOrEqual(2);
  });

  it("atomically fences concurrent new session creates and enforces MAX_PREVIEW_SESSIONS_PER_MEMBER without leaking browsers (M5)", async () => {
    const { orgId, ownerAuth } = await seedOrgWithMembers();
    const fake = createFakeStatefulConnector();
    const service = new PreviewBrowserService({ ...env, BROWSER: FAKE_BROWSER }, "https://flamingo.test", fake.connector);
    const member = env.MEMBER_DO.getByName(doNames.member(orgId, ownerAuth.uid!));

    // 1. Two concurrent browser_navigate calls for the SAME new sessionId must not both allocate remote browsers.
    const [r1, r2] = await Promise.allSettled([
      service.navigate(ownerAuth, { sessionId: "s_race", html: "<!doctype html><h1>A</h1>" }),
      service.navigate(ownerAuth, { sessionId: "s_race", html: "<!doctype html><h1>B</h1>" }),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(toFlamingoError((rejected[0] as PromiseRejectedResult).reason).code).toBe("VERSION_CONFLICT");
    expect(fake.state().acquireCount).toBe(1);
    expect(fake.state().browserCloseCount).toBe(0);
    expect(await member.listPendingPreviewDisposals()).toEqual([]);

    // Close s_race cleanly before testing quota on 5 distinct concurrent creates.
    await service.close(ownerAuth, { sessionId: "s_race" });
    expect(fake.state().browserCloseCount).toBe(1);

    // 2. Five concurrent creates for distinct session IDs must strictly enforce MAX_PREVIEW_SESSIONS_PER_MEMBER = 4.
    const acquireBefore = fake.state().acquireCount;
    const distinctResults = await Promise.allSettled([
      service.navigate(ownerAuth, { sessionId: "s_cap_1", html: "<!doctype html><h1>1</h1>" }),
      service.navigate(ownerAuth, { sessionId: "s_cap_2", html: "<!doctype html><h1>2</h1>" }),
      service.navigate(ownerAuth, { sessionId: "s_cap_3", html: "<!doctype html><h1>3</h1>" }),
      service.navigate(ownerAuth, { sessionId: "s_cap_4", html: "<!doctype html><h1>4</h1>" }),
      service.navigate(ownerAuth, { sessionId: "s_cap_5", html: "<!doctype html><h1>5</h1>" }),
    ]);
    const distinctFulfilled = distinctResults.filter((r) => r.status === "fulfilled");
    const distinctRejected = distinctResults.filter((r) => r.status === "rejected");

    expect(distinctFulfilled).toHaveLength(4);
    expect(distinctRejected).toHaveLength(1);
    expect(toFlamingoError((distinctRejected[0] as PromiseRejectedResult).reason).code).toBe("QUOTA_EXCEEDED");
    expect(fake.state().acquireCount - acquireBefore).toBe(4);
    expect(await member.listPreviewSessions()).toHaveLength(4);

    // 3. Reclaiming an expired placeholder reservation atomically succeeds under a new leaseId,
    // and saving without a valid leaseId is always rejected with VERSION_CONFLICT.
    for (const s of await member.listPreviewSessions()) {
      await service.close(ownerAuth, { sessionId: s.sessionId });
    }
    const shortPlaceholder = await member.acquirePreviewSessionLease("s_reclaim", "lease_old", 1_000, {
      createIfMissing: true,
    });
    expect(shortPlaceholder).toMatchObject({ acquired: true, state: null, reservedSessionId: "s_reclaim" });
    expect(await member.getPreviewSession("s_reclaim")).toBeNull();
    // While active, another caller sees creating=true
    const busyPlaceholder = await member.acquirePreviewSessionLease("s_reclaim", "lease_contender", 1_000, {
      createIfMissing: true,
    });
    expect(busyPlaceholder).toMatchObject({ acquired: false, sessionId: "s_reclaim", creating: true });
    // After expiry, a new caller atomically reclaims the placeholder
    await new Promise((r) => setTimeout(r, 1_100));
    const reclaimed = await member.acquirePreviewSessionLease("s_reclaim", "lease_new", 10_000, {
      createIfMissing: true,
    });
    expect(reclaimed).toMatchObject({ acquired: true, state: null, reservedSessionId: "s_reclaim" });
    // Unleased save is rejected even for initial version 0 -> 1
    await expect(
      (async () => {
        try {
          return await member.savePreviewSession({
            sessionId: "s_reclaim",
            orgId,
            ownerUid: ownerAuth.uid!,
            backendKind: "cf_browser",
            cdpSessionId: "cf_unleased",
            activeTabIndex: 0,
            tabs: [],
            createdAt: Date.now(),
            updatedAt: Date.now(),
            expiresAt: Date.now() + 60_000,
          });
        } catch (err) {
          throw toFlamingoError(err);
        }
      })(),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    // Releasing a placeholder lease deletes the placeholder row cleanly
    await member.releasePreviewSessionLease("s_reclaim", "lease_new");
    const afterRelease = await member.acquirePreviewSessionLease("s_reclaim", "lease_fresh", 10_000);
    expect(afterRelease).toMatchObject({ acquired: true, state: null });

    // 4. If backend.connect fails after acquiring a placeholder, the placeholder is deleted;
    // if savePreviewSession fails after acquiring a remote browser, the newly created browser is closed (zero leaks).
    const failConnectService = new PreviewBrowserService(
      { ...env, BROWSER: FAKE_BROWSER },
      "https://flamingo.test",
      {
        ...fake.connector,
        acquireAndConnect: async () => {
          throw new Error("HTTP 503 transient launch failure");
        },
      },
    );
    await expect(
      failConnectService.navigate(ownerAuth, { sessionId: "s_connect_fail", html: "<!doctype html><h1>Fail</h1>" }),
    ).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect(await member.getPreviewSession("s_connect_fail")).toBeNull();
    const afterConnectFail = await member.acquirePreviewSessionLease("s_connect_fail", "lease_check", 10_000);
    expect(afterConnectFail).toMatchObject({ acquired: true, state: null });

    // Simulate lease loss before savePreviewSession after a remote browser was already acquired -> browser must be closed!
    const closesBeforeSaveFail = fake.state().browserCloseCount;
    const realMember = env.MEMBER_DO.getByName(doNames.member(orgId, ownerAuth.uid!));
    const saveConflictEnv = {
      ...env,
      BROWSER: FAKE_BROWSER,
      MEMBER_DO: {
        ...env.MEMBER_DO,
        getByName: () =>
          new Proxy(realMember, {
            get(target, prop) {
              if (prop === "savePreviewSession") {
                return async () => {
                  throw new Error(
                    JSON.stringify({
                      error: {
                        code: "VERSION_CONFLICT",
                        message: "Simulated lost lease on save.",
                        retryable: true,
                        details: {},
                      },
                    }),
                  );
                };
              }
              return (...args: unknown[]) =>
                (target as unknown as Record<string, (...a: unknown[]) => unknown>)[String(prop)]!(...args);
            },
          }),
      } as unknown as typeof env.MEMBER_DO,
    };
    const saveFailService = new PreviewBrowserService(saveConflictEnv, "https://flamingo.test", fake.connector);
    await expect(
      saveFailService.navigate(ownerAuth, { sessionId: "s_save_fail", html: "<!doctype html><h1>Lost</h1>" }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(fake.state().browserCloseCount).toBe(closesBeforeSaveFail + 1);
  });

  it("renews active preview session leases during long-running actions so concurrent callers cannot steal them (M6)", async () => {
    const { orgId, ownerAuth } = await seedOrgWithMembers();
    const fake = createFakeStatefulConnector();
    const member = env.MEMBER_DO.getByName(doNames.member(orgId, ownerAuth.uid!));

    // Configure short 1_000ms lease TTL (auto-renewed every 250ms) so the test exercises real DO SQLite renewal timing.
    const service = new PreviewBrowserService(
      { ...env, BROWSER: FAKE_BROWSER },
      "https://flamingo.test",
      fake.connector,
      { leaseTtlMs: 1_000, leaseRenewIntervalMs: 250, leaseAcquireAttempts: 2, leaseRetryMaxDelayMs: 100 },
    );
    const nav = await service.navigate(ownerAuth, {
      sessionId: "s_long_lease",
      html: "<!doctype html><button>Go</button>",
    });

    // Long action holds the lease well past the 1_000ms TTL (2.2s > 2x TTL) while heartbeats renew it every 250ms.
    const longActionPromise = service.waitFor(ownerAuth, { sessionId: nav.sessionId, time: 2.2 });

    // Midway past initial lease TTL (1_200ms > 1_000ms), attempt a concurrent click on the same session.
    await new Promise((r) => setTimeout(r, 1_200));
    const concurrentClickPromise = service.click(ownerAuth, { sessionId: nav.sessionId, ref: "e7" });

    const [longResult, clickResult] = await Promise.allSettled([longActionPromise, concurrentClickPromise]);

    expect(longResult.status).toBe("fulfilled");
    expect(clickResult.status).toBe("rejected");
    expect(toFlamingoError((clickResult as PromiseRejectedResult).reason).code).toBe("VERSION_CONFLICT");

    // Verify renewPreviewSessionLease is strictly fenced: wrong leaseId or expired lease cannot renew/steal.
    const held = await member.acquirePreviewSessionLease(nav.sessionId, "lease_owner", 1_000);
    expect(held.acquired).toBe(true);
    const wrongRenew = await member.renewPreviewSessionLease(nav.sessionId, "lease_wrong", 5_000);
    expect(wrongRenew.renewed).toBe(false);
    const okRenew = await member.renewPreviewSessionLease(nav.sessionId, "lease_owner", 250);
    expect(okRenew.renewed).toBe(true);
    await new Promise((r) => setTimeout(r, 350));
    const expiredRenew = await member.renewPreviewSessionLease(nav.sessionId, "lease_owner", 5_000);
    expect(expiredRenew.renewed).toBe(false);
  });
});
