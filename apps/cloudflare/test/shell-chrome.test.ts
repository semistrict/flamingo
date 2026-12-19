import type { PageApiStatus } from "@flamingo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildShareableSiteUrl, copyTextToClipboard } from "../src/browser/chrome/dom.ts";
import { createConnectionsPopover, describeApiConnection } from "../src/browser/chrome/connections-popover.ts";

function apiStatus(overrides: Partial<PageApiStatus> & { id: string }): PageApiStatus {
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
  className = "";
  textContent = "";
  type = "";
  title = "";
  href = "";
  target = "";
  rel = "";
  disabled = false;
  tabIndex = 0;
  focused = false;
  children: FakeElement[] = [];
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  readonly classList: {
    contains(name: string): boolean;
    toggle(name: string, force?: boolean): boolean;
  };

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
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

  appendChild(node: FakeElement): FakeElement {
    this.children.push(node);
    return node;
  }

  replaceChildren(...nodes: Array<FakeElement | string>): void {
    this.children = [];
    this.textContent = "";
    this.append(...nodes);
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
  const doc = {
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
  it("formats active personal token and viewer OAuth connections as Connected (Personal) with Disconnect", () => {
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
        }),
      ),
    ).toEqual({
      displayName: "GitHub",
      badgeText: "Connected (Personal)",
      tone: "personal",
      actionKind: "disconnect",
      actionLabel: "Disconnect",
    });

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

  it("formats ready org/installer/static connections as Connected (Org) with no action", () => {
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
        }),
      ),
    ).toEqual({
      displayName: "Stripe",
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

  it("formats needs_setup / needs_grant as Setup needed with Use personal token and falls back to api.id", () => {
    expect(
      describeApiConnection(
        apiStatus({
          id: "notion_api",
          name: null,
          auth: "connection",
          needsGrant: true,
          connectionName: "notion",
          grantState: "needs_setup",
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
          id: "jira",
          name: "   ",
          auth: "connection",
          needsGrant: true,
          grantState: "needs_grant",
        }),
      ),
    ).toEqual({
      displayName: "jira",
      badgeText: "Setup needed",
      tone: "setup",
      actionKind: "personal-token",
      actionLabel: "Use personal token",
    });
  });
});

describe("createConnectionsPopover", () => {
  it("does zero fetches on mount, fetches lazily on click, and renders empty state with Settings link", async () => {
    const doc = setupFakeDocument();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ apis: [] }), { status: 200 }));
    const onOpenApiAccess = vi.fn(async () => undefined);

    const handle = createConnectionsPopover({
      apisUrl: "/v1/orgs/org_1/dbs/db_1/apis",
      onOpenApiAccess,
      fetcher: fetcher as unknown as typeof fetch,
    });

    // High-RTT discipline: zero fetches before user opens the popover.
    expect(fetcher).not.toHaveBeenCalled();

    const trigger = handle.triggerBtn as unknown as FakeElement;
    const popover = handle.popover as unknown as FakeElement;
    trigger.dispatch("click");
    await flushAsync();

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith("/v1/orgs/org_1/dbs/db_1/apis", {
      headers: { "X-Flamingo-Site": "1", "Cache-Control": "no-store" },
    });
    expect(handle.isOpen()).toBe(true);
    expect(popover.collectText()).toContain("This app doesn't use any outside API connections.");

    const links = popover.findAll((node) => node.tagName === "A");
    expect(links).toHaveLength(1);
    expect(links[0]!.href).toBe("/settings/connections");
    expect(links[0]!.target).toBe("_blank");
    expect(links[0]!.rel).toBe("noopener");

    // Escape closes popover and restores focus to trigger.
    doc.dispatch("keydown", { key: "Escape" });
    expect(handle.isOpen()).toBe(false);
    expect(trigger.focused).toBe(true);
  });

  it("wires Connect / Use personal token to onOpenApiAccess and Disconnect to DELETE .../connection with refresh", async () => {
    const doc = setupFakeDocument();
    let currentApis: PageApiStatus[] = [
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
      if (init?.method === "DELETE" && url === "/v1/orgs/org_1/dbs/db_1/apis/github/connection") {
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

    const handle = createConnectionsPopover({
      apisUrl: "/v1/orgs/org_1/dbs/db_1/apis",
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

    expect(fetcher).toHaveBeenCalledWith("/v1/orgs/org_1/dbs/db_1/apis/github/connection", {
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
});
