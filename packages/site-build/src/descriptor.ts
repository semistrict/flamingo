import { isAlwaysLoaded } from "@flamingo/core";
import type { SiteAppDescriptor } from "@flamingo/protocol";
import type { Rolldown } from "vite";

type OutputFile = Rolldown.OutputChunk | Rolldown.OutputAsset;

/** What the page of an app has to load, of what Vite made of it. */
export function describeApp(output: readonly OutputFile[]): SiteAppDescriptor {
  const chunks = new Map(output.flatMap((file) => (file.type === "chunk" ? [[file.fileName, file] as const] : [])));
  const entry = [...chunks.values()].find((chunk) => chunk.isEntry)!;

  // A set goes on to what is added to it on the way.
  const withPage = new Set([entry.fileName]);
  for (const name of withPage) for (const imported of chunks.get(name)!.imports) if (chunks.has(imported)) withPage.add(imported);
  const styles = new Set([...withPage].flatMap((name) => [...(cssOf(chunks.get(name)!) ?? [])]));

  const page = new Set<string>();
  const later = new Set<string>();
  for (const [name, chunk] of chunks) {
    for (const imported of chunk.imports) if (!chunks.has(imported)) (withPage.has(name) ? page : later).add(imported);
    for (const imported of chunk.dynamicImports) if (!chunks.has(imported)) later.add(imported);
  }
  const packages = {
    page: [...page].filter((name) => !isAlwaysLoaded(name)),
    later: [...later].filter((name) => !isAlwaysLoaded(name) && !page.has(name)),
  };
  return {
    entry: entry.fileName,
    modules: [...withPage],
    styles: [...styles],
    ...(packages.page.length + packages.later.length > 0 ? { packages } : {}),
  };
}

/** The stylesheets Vite made of what a chunk's modules import. */
function cssOf(chunk: Rolldown.OutputChunk): Set<string> | undefined {
  return (chunk as Rolldown.OutputChunk & { viteMetadata?: { importedCss: Set<string> } }).viteMetadata?.importedCss;
}
