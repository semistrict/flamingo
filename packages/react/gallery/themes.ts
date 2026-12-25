import { renderSiteThemeHeadMarkup, type OrgThemeInput } from "@flamingo/protocol";

/** An organization's own: warm paper, green, square corners, a serif. */
const CUSTOM: OrgThemeInput = {
  appearance: "system",
  colors: { primary: "#2f7d4f" },
  lightColors: { background: "#f3f0e6", foreground: "#2b2820", card: "#fbf9f2", popover: "#fbf9f2", muted: "#ebe7da", accent: "#e6e1d1", border: "#dcd6c4", input: "#d2cbb6" },
  darkColors: { background: "#1c1a16", foreground: "#efeadd", card: "#24211c", popover: "#28251f", muted: "#2d2a23", accent: "#38332a", border: "#403b31", input: "#4a4438", primary: "#7fc89b", primaryForeground: "#10241a" },
  radius: "3px",
  fonts: { sans: "Georgia, serif" },
};

export const THEMES = { light: null, dark: null, "custom-light": CUSTOM, "custom-dark": CUSTOM } as const;
export type ThemeName = keyof typeof THEMES;

export const appearanceOf = (theme: ThemeName) => (theme.endsWith("dark") ? "dark" : "light");

/** What Flamingo puts in the head of a page for the theme. */
export function themeMarkup(name: ThemeName): string {
  const theme = THEMES[name];
  return renderSiteThemeHeadMarkup(theme && { theme, version: 1, updatedAt: "2026-01-01T00:00:00Z", updatedBy: null });
}
