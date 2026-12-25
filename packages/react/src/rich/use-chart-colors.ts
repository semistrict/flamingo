import { useMemo, useSyncExternalStore } from "react";

export interface ChartColors {
  series: string[];
  /** What text on them can be: the theme's lightest and darkest, one of which reads well on each. */
  texts: string[];
}

const TOKENS = ["--background", "--foreground", "--chart-1", "--chart-2", "--chart-3", "--chart-4", "--chart-5", "--chart-6"];

/** The theme's colors for parts of a chart, as they are now. New ones when the theme changes. */
export function useChartColors(): ChartColors {
  const colors = useSyncExternalStore(subscribe, readColors);
  return useMemo(() => {
    const [background = "", foreground = "", ...series] = colors.split(";");
    return { series, texts: [background, foreground] };
  }, [colors]);
}

/** As one text, which stays equal while the colors do. */
function readColors(): string {
  const css = getComputedStyle(document.documentElement);
  return TOKENS.map((token) => css.getPropertyValue(token).trim()).join(";");
}

/** The viewer's choice of appearance is an attribute of the page, and "system" is the system's. */
function subscribe(listener: () => void): () => void {
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributes: true });
  const system = matchMedia("(prefers-color-scheme: dark)");
  system.addEventListener("change", listener);
  return () => {
    observer.disconnect();
    system.removeEventListener("change", listener);
  };
}
