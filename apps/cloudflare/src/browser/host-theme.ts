import type { EmbedHostInfo } from "@flamingo/protocol";

/**
 * Gives a document the look of the app it is embedded in: its light or dark color scheme, and its
 * values for the theme's CSS variables. Returns the function that takes it all back.
 */
export function applyHostTheme(root: HTMLElement, { appearance, tokens }: EmbedHostInfo): () => void {
  const names = Object.keys(tokens).map((name) => `--${name}`);
  root.style.colorScheme = appearance;
  for (const [name, value] of Object.entries(tokens)) root.style.setProperty(`--${name}`, value);
  return () => {
    root.style.removeProperty("color-scheme");
    for (const name of names) root.style.removeProperty(name);
  };
}
