import { FlamingoError, type SiteApiStatus } from "@flamingo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHROME_EXPAND_COOLDOWN_MS,
  CHROME_HEIGHT_PX,
  CHROME_PILL_HEIGHT_PX,
  mountChrome,
  type ShellRealtime,
} from "../src/browser/chrome.ts";
import { buildShareableSiteUrl, copyTextToClipboard } from "../src/browser/chrome/dom.ts";
import { createPageMenuPopover, describeApiConnection } from "../src/browser/chrome/connections-popover.ts";
import { createScrollCollapseController } from "../src/browser/chrome/scroll-collapse.ts";
import { CHROME_STYLE } from "../src/browser/chrome/styles.ts";
import { CONTROLS_CSS } from "../src/browser/comments/styles.ts";

function apiStatus(overrides: Partial<SiteApiStatus> & { id: string }): SiteApiStatus {
  return {
    name: null,
    hosts: ["api.example.com"],
    auth: "headers",
    tokens: null,
    connected: null,
    connectUrl: null,
    connectionName: null,
    grantState: "ready",
    ...overrides,
  };
}

class FakeElement {
  readonly tagName: string;
  id = "";
  className = "";
  textContent = "";
  type = "";
  title = "";
  href = "";
  target = "";
  rel = "";
  name = "";
  disabled = false;
  tabIndex = 0;
  focused = false;
  shadowRoot: FakeElement | null = null;
  children: FakeElement[] = [];
  readonly style: Record<string, string> & {
    cssText: string;
    props: Map<string, string>;
    setProperty(name: string, value: string): void;
    getPropertyValue(name: string): string;
  };
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  readonly classList: {
    contains(name: string): boolean;
    toggle(name: string, force?: boolean): boolean;
  };

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
    const props = new Map<string, string>();
    this.style = {
      cssText: "",
      props,
      setProperty: (name: string, value: string) => {
        props.set(name, value);
      },
      getPropertyValue: (name: string) => props.get(name) ?? "",
    } as FakeElement["style"];
    this.classList = {
      contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name),
      toggle: (name: string, force?: boolean) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        const next = force ?? !set.has(name);
        if (next) set.add(name);
        else set.delete(name);
        this.className = [...set].join(" ");
        return next;
      },
    };
  }

  attachShadow(): FakeElement {
    const root = new FakeElement("#shadow-root");
    this.shadowRoot = root;
    return root;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  append(...nodes: Array<FakeElement | string>): void {
    for (const n of nodes) {
      if (typeof n === "string") {
        this.textContent += n;
      } else {
        this.children.push(n);
      }
    }
  }

  prepend(...nodes: Array<FakeElement | string>): void {
    const items = nodes.map((n) => {
      if (typeof n === "string") {
        const t = new FakeElement("#text");
        t.textContent = n;
        return t;
      }
      return n;
    });
    this.children.unshift(...items);
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  insertBefore(node: FakeElement, ref: FakeElement | null): FakeElement {
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx === -1) this.children.push(node);
    else this.children.splice(idx, 0, node);
    return node;
  }

  appendChild(node: FakeElement): FakeElement {
    this.children.push(node);
    return node;
  }

  replaceChildren(...nodes: Array<FakeElement | string>): void {
    this.children = [];
    this.textContent = "";
    this.append(...nodes);
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    for (const child of this.children) {
      if (child.contains(target)) return true;
    }
    return false;
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  dispatch(type: string, ev: Record<string, unknown> = {}): void {
    const event = { stopPropagation: () => {}, preventDefault: () => {}, ...ev };
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  dispatchEvent(ev: { type: string; detail?: unknown }): boolean {
    this.dispatch(ev.type, ev as unknown as Record<string, unknown>);
    return true;
  }

  focus(): void {
    this.focused = true;
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    if (predicate(this)) out.push(this);
    for (const child of this.children) out.push(...child.findAll(predicate));
    return out;
  }

  collectText(): string {
    return [this.textContent, ...this.children.map((c) => c.collectText())].filter(Boolean).join(" ");
  }
}

function setupFakeDocument() {
  const docListeners = new Map<string, Set<(ev: unknown) => void>>();
  const documentElement = new FakeElement("html");
  const body = new FakeElement("body");
  const doc = {
    documentElement,
    body,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => {
      const node = new FakeElement("#text");
      node.textContent = text;
      return node;
    },
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    dispatch: (type: string, ev: Record<string, unknown> = {}) => {
      const event = { preventDefault: () => {}, stopPropagation: () => {}, ...ev };
      for (const fn of docListeners.get(type) ?? []) fn(event);
    },
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { dispatchEvent: vi.fn() });
  return doc;
}

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("buildShareableSiteUrl", () => {
  it("preserves clean /s/<org>/<db> paths, query strings, and normal user hashes", () => {
    expect(buildShareableSiteUrl("https://flamingo.test/s/acme/tracker/items/42?filter=open&sort=asc#details")).toBe(
      "https://flamingo.test/s/acme/tracker/items/42?filter=open&sort=asc#details",
    );
    expect(buildShareableSiteUrl("https://flamingo.test/sites/org_1/db_1/board#/cards/9")).toBe(
      "https://flamingo.test/sites/org_1/db_1/board#/cards/9",
    );
    expect(buildShareableSiteUrl("https://flamingo.test/tracker?view=grid")).toBe(
      "https://flamingo.test/tracker?view=grid",
    );
  });

  it("strips reserved Shell hashes (#fl-comment=, #fl-view=, #flamingo-view=) while preserving path and query", () => {
    const cases = [
      "https://flamingo.test/s/acme/tracker/items/42?tab=activity#fl-comment=thr_123",
      "https://flamingo.test/s/acme/tracker/items/42?tab=activity#FL-COMMENT=thr_123",
      "https://flamingo.test/s/acme/tracker/items/42?tab=activity#fl-view=inv_456",
      "https://flamingo.test/s/acme/tracker/items/42?tab=activity#flamingo-view=00000000-0000-0000-0000-000000000000",
      "https://flamingo.test/s/acme/tracker/items/42?tab=activity#fl-\ncomment=thr_789",
      "https://flamingo.test/s/acme/tracker/items/42?tab=activity#\tfl-view=abc",
    ];
    for (const raw of cases) {
      expect(buildShareableSiteUrl(raw)).toBe("https://flamingo.test/s/acme/tracker/items/42?tab=activity");
    }
  });

  it("does not strip non-reserved fragments with similar prefixes and handles invalid URLs safely", () => {
    expect(buildShareableSiteUrl("https://flamingo.test/s/acme/app#fl-custom=1")).toBe(
      "https://flamingo.test/s/acme/app#fl-custom=1",
    );
    expect(buildShareableSiteUrl("not a url")).toBe("not a url");
  });
});

describe("copyTextToClipboard", () => {
  it("uses navigator.clipboard.writeText when available", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const ok = await copyTextToClipboard("https://flamingo.test/s/acme/app");
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith("https://flamingo.test/s/acme/app");
  });

  it("falls back to textarea execCommand when Clipboard API rejects", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("clipboard denied");
    });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    let appended = false;
    let removed = false;
    let copiedText = "";
    const fakeTextarea = {
      value: "",
      readOnly: false,
      style: { cssText: "" },
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
      remove: () => {
        removed = true;
      },
    };
    vi.stubGlobal("document", {
      activeElement: null,
      body: {
        appendChild: (node: typeof fakeTextarea) => {
          appended = true;
          copiedText = node.value;
          return node;
        },
      },
      createElement: () => fakeTextarea,
      execCommand: vi.fn(() => true),
    });

    const ok = await copyTextToClipboard("https://flamingo.test/s/acme/app?x=1");
    expect(ok).toBe(true);
    expect(appended).toBe(true);
    expect(removed).toBe(true);
    expect(copiedText).toBe("https://flamingo.test/s/acme/app?x=1");
  });
});

