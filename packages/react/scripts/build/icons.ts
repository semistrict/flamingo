import { build, type Metafile } from "esbuild";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { moduleOptions } from "./esbuild-options.ts";
import { entryOutput } from "./manifest.ts";

const SHAPES = join(dirname(createRequire(import.meta.url).resolve("lucide-react/package.json")), "dist/esm/icons");

/** The names of lucide's icons, former ones too: each is a file of the package. */
export function iconNames(): string[] {
  return readdirSync(SHAPES)
    .filter((file) => file.endsWith(".mjs") && file !== "index.mjs")
    .map((file) => file.slice(0, -".mjs".length))
    .sort();
}

export interface BuiltIcons {
  /** The directory with a file for each icon, `rocket.js`. */
  dir: string;
  /** What every one of them imports. */
  shared: string;
  metafile: Metafile;
}

/** `flamingo/icons/<name>`: a small file for each, so that a page loads the few it shows. The same for both builds. */
export async function buildIcons(outdir: string): Promise<BuiltIcons> {
  const { metafile } = await build({ ...moduleOptions("production", outdir), entryPoints: { "create-icon": "src/icons/create-icon.ts" }, external: ["react"] });
  const shared = entryOutput(metafile, "create-icon");
  const files = (await iconShapes()).map(([name, shape]) => [name, `import{createIcon}from"../${shared}";export default createIcon(${JSON.stringify(name)},${JSON.stringify(shape)});\n`] as const);

  const hash = createHash("sha256").update(files.map(([, source]) => source).join("")).digest("hex").slice(0, 8).toUpperCase();
  const dir = `icons-${hash}`;
  mkdirSync(join(outdir, dir), { recursive: true });
  for (const [name, source] of files) writeFileSync(join(outdir, dir, `${name}.js`), source);
  return { dir, shared, metafile };
}

type Shape = [tag: string, attributes: Record<string, string>][];

/** The shape of every icon. A former name's file exports only the icon itself, that of its present name. */
async function iconShapes(): Promise<[name: string, shape: Shape][]> {
  const icons = await Promise.all(
    iconNames().map(async (name) => {
      const module = (await import(pathToFileURL(join(SHAPES, `${name}.mjs`)).href)) as { default: object; __iconData?: { node: Shape } };
      return { name, icon: module.default, node: module.__iconData?.node };
    }),
  );
  const nodeOf = new Map(icons.flatMap(({ icon, node }) => (node ? [[icon, node] as const] : [])));
  return icons.map(({ name, icon }) => {
    const node = nodeOf.get(icon);
    if (!node) throw new Error(`lucide-react has no shape for ${name}`);
    return [name, node.map(([tag, { key: _key, ...attributes }]) => [tag, attributes])];
  });
}
