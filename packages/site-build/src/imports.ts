import { relative, sep } from "node:path";
import { isSitePackage, projectPath, refuseFile, refuseImport } from "@flamingo/core";
import type { SiteError } from "@flamingo/protocol";
import type { Plugin } from "vite";
import { placeOfImport } from "./errors.ts";

export interface SiteImportsInput {
  site: string;
  dir: string;
  paths: ReadonlySet<string>;
  /** Files and directories of the build itself, which may import what it likes. */
  own: readonly string[];
}

/**
 * Says of each import whether the site can have it. Flamingo's packages stay imports, which the page
 * resolves. All others that lead out of the site are collected in `errors`, for people to see at once.
 */
export function siteImports({ site, dir, paths, own }: SiteImportsInput): { plugin: Plugin; errors: SiteError[] } {
  const errors: SiteError[] = [];
  const isOwn = (file: string) => own.some((path) => file === path || file.startsWith(path + sep));
  const within = (file: string) => relative(site, file).split(sep).join("/");
  const plugin: Plugin = {
    name: "flamingo:site-imports",
    enforce: "pre",
    resolveId: {
      // Before the project's own plugins, which answer for some of what a site is refused.
      order: "pre",
      async handler(specifier, importer) {
        if (isSitePackage(specifier)) return { id: specifier, external: true };
        const from = importer?.split("?")[0];
        // The build's own modules, and those that plugins make up, may have what they ask for.
        if (!from?.startsWith(site + sep) || isOwn(from) || specifier.startsWith("\0")) return null;
        // How plugins have a file import another part of itself.
        if (specifier.startsWith(site + sep)) return null;

        const found = /^\.\.?(?:\/|$)/.test(specifier) ? await this.resolve(specifier, importer, { skipSelf: true }) : null;
        const file = found?.id.split("?")[0];
        if (file && (isOwn(file) || file.startsWith("\0"))) return found;
        // By the names the site has: some file systems find `Row.jsx` as `row.jsx` too, and others do not.
        const inSite = file?.startsWith(site + sep) ? within(file) : null;
        const isFile = inSite !== null && paths.has(inSite);
        const refusal = isFile ? refuseFile(specifier, inSite) : refuseImport(specifier, { importer: within(from), paths, dir });
        if (!refusal) return found;
        const place = await placeOfImport(from, specifier);
        // Not written there: a plugin has added it, and knows where it is.
        if (!place) return null;
        errors.push({ path: projectPath(dir, within(from)), ...place, ...refusal });
        return { id: specifier, external: true };
      },
    },
  };
  return { plugin, errors };
}
