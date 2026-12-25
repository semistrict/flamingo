import type { CompiledSiteModule, ModuleImport, SiteAppPackages } from "@flamingo/protocol";
import { isAlwaysLoaded } from "./site-packages.ts";
import { isModule } from "./paths.ts";

/** What an app's entry reaches through imports. */
export interface AppGraph {
  /** Modules that load with the page, the entry first, then in the order imports name them. */
  modules: string[];
  /** Modules that load later, through `import()`. */
  later: string[];
  /** Stylesheets, in import order. Those of later modules come last: the page links them too. */
  styles: string[];
}

/**
 * Follows imports from `entry` through `modules`. A module that is not among them is in the graph,
 * but its own imports are not known.
 */
export function followImports(entry: string, modules: ReadonlyMap<string, CompiledSiteModule>): AppGraph {
  const seen = new Set<string>();
  const styles = new Set<string>();
  const dynamic: string[] = [];

  /** Every module that loads with `start`. */
  const loadedWith = (start: string): string[] => {
    const loaded: string[] = [];
    // The next import to follow is the last: a stack, so that no chain of imports is too long.
    const next: Pick<ModuleImport, "kind" | "resolved">[] = [{ kind: "static", resolved: start }];
    for (let imported = next.pop(); imported; imported = next.pop()) {
      const { kind, resolved } = imported;
      if (resolved === null) continue;
      if (kind === "css") styles.add(resolved);
      if (kind === "dynamic") dynamic.push(resolved);
      if (kind !== "static" || !isModule(resolved) || seen.has(resolved)) continue;
      seen.add(resolved);
      loaded.push(resolved);
      next.push(...(modules.get(resolved)?.imports ?? []).toReversed());
    }
    return loaded;
  };

  const withPage = loadedWith(entry);
  const later: string[] = [];
  // `dynamic` grows while later modules are followed.
  for (const path of dynamic) later.push(...loadedWith(path));
  return { modules: withPage, later, styles: [...styles] };
}

/** What the modules of `graph` import of Flamingo's packages, besides those every page has. */
export function importedPackages(graph: AppGraph, modules: ReadonlyMap<string, CompiledSiteModule>): SiteAppPackages | undefined {
  const page = new Set<string>();
  const later = new Set<string>();
  const collect = (paths: readonly string[], whenLoaded: Set<string>) => {
    for (const { specifier, kind, resolved } of paths.flatMap((path) => modules.get(path)?.imports ?? [])) {
      if (resolved !== null || isAlwaysLoaded(specifier)) continue;
      (kind === "dynamic" ? later : whenLoaded).add(specifier);
    }
  };
  collect(graph.modules, page);
  collect(graph.later, later);
  if (page.size + later.size === 0) return undefined;
  return { page: [...page], later: [...later].filter((specifier) => !page.has(specifier)) };
}