describe("describeApiConnection", () => {
  it("formats active personal token connections as Connected (Personal) with Disconnect", () => {
    expect(
      describeApiConnection(
        apiStatus({
          id: "github",
          name: "GitHub",
          auth: "headers",
          tokens: "viewer",
          connected: true,
          connectionName: "github",
          grantState: "ready",
          credentialSource: "personal",
          personalSupported: true,
        }),
      ),
    ).toEqual({
      displayName: "GitHub",
      badgeText: "Connected (Personal)",
      tone: "personal",
      actionKind: "disconnect",
      actionLabel: "Disconnect",
    });

    // Legacy / database-local viewer OAuth without credentialSource falls back cleanly
    expect(
      describeApiConnection(
        apiStatus({
          id: "slack",
          name: "Slack",
          auth: "oauth2",
          tokens: "viewer",
          connected: true,
          grantState: "ready",
        }),
      ),
    ).toEqual({
      displayName: "Slack",
      badgeText: "Connected (Personal)",
      tone: "personal",
      actionKind: "disconnect",
      actionLabel: "Disconnect",
    });
  });

  it("distinguishes org_oauth from personal PAT and offers Personal token + Disconnect when supported", () => {
    expect(
      describeApiConnection(
        apiStatus({
          id: "github",
          name: "GitHub",
          auth: "oauth2",
          tokens: "viewer",
          connected: true,
          connectionName: "github",
          grantState: "ready",
          credentialSource: "org_oauth",
          personalSupported: true,
        }),
      ),
    ).toEqual({
      displayName: "GitHub",
      badgeText: "Connected (Org OAuth)",
      tone: "org",
      actionKind: "disconnect",
      actionLabel: "Disconnect",
      secondaryAction: { kind: "personal-token", label: "Personal token" },
    });

    expect(
      describeApiConnection(
        apiStatus({
          id: "google",
          name: "Google",
          auth: "oauth2",
          tokens: "viewer",
          connected: true,
          connectionName: "google",
          grantState: "ready",
          credentialSource: "org_oauth",
          personalSupported: false,
        }),
      ),
    ).toEqual({
      displayName: "Google",
      badgeText: "Connected (Org OAuth)",
      tone: "org",
      actionKind: "disconnect",
      actionLabel: "Disconnect",
    });
  });

  it("formats org_shared with Use personal token only when personalSupported is true (none for AWS / database-local)", () => {
    expect(
      describeApiConnection(
        apiStatus({
          id: "stripe",
          name: "Stripe",
          auth: "headers",
          tokens: null,
          connected: null,
          connectionName: "stripe",
          grantState: "ready",
          credentialSource: "org_shared",
          personalSupported: true,
        }),
      ),
    ).toEqual({
      displayName: "Stripe",
      badgeText: "Connected (Org)",
      tone: "org",
      actionKind: "personal-token",
      actionLabel: "Use personal token",
    });

    expect(
      describeApiConnection(
        apiStatus({
          id: "aws",
          name: "AWS",
          auth: "headers",
          tokens: null,
          connected: null,
          connectionName: "aws",
          grantState: "ready",
          credentialSource: "org_shared",
          personalSupported: false,
        }),
      ),
    ).toEqual({
      displayName: "AWS",
      badgeText: "Connected (Org)",
      tone: "org",
      actionKind: "none",
      actionLabel: null,
    });

    expect(
      describeApiConnection(
        apiStatus({
          id: "local_api",
          name: "Local Key",
          auth: "headers",
          tokens: null,
          connected: null,
          connectionName: null,
          grantState: "ready",
          credentialSource: "site",
          personalSupported: false,
        }),
      ),
    ).toEqual({
      displayName: "Local Key",
      badgeText: "Connected (Org)",
      tone: "org",
      actionKind: "none",
      actionLabel: null,
    });
  });

  it("formats needs_connect / disconnected OAuth as Sign in required with Connect", () => {
    expect(
      describeApiConnection(
        apiStatus({
          id: "linear",
          name: "Linear",
          auth: "oauth2",
          tokens: "viewer",
          connected: false,
          grantState: "needs_connect",
          credentialSource: "none",
          personalSupported: true,
        }),
      ),
    ).toEqual({
      displayName: "Linear",
      badgeText: "Sign in required",
      tone: "action",
      actionKind: "connect",
      actionLabel: "Connect",
    });
  });

  it("formats needs_setup / needs_grant with Use personal token when supported, or Setup / Request access when personalSupported is false", () => {
    expect(
      describeApiConnection(
        apiStatus({
          id: "notion_api",
          name: null,
          auth: "connection",
          needsGrant: true,
          connectionName: "notion",
          grantState: "needs_setup",
          credentialSource: "none",
          personalSupported: true,
        }),
      ),
    ).toEqual({
      displayName: "notion_api",
      badgeText: "Setup needed",
      tone: "setup",
      actionKind: "personal-token",
      actionLabel: "Use personal token",
    });

    expect(
      describeApiConnection(
        apiStatus({
          id: "aws_setup",
          name: "AWS",
          auth: "connection",
          needsGrant: true,
          connectionName: "aws",
          grantState: "needs_setup",
          credentialSource: "none",
          personalSupported: false,
        }),
      ),
    ).toEqual({
      displayName: "AWS",
      badgeText: "Setup needed",
      tone: "setup",
      actionKind: "setup",
      actionLabel: "Setup",
    });

    expect(
      describeApiConnection(
        apiStatus({
          id: "aws_grant",
          name: "   ",
          auth: "connection",
          needsGrant: true,
          grantState: "needs_grant",
          credentialSource: "none",
          personalSupported: false,
        }),
      ),
    ).toEqual({
      displayName: "aws_grant",
      badgeText: "Setup needed",
      tone: "setup",
      actionKind: "setup",
      actionLabel: "Request access",
    });
  });
});

