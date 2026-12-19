import type {
  ResolvedOrgTheme,
  ThemeColorKey,
  ThemeColorOverrides,
} from "@flamingo/protocol";

export const EDITABLE_COLOR_FIELDS: ReadonlyArray<{
  key: ThemeColorKey;
  cssVar: string;
  label: string;
  placeholder: string;
}> = [
  { key: "primary", cssVar: "--primary", label: "Primary", placeholder: "e.g. #e5487f or oklch(0.69 0.21 355)" },
  { key: "primaryForeground", cssVar: "--primary-foreground", label: "Primary Text", placeholder: "e.g. #ffffff" },
  { key: "background", cssVar: "--background", label: "Background", placeholder: "e.g. #11131a" },
  { key: "foreground", cssVar: "--foreground", label: "Foreground", placeholder: "e.g. #f4f4f8" },
  { key: "card", cssVar: "--card", label: "Card Surface", placeholder: "e.g. #181a24" },
  { key: "border", cssVar: "--border", label: "Border", placeholder: "e.g. #2b2f40" },
];

export function initialDarkColors(theme: ResolvedOrgTheme): ThemeColorOverrides {
  return { ...(theme.config?.colors ?? {}), ...(theme.config?.darkColors ?? {}) };
}

export function initialLightColors(theme: ResolvedOrgTheme): ThemeColorOverrides {
  return { ...(theme.config?.colors ?? {}), ...(theme.config?.lightColors ?? {}) };
}
