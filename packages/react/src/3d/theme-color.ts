import { useSyncExternalStore } from "react";

/**
 * One of the theme's colors for a material, which knows no CSS: `<meshStandardMaterial color={useThemeColor("--chart-1")} />`.
 * It changes with light and dark.
 */
export function useThemeColor(variable: `--${string}`): string {
  return useSyncExternalStore(onThemeChange, () => hexOf(getComputedStyle(document.documentElement).getPropertyValue(variable)));
}

function onThemeChange(listener: () => void): () => void {
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const root = new MutationObserver(listener);
  dark.addEventListener("change", listener);
  root.observe(document.documentElement, { attributes: true });
  return () => {
    dark.removeEventListener("change", listener);
    root.disconnect();
  };
}

let paint: CanvasRenderingContext2D | null | undefined;
const known = new Map<string, string>();

/** Any color of CSS as `#rrggbb`, which is what it is on the screen. */
function hexOf(color: string): string {
  const text = color.trim();
  let hex = known.get(text);
  if (hex === undefined) {
    paint ??= Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
    if (!paint || !text) return "#808080";
    paint.fillStyle = text;
    paint.fillRect(0, 0, 1, 1);
    const [red, green, blue] = paint.getImageData(0, 0, 1, 1).data;
    hex = `#${[red!, green!, blue!].map((part) => part.toString(16).padStart(2, "0")).join("")}`;
    known.set(text, hex);
  }
  return hex;
}