describe("createPageMenuPopover", () => {
  it("does zero fetches on mount, fetches lazily on open, renders Appearance + Connections + Owner Tools, and restores focus on Escape", async () => {
    const doc = setupFakeDocument();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ apis: [] }), { status: 200 }));
    const onOpenApiAccess = vi.fn(async () => undefined);
    const onSetAppearance = vi.fn();
    const onToggleViewAsMember = vi.fn();

    const handle = createPageMenuPopover({
      databaseId: "db_1",
      appearancePreference: "system",
      onSetAppearance,
      viewAsMember: false,
      onToggleViewAsMember,
      apisUrl: "/v1/orgs/org_1/sites/db_1/apis",
      onOpenApiAccess,
      fetcher: fetcher as unknown as typeof fetch,
    });

    // High-RTT discipline: zero fetches before user opens the Page Menu.
    expect(fetcher).not.toHaveBeenCalled();

    const trigger = handle.triggerBtn as unknown as FakeElement;
    const popover = handle.popover as unknown as FakeElement;
    expect(trigger.getAttribute("aria-label")).toBe("Page menu");
    expect(trigger.getAttribute("aria-haspopup")).toBe("true");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    trigger.dispatch("click");
    await flushAsync();

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith("/v1/orgs/org_1/sites/db_1/apis", {
      headers: { "X-Flamingo-Site": "1", "Cache-Control": "no-store" },
    });
    expect(handle.isOpen()).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(popover.collectText()).toContain("Appearance");
    expect(popover.collectText()).toContain("API Connections");
    expect(popover.collectText()).toContain("This app doesn't use any outside API connections.");
    expect(popover.collectText()).toContain("Owner Tools");
    expect(popover.collectText()).toContain("Preview as member");
    expect(popover.collectText()).toContain("Enforce Security Rules as a regular member");

    // 3-way Appearance segmented control sets mode directly.
    const lightOpt = popover.findAll((n) => n.getAttribute("data-appearance") === "light")[0]!;
    const darkOpt = popover.findAll((n) => n.getAttribute("data-appearance") === "dark")[0]!;
    const autoOpt = popover.findAll((n) => n.getAttribute("data-appearance") === "system")[0]!;
    expect(autoOpt.getAttribute("aria-pressed")).toBe("true");
    expect(lightOpt.getAttribute("aria-pressed")).toBe("false");
    darkOpt.dispatch("click");
    expect(onSetAppearance).toHaveBeenCalledWith("dark");
    expect(darkOpt.getAttribute("aria-pressed")).toBe("true");
    expect(autoOpt.getAttribute("aria-pressed")).toBe("false");

    // External setAppearance updates active state.
    handle.setAppearance("light");
    expect(lightOpt.getAttribute("aria-pressed")).toBe("true");
    expect(darkOpt.getAttribute("aria-pressed")).toBe("false");

    // Owner Tools switch & Inspect database link.
    const previewSwitch = popover.findAll((n) => n.getAttribute("role") === "switch")[0]!;
    expect(previewSwitch.getAttribute("aria-checked")).toBe("false");
    previewSwitch.dispatch("click");
    expect(onToggleViewAsMember).toHaveBeenCalledTimes(1);

    const links = popover.findAll((node) => node.tagName === "A");
    expect(links.some((l) => l.href === "/console/settings/connections" && l.target === "_blank" && l.rel === "noopener")).toBe(true);
    expect(links.some((l) => l.href === "/console/sites/db_1" && l.collectText().includes("Inspect site"))).toBe(true);

    // Escape closes menu and restores focus to trigger.
    doc.dispatch("keydown", { key: "Escape" });
    expect(handle.isOpen()).toBe(false);
    expect(trigger.focused).toBe(true);
  });

  it("omits Owner Tools for non-owners while keeping API Connections available regardless of viewAsMember", async () => {
    setupFakeDocument();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ apis: [] }), { status: 200 }));
    const handle = createPageMenuPopover({
      databaseId: "db_1",
      apisUrl: "/v1/orgs/org_1/sites/db_1/apis",
      onOpenApiAccess: vi.fn(async () => undefined),
      fetcher: fetcher as unknown as typeof fetch,
    });

    const trigger = handle.triggerBtn as unknown as FakeElement;
    const popover = handle.popover as unknown as FakeElement;
    trigger.dispatch("click");
    await flushAsync();

    expect(popover.collectText()).toContain("API Connections");
    expect(popover.collectText()).not.toContain("Owner Tools");
    expect(popover.collectText()).not.toContain("Preview as member");
  });

  it("wires Connect / Use personal token to onOpenApiAccess and Disconnect to DELETE .../connection with refresh", async () => {
    const doc = setupFakeDocument();
    let currentApis: SiteApiStatus[] = [
      apiStatus({
        id: "github",
        name: "GitHub <script>alert(1)</script>",
        auth: "headers",
        tokens: "viewer",
        connected: true,
        connectionName: "github",
        grantState: "ready",
      }),
      apiStatus({
        id: "slack",
        name: "Slack",
        auth: "oauth2",
        tokens: "viewer",
        connected: false,
        grantState: "needs_connect",
      }),
    ];

    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "DELETE" && url === "/v1/orgs/org_1/sites/db_1/apis/github/connection") {
        currentApis = [
          apiStatus({
            id: "github",
            name: "GitHub <script>alert(1)</script>",
            auth: "connection",
            needsGrant: true,
            connectionName: "github",
            grantState: "needs_setup",
          }),
          currentApis[1]!,
        ];
        return new Response(JSON.stringify({ disconnected: true, apiId: "github" }), { status: 200 });
      }
      return new Response(JSON.stringify({ apis: currentApis }), { status: 200 });
    });

    const onOpenApiAccess = vi.fn(async (apiId: string) => {
      currentApis = currentApis.map((a) =>
        a.id === apiId ? { ...a, connected: true, grantState: "ready" as const } : a,
      );
    });

    const handle = createPageMenuPopover({
      databaseId: "db_1",
      apisUrl: "/v1/orgs/org_1/sites/db_1/apis",
      onOpenApiAccess,
      fetcher: fetcher as unknown as typeof fetch,
    });

    const trigger = handle.triggerBtn as unknown as FakeElement;
    const popover = handle.popover as unknown as FakeElement;
    trigger.dispatch("click");
    await flushAsync();

    // Untrusted strings stay literal textContent (no script nodes created).
    expect(popover.findAll((n) => n.tagName === "SCRIPT")).toHaveLength(0);
    expect(popover.collectText()).toContain("GitHub <script>alert(1)</script>");
    expect(popover.collectText()).toContain("Connected (Personal)");
    expect(popover.collectText()).toContain("Sign in required");

    // Click Disconnect on github -> calls DELETE and refreshes list.
    const disconnectBtn = popover.findAll((n) => n.tagName === "BUTTON" && n.textContent === "Disconnect")[0]!;
    disconnectBtn.dispatch("click");
    await flushAsync();
    await flushAsync();

    expect(fetcher).toHaveBeenCalledWith("/v1/orgs/org_1/sites/db_1/apis/github/connection", {
      method: "DELETE",
      headers: { "X-Flamingo-Site": "1", "Cache-Control": "no-store" },
    });
    expect(popover.collectText()).toContain("Setup needed");
    expect(popover.collectText()).toContain("Use personal token");

    // Click Connect on slack -> invokes onOpenApiAccess("slack") and refreshes list.
    const connectBtn = popover.findAll((n) => n.tagName === "BUTTON" && n.textContent === "Connect")[0]!;
    connectBtn.dispatch("click");
    await flushAsync();
    await flushAsync();

    expect(onOpenApiAccess).toHaveBeenCalledWith("slack");
    expect(popover.collectText()).toContain("Connected (Personal)");

    // Outside click dismisses the popover.
    doc.dispatch("click");
    expect(handle.isOpen()).toBe(false);
  });

  it("routes Disconnect through onDisconnectApi and surfaces shared-view errors cleanly without crashing", async () => {
    setupFakeDocument();
    const apis: SiteApiStatus[] = [
      apiStatus({
        id: "github",
        name: "GitHub",
        auth: "oauth2",
        tokens: "viewer",
        connected: true,
        connectionName: "github",
        grantState: "ready",
        credentialSource: "org_oauth",
        personalSupported: true,
      }),
      apiStatus({
        id: "stripe",
        name: "Stripe",
        auth: "headers",
        tokens: null,
        connected: null,
        connectionName: "stripe",
        grantState: "ready",
        credentialSource: "org_shared",
        personalSupported: true,
      }),
    ];

    const fetcher = vi.fn(async () => new Response(JSON.stringify({ apis }), { status: 200 }));
    const onOpenApiAccess = vi.fn(async () => undefined);
    const onDisconnectApi = vi.fn(async (_apiId: string) => {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Stop sharing this tab before disconnecting an account.");
    });

    const handle = createPageMenuPopover({
      databaseId: "db_1",
      apisUrl: "/v1/orgs/org_1/sites/db_1/apis",
      onOpenApiAccess,
      onDisconnectApi,
      fetcher: fetcher as unknown as typeof fetch,
    });

    const trigger = handle.triggerBtn as unknown as FakeElement;
    const popover = handle.popover as unknown as FakeElement;
    trigger.dispatch("click");
    await flushAsync();

    expect(popover.collectText()).toContain("Connected (Org OAuth)");
    const personalBtn = popover.findAll((n) => n.tagName === "BUTTON" && n.textContent === "Personal token")[0]!;
    expect(personalBtn).toBeTruthy();
    const usePersonalBtn = popover.findAll((n) => n.tagName === "BUTTON" && n.textContent === "Use personal token")[0]!;
    expect(usePersonalBtn).toBeTruthy();

    personalBtn.dispatch("click");
    await flushAsync();
    expect(onOpenApiAccess).toHaveBeenCalledWith("github");

    usePersonalBtn.dispatch("click");
    await flushAsync();
    expect(onOpenApiAccess).toHaveBeenCalledWith("stripe");

    const callsBefore = fetcher.mock.calls.length;
    const disconnectBtn = popover.findAll((n) => n.tagName === "BUTTON" && n.textContent === "Disconnect")[0]!;
    disconnectBtn.dispatch("click");
    await flushAsync();

    expect(onDisconnectApi).toHaveBeenCalledWith("github");
    expect(fetcher.mock.calls.length).toBe(callsBefore);
    const errorEl = popover.findAll((n) => n.className === "conn-error")[0]!;
    expect(errorEl?.textContent).toBe("Stop sharing this tab before disconnecting an account.");
    expect(handle.isOpen()).toBe(true);
  });
});

