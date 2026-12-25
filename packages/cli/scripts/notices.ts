import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Metafile } from "esbuild";

/** The licenses of the third-party code in the npm package, for its THIRD_PARTY_NOTICES.txt. */

interface Notice {
  /** Name and version. */
  of: string;
  text: string;
}

const mit = (...copyright: string[]) => `MIT License

${copyright.join("\n")}

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
`;
const OXC = mit("Copyright (c) 2024-present VoidZero Inc. & Contributors", "Copyright (c) 2023 Boshen");
/** `github.com/bruits/satteri`. */
const SATTERI = mit("Copyright (c) 2026 Bruits");
/** `github.com/Nugine/simd`. */
const NUGINE_SIMD = mit("Copyright (c) 2021 Nugine");
/** `github.com/Canop/lazy-regex`, whose other crate includes it. */
const LAZY_REGEX = mit("Copyright (c) 2018 Canop");

/** Packages and crates that name their license without including its text. */
function unshippedLicense(name: string): string | undefined {
  if (name === "@cloudflare/puppeteer") {
    return "Copyright 2017 Google Inc.\n\nLicensed under the Apache License, Version 2.0: https://www.apache.org/licenses/LICENSE-2.0\n";
  }
  if (/^oxc[_-]/.test(name)) return OXC;
  if (/^satteri-/.test(name)) return SATTERI;
  if (name === "lazy-regex-proc_macros") return LAZY_REGEX;
  return ["base64-simd", "vsimd"].includes(name) ? NUGINE_SIMD : undefined;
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

/** The Rust crates in the compiler's wasm, and those that only helped to build it. */
function crateNotices(): Notice[] {
  const args = ["metadata", "--format-version", "1", "--locked", "--filter-platform", "wasm32-unknown-unknown"];
  const output = execFileSync("cargo", args, { cwd: "../code-compiler", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "inherit"] });
  const { packages } = JSON.parse(output.toString("utf8")) as {
    packages: { name: string; version: string; license: string | null; source: string | null; manifest_path: string }[];
  };
  return packages
    .filter(({ source }) => source !== null)
    .map(({ name, version, license, manifest_path }) => {
      const root = dirname(manifest_path);
      const files = readdirSync(root).filter((entry) => /^licen[cs]e/i.test(entry));
      // Where there is a choice of licenses, MIT is the one taken; data from Unicode has its own beside it.
      const taken = files.filter((file) => /mit|unicode/i.test(file));
      const texts = (taken.length > 0 ? taken : files.filter((file) => !/gpl/i.test(file))).map((file) => readFileSync(join(root, file), "utf8"));
      const text = texts.length > 0 ? texts.join("\n\n") : unshippedLicense(name);
      if (!text) throw new Error(`Missing license for the crate ${name} (${license})`);
      return { of: `${name} ${version}`, text };
    });
}

/** Of the CLI bundled as `metafile` says, the React it serves, and its compiler. */
export function thirdPartyNotices(metafile: Metafile): string {
  const packages = new Set([...bundledPackages(metafile), ...reactPackages()]);
  const byText = new Map<string, string[]>();
  for (const { of, text } of [...[...packages].map(npmNotice), ...crateNotices()]) {
    byText.set(text.trim(), [...(byText.get(text.trim()) ?? []), of]);
  }
  const own = [...byText].map(([text, names]) => `${[...new Set(names)].sort().join(", ")}\n\n${text}`).sort();
  // What `flamingo/react` is made of, as its own build lists it.
  const kit = "../react/dist-package/THIRD_PARTY_NOTICES.txt";
  if (!existsSync(kit)) throw new Error(`${kit} is missing: build packages/react first`);
  return `${[...own, readFileSync(kit, "utf8").trim()].join("\n\n")}\n`;
}
