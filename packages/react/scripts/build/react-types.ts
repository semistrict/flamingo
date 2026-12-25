import { cpSync, mkdirSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

/** The types of React beside those of `flamingo/react`, for the editor of a project without packages. */
export function copyReactTypes(outdir: string): void {
  const react = dirname(require.resolve("@types/react/package.json"));
  copyTypes(react, join(outdir, "react"));
  copyTypes(dirname(require.resolve("@types/react-dom/package.json")), join(outdir, "react-dom"));
  copyTypes(dirname(createRequire(join(react, "package.json")).resolve("csstype/package.json")), join(outdir, "csstype"));
}

/** Not those for servers, for versions of React to come, or for old TypeScript. */
const LEFT_OUT = /^(server|static|canary|experimental|test-utils)\b/;

function copyTypes(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const file of readdirSync(from)) {
    if ((file.endsWith(".d.ts") && !LEFT_OUT.test(file)) || file === "LICENSE") cpSync(join(from, file), join(to, file));
  }
}
