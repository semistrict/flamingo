import { relative, sep } from "node:path";
import { isImportOfProject, isSitePackage, refuseFile, refuseImport, targetOf } from "@flamingo/core";
import type { SiteError } from "@flamingo/protocol";
import type { Plugin } from "vite";
import { placeOfImport } from "./errors.ts";

export interface SiteImportsInput {
  /** The directory of the project that is built, by where it really is. */
  project: string;
  /** The site's directory in it. */
  dir: string;
  /** Every file the app can import, by its path in the project. */
  files: ReadonlySet<string>;
  /** Files and directories of the build itself, which may import what they like. */
  own: readonly string[];
}

export interface SiteImports {
  plugin: Plugin;
  errors: SiteError[];
  /** Files outside the site that the app imports, or would if they were there, by their paths in the project. */
  beside: Set<string>;
}

/**
 * Says of each import whether the site can have it. Flamingo's packages stay imports, which the page
 * resolves. All others that lead to no file it can have are collected in `errors`, for people to see at once.
 */
export function siteImports({ project, dir, files, own }: SiteImportsInput): SiteImports {
  const errors: SiteError[] = [];
  const beside = new Set<string>();
  /** What was refused already: Vite asks again for what it finds behind '@'. */
  const refused = new Set<string>();
  const isOwn = (file: string) => own.some((path) => file === path || file.startsWith(path + sep));
  const isInProject = (file: string | undefined): file is string => file?.startsWith(project + sep) ?? false;
  const inProject = (file: string) => relative(project, file).split(sep).join("/");
  const noteUse = (path: string) => {
    if (dir !== "" && !path.startsWith(`${dir}/`)) beside.add(path);
  };
  const plugin: Plugin = {
    name: "flamingo:site-imports",
    enforce: "pre",
    resolveId: {
      // Before the project's own plugins, which answer for some of what a site is refused.
      order: "pre",
      async handler(id, importer) {
        if (isSitePackage(id)) return { id, external: true };
        const from = importer?.split("?")[0];
        // The build's own modules, and those that plugins make up, may have what they ask for.
        if (!isInProject(from) || isOwn(from) || id.startsWith("\0")) return null;
        // How plugins have a file import another part of itself.
        if (id.split("?")[0] === from) return null;
        // Vite has put the project's directory in place of '@' by now.
        const specifier = isInProject(id) ? `@/${inProject(id)}` : id;

        const found = isImportOfProject(specifier) ? await this.resolve(id, importer, { skipSelf: true }) : null;
        const file = found?.id.split("?")[0];
        if (file && (isOwn(file) || file.startsWith("\0"))) return found;
        // By the names the project has: some file systems find `Row.jsx` as `row.jsx` too, and others do not.
        const path = isInProject(file) ? inProject(file) : null;
        const refusal = path !== null && files.has(path) ? refuseFile(specifier, path) : refuseImport(specifier, { importer: inProject(from), files, dir });
        if (!refusal) {
          noteUse(path!);
          return found;
        }
        const place = await placeOfImport(from, specifier);
        // Not written there: a plugin has added it, and knows where it is.
        if (!place) return null;
        const asked = JSON.stringify([from, specifier]);
        if (!refused.has(asked)) errors.push({ path: inProject(from), ...place, ...refusal });
        refused.add(asked);
        const missing = isImportOfProject(specifier) ? targetOf(specifier, inProject(from)) : null;
        if (missing) noteUse(missing);
        return { id: specifier, external: true };
      },
    },
  };
  return { plugin, errors, beside };
}
