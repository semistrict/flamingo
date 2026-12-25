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
 * The mixes of theme colors in the UI kit and in the themes themselves, computed by Chromium. Why they
 * are all `in oklab` is at the top of `ui-kit.css`.
 */
const BROWSER_SOURCES = new URL("../../../apps/cloudflare/src/browser/", import.meta.url);
const KIT_SOURCES = ["ui-kit.css", ...readdirSync(new URL("ui-kit/", BROWSER_SOURCES)).map((file) => `ui-kit/${file}`)];
const COLOR_MIX = /color-mix\((?:[^()]|\([^()]*\))*\)/g;

/** The kit's own colors, such as an alert's, with the first that each is given. */
const OWN_COLOR = /(--fl-[a-z-]*color):\s*([^;]+);/g;

const mixesIn = (source: string) => source.match(COLOR_MIX) ?? [];
const kit = KIT_SOURCES.map((file) => readFileSync(new URL(file, BROWSER_SOURCES), "utf8")).join("\n");
const ownColors = new Map([...kit.matchAll(OWN_COLOR)].reverse().map(([, name, value]) => [name!, value!]));
const mixes = [
  ...new Set([
    ...mixesIn(kit),
    ...[FLAMINGO_DEFAULT_LIGHT_COLORS, FLAMINGO_DEFAULT_DARK_COLORS].flatMap((theme) => Object.values(theme).flatMap(mixesIn)),
  ]),
];

test("every mix of colors is in oklab", () => {
  expect(mixes).toContain("color-mix(in oklab, var(--background) 82%, var(--card))");
  expect(mixes.filter((mix) => !mix.startsWith("color-mix(in oklab,"))).toEqual([]);
});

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
  test(`every mix is a color in ${name}`, async ({ page }) => {
    const variables = [...Object.entries(colors).map(([key, value]) => [THEME_COLOR_TOKENS[key as ThemeColorKey], value] as const), ...ownColors];

    const computed = await page.evaluate(
      ({ variables, mixes }) => {
        for (const [variable, value] of variables) document.documentElement.style.setProperty(variable, value);
        return mixes.map((mix) => {
          document.body.style.backgroundColor = "";
          document.body.style.backgroundColor = mix;
          return { mix, color: getComputedStyle(document.body).backgroundColor };
        });
      },
      { variables, mixes },
    );

    expect(computed.filter(({ color }) => !/^oklab\([^)]*\)$/.test(color) || color.includes("none"))).toEqual([]);
  });
}
