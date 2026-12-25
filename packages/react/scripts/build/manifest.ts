import type { Metafile } from "esbuild";
import { basename } from "node:path";
import { entryName, KIT_SPECIFIERS } from "./entries.ts";
import { REACT_SPECIFIERS, type Mode } from "./esbuild-options.ts";

/** `dist-react/manifest.json`: which of the files beside it a page needs. */
export type RuntimeManifest = Record<Mode, ModeManifest>;

export interface ModeManifest {
  /** What every page has in its import map: `{ "react": "react-3NZ5U2VF.js", …, "flamingo/react": … }`. */
  imports: Record<string, string>;
  /** Every file that is loaded before the app shows, to be asked for at once. */
  preload: string[];
  /** By specifier, what only the pages have whose app imports it. */
  packages: Record<string, PackageFiles>;
  /** `flamingo/icons/<name>` is the file `<name>.js` in `dir`. */
  icons: { dir: string; preload: string[] };
}

export interface PackageFiles {
  file: string;
  /** The files it loads that no page has already, itself first. */
  preload: string[];
}

export function manifestOf(react: Metafile, kit: Metafile, icons: { dir: string; shared: string }): ModeManifest {
  const outputs = { ...byFile(react), ...byFile(kit) };
  const [core, ...others] = KIT_SPECIFIERS;
  const imports: Record<string, string> = Object.fromEntries(REACT_SPECIFIERS.map((name) => [name, entryOutput(react, entryName(name))]));
  imports[core!] = entryOutput(kit, entryName(core!));
  const preload = loadedWith(Object.values(imports), outputs);

  const packages = others.map((specifier): [string, PackageFiles] => {
    const file = entryOutput(kit, entryName(specifier));
    return [specifier, { file, preload: loadedWith([file], outputs).filter((loaded) => !preload.includes(loaded)) }];
  });
  return { imports, preload, packages: Object.fromEntries(packages), icons: { dir: icons.dir, preload: [icons.shared] } };
}

type Outputs = Metafile["outputs"];

const byFile = (metafile: Metafile): Outputs => Object.fromEntries(Object.entries(metafile.outputs).map(([path, output]) => [basename(path), output]));

/** The file that was made of the entry called `name`. */
export function entryOutput(metafile: Metafile, name: string): string {
  const file = Object.entries(byFile(metafile)).find(([file, { entryPoint }]) => entryPoint && file.replace(/-[^-]+\.js$/, "") === name)?.[0];
  if (!file) throw new Error(`The build made no file for ${name}`);
  return file;
}

/** `files`, and all they import, but not what they load later with `import()`. */
function loadedWith(files: readonly string[], outputs: Outputs): string[] {
  const loaded = new Set<string>();
  const visit = (file: string) => {
    if (loaded.has(file)) return;
    loaded.add(file);
    for (const { path, kind, external } of outputs[file]?.imports ?? []) {
      if (kind === "import-statement" && !external) visit(basename(path));
    }
  };
  files.forEach(visit);
  return [...loaded];
}
