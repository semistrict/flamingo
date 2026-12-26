import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Metafile } from "esbuild";

/** The licenses of the third-party code in the npm package, for its THIRD_PARTY_NOTICES.txt. */

interface Notice {
  /** Name and version. */
  of: string;
  text: string;
}

/** Packages that name their license without including its text. */
function unshippedLicense(name: string): string | undefined {
  if (name === "@cloudflare/puppeteer") {
    return "Copyright 2017 Google Inc.\n\nLicensed under the Apache License, Version 2.0: https://www.apache.org/licenses/LICENSE-2.0\n";
  }
  return undefined;
}

function npmNotice(root: string): Notice {
  const { name, version, license } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, string>;
  const file = readdirSync(root).find((entry) => /^licen[cs]e(\.(md|txt))?$/i.test(entry));
  const text = file ? readFileSync(join(root, file), "utf8") : unshippedLicense(name!);
  if (!text) throw new Error(`Missing license for ${name} (${license})`);
  return { of: `${name} ${version}`, text };
}

function bundledPackages({ inputs }: Metafile): string[] {
  return Object.keys(inputs).flatMap((input) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(input)?.[0] ?? []);
}

/** React, which `packages/react` builds its files with, and which only React's DOM renderer needs a scheduler for. */
function reactPackages(): string[] {
  const own = (name: string) => realpathSync(join("../react/node_modules", name));
  const dom = own("react-dom");
  return [own("react"), dom, realpathSync(join(dirname(dom), "scheduler"))];
}

/** Of the CLI bundled as `metafile` says, and the React it serves. */
export function thirdPartyNotices(metafile: Metafile): string {
  const packages = new Set([...bundledPackages(metafile), ...reactPackages()]);
  const byText = new Map<string, string[]>();
  for (const { of, text } of [...packages].map(npmNotice)) {
    byText.set(text.trim(), [...(byText.get(text.trim()) ?? []), of]);
  }
  const own = [...byText].map(([text, names]) => `${[...new Set(names)].sort().join(", ")}\n\n${text}`).sort();
  // What `flamingo/react` is made of, as its own build lists it.
  const kit = "../react/dist-package/THIRD_PARTY_NOTICES.txt";
  if (!existsSync(kit)) throw new Error(`${kit} is missing: build packages/react first`);
  return `${[...own, readFileSync(kit, "utf8").trim()].join("\n\n")}\n`;
}
