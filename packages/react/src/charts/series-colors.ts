const THEME_COLORS = 6;
/** Of series after the theme's colors: one color twice would say that two series are the same. */
const REST = "var(--muted-foreground)";

/** The color of each series, by the theme's order, or as the page says. */
export function seriesColors(series: readonly string[], own: Readonly<Record<string, string>> = {}): string[] {
  return series.map((name, index) => own[name] ?? (index < THEME_COLORS ? `var(--chart-${index + 1})` : REST));
}

/** How many series have a color of their own. */
export const COLORED_SERIES = THEME_COLORS;
