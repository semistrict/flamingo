import { nodeSiteCompiler } from "@flamingo/code-compiler/node";
import type { SiteCompiler } from "@flamingo/core";
import type { CompiledSite, CompiledSiteModule } from "@flamingo/protocol";

interface Compiled {
  source: string;
  module: CompiledSiteModule | undefined;
  errors: CompiledSite["errors"];
}

/**
 * The compiler, which compiles a module again only when its text has changed, or which files the
 * site has: its imports are written into the output as the files they name.
 */
export function rememberingCompiler(compiler: Pick<ReturnType<typeof nodeSiteCompiler>, "compileSite"> = nodeSiteCompiler()): SiteCompiler {
  let sitePaths = "";
  const compiled = new Map<string, Compiled>();
  return {
    compileSite(files, allPaths) {
      const paths = JSON.stringify(allPaths.toSorted());
      if (paths !== sitePaths) compiled.clear();
      sitePaths = paths;

      const changed = files.filter(({ path, source }) => compiled.get(path)?.source !== source);
      if (changed.length > 0) {
        const { modules, errors } = compiler.compileSite(changed, allPaths);
        for (const { path, source } of changed) {
          compiled.set(path, {
            source,
            module: modules.find((module) => module.path === path),
            errors: errors.filter((error) => error.path === path),
          });
        }
      }
      const results = files.map(({ path }) => compiled.get(path)!);
      return { modules: results.flatMap(({ module }) => module ?? []), errors: results.flatMap(({ errors }) => errors) };
    },
  };
}
