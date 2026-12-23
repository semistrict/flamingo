import { describe, expect, it } from "vitest";
import {
  FLAMINGO_UI_KIT,
  resolveOrgTheme,
  SITE_AUTHORING_HINT,
  SITE_THEME_GUIDE,
  type OrgThemeRecord,
} from "./theme.ts";

describe("org theme UI kit discovery", () => {
  it("exposes FLAMINGO_UI_KIT on both default and customized resolved org themes", () => {
    const def = resolveOrgTheme(null);
    expect(def.uiKit).toEqual(FLAMINGO_UI_KIT);
    expect(def.uiKit.css).toBe("/__flamingo/ui.css");
    expect(def.uiKit.js).toBe("/__flamingo/ui.js");
    expect(def.uiKit.headSnippet).toContain('href="/__flamingo/ui.css"');
    expect(def.uiKit.headSnippet).toContain('src="/__flamingo/ui.js"');

    for (const el of [
      "<fl-select>",
      "<fl-option>",
      "<fl-menu>",
      "<fl-menu-item>",
      "<fl-separator>",
      "<fl-dialog>",
      "<fl-popover>",
      "<fl-tabs>",
      "<fl-tab>",
      "<fl-tab-panel>",
      "<fl-switch>",
      "<fl-checkbox>",
      "<fl-tooltip>",
    ]) {
      expect(def.uiKit.elements).toContain(el);
    }

    expect(def.uiKit.helpers).toEqual(["flToast", "flConfirm"]);
    expect(def.uiKit.classes.layout).toEqual(
      expect.arrayContaining([".fl-page", ".fl-stack", ".fl-row", ".fl-card", ".fl-kpi", ".fl-empty"]),
    );
    expect(def.uiKit.classes.controls).toEqual(
      expect.arrayContaining([".fl-btn", ".fl-btn-primary", ".fl-input", ".fl-textarea", ".fl-label", ".fl-field"]),
    );
    expect(def.uiKit.classes.display).toEqual(
      expect.arrayContaining([".fl-badge", ".fl-table", ".fl-divider", ".fl-kbd", ".fl-skeleton"]),
    );

    const custom: OrgThemeRecord = {
      theme: { appearance: "light", colors: { primary: "#2563eb" } },
      version: 2,
      updatedAt: "2026-12-18T00:00:00.000Z",
      updatedBy: "usr_admin",
    };
    expect(resolveOrgTheme(custom).uiKit).toEqual(FLAMINGO_UI_KIT);
  });

  it("guides coding agents toward /__flamingo/ui.css and /__flamingo/ui.js", () => {
    for (const token of [
      "/__flamingo/ui.css",
      "/__flamingo/ui.js",
      "<fl-select>",
      "<fl-dialog>",
      "<fl-menu>",
      "<fl-tabs>",
      "<fl-switch>",
      "flToast",
      "flConfirm",
      ".fl-card",
      ".fl-btn",
      ".fl-input",
      ".fl-table",
    ]) {
      expect(SITE_AUTHORING_HINT).toContain(token);
      expect(SITE_THEME_GUIDE).toContain(token);
    }
  });

  it("guides Git-deployed hosted sites without legacy flamingo:pages references", () => {
    for (const token of ["flamingo.jsonc", "flamingo.rules", "flamingo deploy"]) {
      expect(SITE_AUTHORING_HINT).toContain(token);
    }
    expect(SITE_AUTHORING_HINT).not.toContain("flamingo:pages");
    expect(SITE_THEME_GUIDE).not.toContain("flamingo:pages");
    expect(SITE_THEME_GUIDE).toContain("flamingo.jsonc");
  });
});