describe("uniform 28px pill styling & mountChrome top bar", () => {
  it("enforces uniform 28px pill geometry across top bar and comments control styles", () => {
    expect(CHROME_HEIGHT_PX).toBe(40);
    expect(CHROME_PILL_HEIGHT_PX).toBe(28);
    expect(CHROME_STYLE).toContain("height: 28px;");
    expect(CHROME_STYLE).toContain("width: 20px;");
    expect(CHROME_STYLE).toContain("height: 20px;");
    expect(CHROME_STYLE).toContain(".bar.collapsed");
    expect(CHROME_STYLE).toContain("transform: translateY(-100%)");
    expect(CHROME_STYLE).toContain("prefers-reduced-motion: reduce");
    expect(CHROME_STYLE).toContain(".reveal-strip");
    expect(CHROME_STYLE).toContain("height: 8px;");
    expect(CHROME_STYLE).toContain(".reveal-strip::before");
    expect(CHROME_STYLE).toContain("height: 3px;");
    expect(CONTROLS_CSS).toContain("height: 28px;");
    expect(CONTROLS_CSS).toContain("border-radius: 999px;");
  });

  it("hides the member preview banner when viewAsMember is false and renders it only when viewAsMember is true", () => {
    const doc = setupFakeDocument();
    const realtime = { pageChanged: vi.fn() } as unknown as ShellRealtime;
    const onToggleViewAsMember = vi.fn();

    mountChrome({
      databaseName: "Orders",
      databaseId: "db_orders",
      realtime,
      viewAsMember: false,
      onToggleViewAsMember,
      appearancePreference: "system",
      onSetAppearance: vi.fn(),
    });

    const hostNormal = doc.body.children[0]!;
    const shadowNormal = hostNormal.shadowRoot!;
    expect(shadowNormal.findAll((n) => n.className.includes("member-banner-pill"))).toHaveLength(0);
    expect(shadowNormal.findAll((n) => n.className.includes("menu-btn"))).toHaveLength(1);

    doc.body.children = [];
    mountChrome({
      databaseName: "Orders",
      databaseId: "db_orders",
      realtime,
      viewAsMember: true,
      onToggleViewAsMember,
      appearancePreference: "system",
      onSetAppearance: vi.fn(),
    });

    const hostMember = doc.body.children[0]!;
    const shadowMember = hostMember.shadowRoot!;
    const banners = shadowMember.findAll((n) => n.className.includes("member-banner-pill"));
    expect(banners).toHaveLength(1);
    expect(banners[0]!.collectText().replace(/\s+/g, " ").trim()).toBe("Member preview · Exit");
    banners[0]!.dispatch("click");
    expect(onToggleViewAsMember).toHaveBeenCalledTimes(1);
  });

  it("never collapses while viewAsMember is true, even if unpin is attempted (M4)", () => {
    const doc = setupFakeDocument();
    const realtime = { pageChanged: vi.fn() } as unknown as ShellRealtime;
    const onCollapsedChange = vi.fn();

    const handle = mountChrome({
      databaseName: "Orders",
      databaseId: "db_orders",
      realtime,
      viewAsMember: true,
      onToggleViewAsMember: vi.fn(),
      appearancePreference: "system",
      onSetAppearance: vi.fn(),
      onCollapsedChange,
    });

    const host = doc.body.children[0]!;
    const bar = host.shadowRoot!.findAll((n) => n.tagName === "HEADER")[0]!;

    handle.setCollapsed(true);
    expect(handle.isCollapsed()).toBe(false);
    expect(bar.classList.contains("collapsed")).toBe(false);

    handle.setPinned("view-as-member", false);
    handle.setCollapsed(true);
    expect(handle.isCollapsed()).toBe(false);
    expect(onCollapsedChange).not.toHaveBeenCalledWith(true);
  });

  it("honors scroll-to-collapse, hover reveal strip, expand cooldown, pin-open guards, and pageChanged reset", async () => {
    vi.useFakeTimers();
    try {
      const doc = setupFakeDocument();
      const pageChanged = vi.fn();
      const realtime = { pageChanged } as unknown as ShellRealtime;
      const onCollapsedChange = vi.fn();
      const fetcher = vi.fn(async () => new Response(JSON.stringify({ apis: [] }), { status: 200 }));

      const handle = mountChrome({
        databaseName: "Tracker",
        databaseId: "db_tracker",
        realtime,
        appearancePreference: "system",
        onSetAppearance: vi.fn(),
        apisUrl: "/v1/orgs/org_1/sites/db_tracker/apis",
        onOpenApiAccess: vi.fn(async () => undefined),
        onCollapsedChange,
        fetcher: fetcher as unknown as typeof fetch,
      });

      const host = doc.body.children[0]!;
      const shadow = host.shadowRoot!;
      const bar = shadow.findAll((n) => n.tagName === "HEADER")[0]!;
      const revealStrip = shadow.findAll((n) => n.className.includes("reveal-strip"))[0]!;
      const menuBtn = shadow.findAll((n) => n.className.includes("menu-btn"))[0]!;
      const presenceBtn = shadow.findAll((n) => n.className.includes("presence-btn"))[0]!;

      // Collapse slides bar up, zeroes --flamingo-chrome-height, and activates the 8px reveal strip.
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(true);
      expect(bar.classList.contains("collapsed")).toBe(true);
      expect(revealStrip.classList.contains("active")).toBe(true);
      expect(doc.documentElement.style.getPropertyValue("--flamingo-chrome-height")).toBe("0px");
      expect(onCollapsedChange).toHaveBeenLastCalledWith(true);

      // Moving cursor to top reveal strip immediately expands the bar and starts the 1500ms cooldown.
      revealStrip.dispatch("mouseenter");
      expect(handle.isCollapsed()).toBe(false);
      expect(bar.classList.contains("collapsed")).toBe(false);
      expect(revealStrip.classList.contains("active")).toBe(false);
      expect(doc.documentElement.style.getPropertyValue("--flamingo-chrome-height")).toBe(`${CHROME_HEIGHT_PX}px`);
      expect(onCollapsedChange).toHaveBeenLastCalledWith(false);

      // Immediate collapse attempt during cooldown is ignored.
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(false);
      vi.advanceTimersByTime(CHROME_EXPAND_COOLDOWN_MS - 1);
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(false);
      vi.advanceTimersByTime(1);

      // Opening Page Menu pins chrome open; scroll collapse is ignored while open.
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(true);
      menuBtn.dispatch("click");
      await vi.runAllTimersAsync();
      expect(handle.isCollapsed()).toBe(false);
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(false);

      // Opening Presence closes Page Menu and keeps chrome pinned open.
      presenceBtn.dispatch("click");
      expect(menuBtn.getAttribute("aria-expanded")).toBe("false");
      expect(presenceBtn.getAttribute("aria-expanded")).toBe("true");
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(false);

      // Closing Presence starts cooldown; collapse is blocked until cooldown elapses.
      presenceBtn.dispatch("click");
      expect(presenceBtn.getAttribute("aria-expanded")).toBe("false");
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(false);
      vi.advanceTimersByTime(CHROME_EXPAND_COOLDOWN_MS);
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(true);

      // Focus entering <flamingo-chrome> reveals & pins; focus leaving unpins (after cooldown).
      host.dispatch("focusin");
      expect(handle.isCollapsed()).toBe(false);
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(false);
      host.dispatch("focusout", { relatedTarget: null });
      vi.advanceTimersByTime(CHROME_EXPAND_COOLDOWN_MS);
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(true);

      // Comments sidebar pin event reveals & pins open.
      host.dispatchEvent({ type: "flamingo:chrome-pin", detail: { key: "comments", pinned: true } });
      expect(handle.isCollapsed()).toBe(false);
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(false);
      host.dispatchEvent({ type: "flamingo:chrome-pin", detail: { key: "comments", pinned: false } });
      vi.advanceTimersByTime(CHROME_EXPAND_COOLDOWN_MS);
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(true);

      // Connection Access modal & shared-view pins reveal & pin open.
      handle.setPinned("access-modal", true);
      expect(handle.isCollapsed()).toBe(false);
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(false);
      handle.setPinned("access-modal", false);
      vi.advanceTimersByTime(CHROME_EXPAND_COOLDOWN_MS);
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(true);

      handle.setPinned("shared-view", true);
      expect(handle.isCollapsed()).toBe(false);
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(false);
      handle.setPinned("shared-view", false);
      vi.advanceTimersByTime(CHROME_EXPAND_COOLDOWN_MS);
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(true);

      // Route change resets collapsed to false, starts cooldown, and notifies realtime.
      handle.pageChanged();
      expect(handle.isCollapsed()).toBe(false);
      expect(pageChanged).toHaveBeenCalledTimes(1);
      handle.setCollapsed(true);
      expect(handle.isCollapsed()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders participating agents distinctly with controller attribution, merges SDK agent peers, and labels Follow mode", () => {
    const doc = setupFakeDocument();
    const realtime = {
      pageChanged: vi.fn(),
      onPresence: undefined as
        | ((next: "connecting" | "offline" | { viewers: Array<Record<string, unknown>>; selfId: string }) => void)
        | undefined,
    } as unknown as ShellRealtime;

    let followingPeerId: string | null = null;
    const uiListeners = new Set<() => void>();
    const notifyUi = () => {
      for (const fn of uiListeners) fn();
    };

    const claudeAgent = {
      id: "mcp_claude",
      name: "Claude",
      handle: "claude",
      kind: "coding" as const,
      controlledBy: { uid: "usr_ramon", name: "Ramon Nogueira" },
    };
    const triageAgent = {
      id: "agt_triage",
      name: "Triage Bot",
      handle: "triage-bot",
      kind: "runtime" as const,
      controlledBy: null,
    };

    const collabPeers = [
      {
        peerId: "sock_claude",
        uid: "usr_ramon",
        name: "Claude",
        initials: "CL",
        route: "/",
        color: "#a78bfa",
        agent: claudeAgent,
      },
      {
        peerId: "sock_triage",
        uid: "agt_triage",
        name: "Triage Bot",
        initials: "TB",
        route: "/issues",
        color: "#34d399",
        agent: triageAgent,
      },
    ];

    mountChrome({
      databaseName: "Roadmap",
      databaseId: "site_roadmap",
      realtime,
      collab: {
        getChromeControls: () => {
          const leader = collabPeers.find((p) => p.peerId === followingPeerId) ?? null;
          return {
            showCursors: true,
            currentRoute: "/",
            followingPeerId: leader?.peerId ?? null,
            followingName: leader?.name ?? null,
            followingColor: leader?.color ?? null,
            followingAgent: leader?.agent ?? null,
            followersCount: 0,
            peers: collabPeers,
            onToggleCursors: vi.fn(),
            onToggleFollow: (peerId) => {
              followingPeerId = followingPeerId === peerId ? null : peerId;
              notifyUi();
            },
            onStopFollowing: () => {
              followingPeerId = null;
              notifyUi();
            },
            onOpenChat: vi.fn(),
            onOpenReactions: vi.fn(),
          };
        },
        onUiChange: (fn) => {
          uiListeners.add(fn);
          return () => {
            uiListeners.delete(fn);
          };
        },
      },
    });

    // Only human Ramon sent browser `op: "presence"`; both agents joined `flamingo:shell` via SDK.
    realtime.onPresence?.({
      op: "presence",
      selfId: "usr_ramon",
      viewers: [{ id: "usr_ramon", uid: "usr_ramon", name: "Ramon Nogueira", initials: "RN", page: "/", joinedAt: 1, tabs: 1 }],
    });

    const host = doc.body.children[0]!;
    const shadow = host.shadowRoot!;
    const avatarsBar = shadow.findAll((n) => n.className === "avatars")[0]!;
    const avatars = avatarsBar.findAll((n) => n.className.includes("avatar is-agent"));
    expect(avatars).toHaveLength(2);
    expect(avatars[0]?.getAttribute("data-agent")).toBe("true");
    expect(avatars[0]?.title).toContain("Controlled by Ramon Nogueira");
    expect(avatars[1]?.title).toContain("Autonomous agent");

    const popTitle = shadow.findAll((n) => n.className === "pop-title")[0]!;
    expect(popTitle.textContent).toBe("On this page (3)");

    const agentRows = shadow.findAll((n) => n.className.includes("pop-row is-agent"));
    expect(agentRows).toHaveLength(2);
    const badges = shadow.findAll((n) => n.className === "pop-agent-badge");
    expect(badges.map((b) => b.textContent)).toEqual(["Agent", "Agent"]);
    const controllers = shadow.findAll((n) => n.className === "pop-controller");
    expect(controllers.map((c) => c.textContent)).toEqual([
      "Controlled by Ramon Nogueira",
      "Autonomous agent",
    ]);

    // Clicking Follow on Claude activates Follow mode with explicit agent + controller label.
    const followButtons = shadow.findAll((n) => n.className.includes("pop-follow-btn"));
    expect(followButtons).toHaveLength(2);
    followButtons[0]!.dispatch("click");

    const followingPill = shadow.findAll((n) => n.className.includes("following-pill"))[0]!;
    expect(followingPill.classList.contains("active")).toBe(true);
    const followingLabel = shadow.findAll((n) => n.className === "following-pill-label")[0]!;
    expect(followingLabel.textContent).toBe("Following Claude (Agent · by Ramon) · Stop");
    expect(followingPill.title).toContain("Controlled by Ramon Nogueira");

    // When a single coding agent is the only other participant, the top-bar label shows controller attribution.
    collabPeers.pop();
    notifyUi();
    const labelEl = shadow.findAll((n) => n.id === "presence-label")[0]!;
    expect(labelEl.textContent).toBe("Claude (by Ramon)");
  });
});

describe("createScrollCollapseController", () => {
  it("requires both scrollTop >= 56 and cumulative downward scroll >= 24px before collapsing", () => {
    const ctrl = createScrollCollapseController();

    expect(ctrl.isCollapsed()).toBe(false);
    // Below 56px top offset: never collapses even with > 24px downward scroll.
    expect(ctrl.update(30)).toBe(false);
    expect(ctrl.update(55)).toBe(false);

    // Reversing direction resets downward accumulator; small push past 56px (< 24px) stays expanded.
    expect(ctrl.update(50)).toBe(false);
    expect(ctrl.update(60)).toBe(false); // downAccum = 10
    expect(ctrl.update(73)).toBe(false); // downAccum = 23

    // Crossing 24px cumulative downward scroll at scrollTop >= 56 collapses cleanly.
    expect(ctrl.update(74)).toBe(true); // downAccum = 24
    expect(ctrl.isCollapsed()).toBe(true);
  });

  it("ignores tiny upward micro-scrolls (< 14px) and reveals on >= 14px upward scroll", () => {
    const ctrl = createScrollCollapseController();
    expect(ctrl.update(180)).toBe(true);

    expect(ctrl.update(175)).toBe(true); // upAccum = 5
    expect(ctrl.update(167)).toBe(true); // upAccum = 13
    expect(ctrl.update(166)).toBe(false); // upAccum = 14 -> reveals
  });

  it("expands immediately near top of page (scrollTop <= 16) and on negative overscroll", () => {
    const ctrl = createScrollCollapseController();
    expect(ctrl.update(200)).toBe(true);

    // Jumping directly to scrollTop <= 16 expands immediately.
    expect(ctrl.update(16)).toBe(false);

    // Re-collapse, then test negative iOS elastic overscroll and rebound.
    expect(ctrl.update(120)).toBe(true);
    expect(ctrl.update(-24)).toBe(false);
    expect(ctrl.update(0)).toBe(false);
    expect(ctrl.update(12)).toBe(false);
  });

  it("handles container switches, resize sync(), external expand(), and reset()", () => {
    const ctrl = createScrollCollapseController();
    const containerA = { id: "a" };
    const containerB = { id: "b" };

    expect(ctrl.update(100, containerA)).toBe(true);

    // Switching to another scroll container resets baseline without bogus cross-container delta.
    expect(ctrl.update(40, containerB)).toBe(true);
    expect(ctrl.update(30, containerB)).toBe(true); // upAccum = 10 < 14
    expect(ctrl.update(26, containerB)).toBe(false); // upAccum = 14 -> reveals

    // Re-collapse on containerA, then absorb viewport resize clamp via sync().
    expect(ctrl.update(200, containerA)).toBe(false); // container switch resets baseline to 200
    expect(ctrl.update(230, containerA)).toBe(true); // +30 >= 24 -> collapses
    expect(ctrl.sync(190, containerA)).toBe(true); // resize clamp absorbed, stays collapsed
    expect(ctrl.update(180, containerA)).toBe(true); // only 10px up after sync

    // External expand() keeps baseline at 180 so scrolling down another 24px re-collapses cleanly.
    expect(ctrl.expand()).toBe(false);
    expect(ctrl.update(200, containerA)).toBe(false); // +20 < 24
    expect(ctrl.update(204, containerA)).toBe(true); // +24 -> re-collapses

    // Reset returns to clean top-of-page expanded state.
    expect(ctrl.reset()).toBe(false);
    expect(ctrl.isCollapsed()).toBe(false);
  });
});
