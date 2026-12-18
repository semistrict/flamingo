import { describe, expect, it } from "vitest";
import { lintPageHtml } from "@flamingo/core";
import { handleBundleRequest, UI_CSS_URL, UI_JS_URL } from "../src/sites/bundles.ts";
import ISSUE_TRACKER_INDEX from "../../../examples/issue-tracker/pages/index.html?raw";

describe("hosted-page UI kit bundles (/__flamingo/ui.css & /__flamingo/ui.js)", () => {
  it("serves /__flamingo/ui.css with theme tokens, primitives, CORS headers, ETag, and immutable versioned caching", async () => {
    const unpinnedUrl = new URL("https://flamingo.test/__flamingo/ui.css");
    const res = handleBundleRequest(new Request(unpinnedUrl), unpinnedUrl);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    expect(res!.headers.get("Content-Type")).toBe("text/css; charset=utf-8");
    expect(res!.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(res!.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res!.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
    const etag = res!.headers.get("ETag");
    expect(etag).toMatch(/^"[a-z0-9]+"$/);

    const css = await res!.text();
    for (const selector of [
      ".fl-page",
      ".fl-stack",
      ".fl-row",
      ".fl-card",
      ".fl-card-header",
      ".fl-card-body",
      ".fl-kpi",
      ".fl-empty",
      ".fl-btn",
      ".fl-btn-primary",
      ".fl-btn-secondary",
      ".fl-btn-ghost",
      ".fl-btn-destructive",
      ".fl-btn-sm",
      ".fl-btn-icon",
      ".fl-input",
      ".fl-textarea",
      ".fl-label",
      ".fl-field",
      ".fl-badge",
      ".fl-badge-success",
      ".fl-badge-warning",
      ".fl-badge-info",
      ".fl-badge-destructive",
      ".fl-table",
      ".fl-divider",
      ".fl-kbd",
      ".fl-skeleton",
    ]) {
      expect(css).toContain(selector);
    }
    for (const token of [
      "--background",
      "--foreground",
      "--card",
      "--popover",
      "--primary",
      "--secondary",
      "--muted",
      "--accent",
      "--destructive",
      "--border",
      "--input",
      "--ring",
      "--radius",
      "--success-surface",
      "--warning-surface",
      "--info-surface",
      "--destructive-surface",
    ]) {
      expect(css).toContain(token);
    }

    // Conditional ETag match returns 304 Not Modified
    const notModified = handleBundleRequest(
      new Request(unpinnedUrl, { headers: { "If-None-Match": etag! } }),
      unpinnedUrl,
    );
    expect(notModified?.status).toBe(304);
    expect(await notModified!.text()).toBe("");

    // Versioned URL receives immutable caching
    const pinnedUrl = new URL(`https://flamingo.test${UI_CSS_URL}`);
    const pinned = handleBundleRequest(new Request(pinnedUrl), pinnedUrl);
    expect(pinned?.headers.get("ETag")).toBe(etag);
    expect(await pinned!.text()).toBe(css);
    const pinnedRes = handleBundleRequest(new Request(pinnedUrl, { method: "HEAD" }), pinnedUrl);
    expect(pinnedRes?.status).toBe(200);
    expect(pinnedRes?.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(await pinnedRes!.text()).toBe("");
  });

  it("serves /__flamingo/ui.js with all custom elements and imperative helpers", async () => {
    const url = new URL(`https://flamingo.test${UI_JS_URL}`);
    const res = handleBundleRequest(new Request(url), url);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    expect(res!.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(res!.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(res!.headers.get("ETag")).toMatch(/^"[a-z0-9]+"$/);

    const js = await res!.text();
    for (const tag of [
      "fl-select",
      "fl-option",
      "fl-menu",
      "fl-menu-item",
      "fl-separator",
      "fl-dialog",
      "fl-popover",
      "fl-tabs",
      "fl-tab",
      "fl-tab-panel",
      "fl-switch",
      "fl-checkbox",
      "fl-tooltip",
    ]) {
      expect(js).toContain(tag);
    }
    expect(js).toContain("flConfirm");
    expect(js).toContain("flToast");
  });

  it("validates examples/issue-tracker HTML with zero lint errors and UI kit links", () => {
    expect(ISSUE_TRACKER_INDEX).toContain("/__flamingo/ui.css");
    expect(ISSUE_TRACKER_INDEX).toContain("/__flamingo/ui.js");
    const lint = lintPageHtml(ISSUE_TRACKER_INDEX);
    expect(lint.valid).toBe(true);
    expect(lint.errors).toEqual([]);
  });
});
