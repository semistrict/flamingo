import type { Metafile } from "esbuild";
import { basename } from "node:path";
import { REACT_SPECIFIERS, type Mode } from "./esbuild-options.ts";
import { entryName } from "./react.ts";

/** `dist-react/manifest.json`: which of the files beside it a page needs. */
export type RuntimeManifest = Record<
  Mode,
  {
    /** For the page's import map: `{ "react": "react-3NZ5U2VF.js", … }`. */
    imports: Record<string, string>;
    /** Every file that is loaded before the app shows, to be asked for at once. */
    preload: string[];
  }
>;

export function manifestOf(react: Metafile, kit: Metafile): RuntimeManifest[Mode] {
  const imports: Record<string, string> = Object.fromEntries(REACT_SPECIFIERS.map((name) => [name, entryOutput(react, entryName(name))]));
  imports["flamingo/react"] = entryOutput(kit, "flamingo-react");
  const outputs = { ...byFile(react), ...byFile(kit) };
  return { imports, preload: loadedWith(Object.values(imports), outputs) };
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
