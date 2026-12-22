import { readFileSync, readdirSync } from "node:fs";
import {
  FLAMINGO_DEFAULT_DARK_COLORS,
  FLAMINGO_DEFAULT_LIGHT_COLORS,
  THEME_COLOR_TOKENS,
  type ThemeColorKey,
  type ThemeColorOverrides,
} from "@flamingo/protocol";
import { expect, test } from "@playwright/test";

/**
 * The UI kit's mixes of theme colors, computed by Chromium, whose rules for colors without a hue
 * are what this is about: two neutrals with a slight tint mixed `in oklch` give a color with
 * strength but no hue, painted pink.
 */
const BROWSER_SOURCES = new URL("../../../apps/cloudflare/src/browser/", import.meta.url);
const KIT_SOURCES = ["ui-kit.css", ...readdirSync(new URL("ui-kit/", BROWSER_SOURCES)).map((file) => `ui-kit/${file}`)];
const COLOR_MIX = /color-mix\((?:[^()]|\([^()]*\))*\)/g;

const kitMixes = [
  ...new Set(KIT_SOURCES.flatMap((file) => readFileSync(new URL(file, BROWSER_SOURCES), "utf8").match(COLOR_MIX) ?? [])),
];

/** `oklch(0.96 0.013 none)`. Black and white have no hue to lose: their chroma is 0, give or take rounding. */
const hasStrengthWithoutHue = (color: string) => Number(/^oklch\(\S+ (\S+) none/.exec(color)?.[1] ?? 0) > 0.001;

const TINTED_THEMES: Record<string, ThemeColorOverrides> = {
  "a cream light theme": {
    ...FLAMINGO_DEFAULT_LIGHT_COLORS,
    background: "#f3f0e6",
    foreground: "#2b2820",
    card: "#fbf9f2",
    popover: "#fbf9f2",
    secondary: "#ebe7da",
    muted: "#ebe7da",
    accent: "#e6e1d1",
    border: "#dcd6c4",
    input: "#d2cbb6",
  },
  "a warm dark theme": {
    ...FLAMINGO_DEFAULT_DARK_COLORS,
    background: "#1c1a16",
    foreground: "#efeadd",
    card: "#24211c",
    popover: "#28251f",
    secondary: "#322e26",
    muted: "#2d2a23",
    accent: "#38332a",
    border: "#403b31",
    input: "#4a4438",
  },
};

for (const [name, colors] of Object.entries(TINTED_THEMES)) {
  test(`the UI kit keeps the tint of ${name}`, async ({ page }) => {
    expect(kitMixes).toContain("color-mix(in oklab, var(--background) 82%, var(--card))");
    const variables = Object.entries(colors).map(([key, value]) => [THEME_COLOR_TOKENS[key as ThemeColorKey], value] as const);

    const computed = await page.evaluate(
      ({ variables, mixes }) => {
        for (const [variable, value] of variables) document.documentElement.style.setProperty(variable, value);
        return mixes.map((mix) => {
          document.body.style.backgroundColor = "";
          document.body.style.backgroundColor = mix;
          return { mix, color: getComputedStyle(document.body).backgroundColor };
        });
      },
      { variables, mixes: kitMixes },
    );

    expect(computed.filter(({ color }) => !/^okl(ch|ab)\(/.test(color)), "every mix is a color").toEqual([]);
    expect(computed.filter(({ color }) => hasStrengthWithoutHue(color)), "no strength without a hue").toEqual([]);
  });
}
