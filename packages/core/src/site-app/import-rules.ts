import type { ModuleImport } from "@flamingo/protocol";
import { directoryOf, isModule, joinPath, projectPath, relativeSpecifier, stemOf } from "./paths.ts";
import { SITE_PACKAGES, isSitePackage, sitePackageInstead } from "./site-packages.ts";

const EJECT_HINT = `Built in are ${SITE_PACKAGES.map((name) => `'${name}'`).join(", ")} and 'flamingo/icons/<name>'. Run 'npx @semistrict/flamingo eject' to use npm packages.`;

/** Why an import is refused, and what to write instead. */
export interface Refusal {
  message: string;
  hint: string;
}

/** The site an import is in. */
export interface ImportContext {
  /** The importing file, within the site. */
  importer: string;
  /** Every file of the site. */
  paths: ReadonlySet<string>;
  /** The site's directory in the project; empty when it is the project's root. */
  dir: string;
}

/** Why the app cannot have this import, or null when it can. */
export function refuseImport(imported: ModuleImport, context: ImportContext): Refusal | null {
  const { specifier, resolved } = imported;
  if (resolved !== null) return refuseFile(imported, resolved);
  if (isSitePackage(specifier)) return null;
  if (/^\.\.?(?:\/|$)/.test(specifier)) return refuseRelative(specifier, context);
  if (specifier.startsWith("/") && !specifier.startsWith("//")) return refuseAbsolute(specifier, context);
  return refusePackage(specifier);
}

function refuseFile({ specifier, kind }: ModuleImport, resolved: string): Refusal | null {
  if (kind === "css" || kind === "asset") return null;
  if (resolved.endsWith(".d.ts")) {
    return { message: `'${specifier}' holds only types.`, hint: "Write 'import type' or 'export type'." };
  }
  if (isModule(resolved)) return null;
  if (resolved.endsWith(".md")) {
    return {
      message: `'${specifier}' is plain Markdown, which cannot be imported.`,
      hint: `Rename it to ${resolved.slice(resolved.lastIndexOf("/") + 1)}x and import that: its default export is a component that shows the text.`,
    };
  }
  return {
    message: `'${specifier}' is not a kind of file that can be imported.`,
    hint: "Modules, stylesheets, images, fonts, audio and video can. Put other data in a .js file that exports it.",
  };
}

function refuseRelative(specifier: string, { importer, paths, dir }: ImportContext): Refusal {
  const query = specifier.indexOf("?");
  if (query !== -1) {
    return {
      message: `This site cannot import '${specifier}': '${specifier.slice(query)}' needs a build step.`,
      hint: `Write '${specifier.slice(0, query)}': an image or another asset gives its URL. Or run 'npx @semistrict/flamingo eject'.`,
    };
  }

  const target = joinPath(directoryOf(importer), specifier);
  if (target === null) {
    const inProject = joinPath(projectPath(dir, directoryOf(importer)), specifier);
    if (inProject?.startsWith("bindings/")) {
      return {
        message: `'${specifier}' is a binding, which runs on the server, so a page cannot import it.`,
        hint: "Call it through useEnv() from 'flamingo/react'. 'import type' is fine, for its types.",
      };
    }
    return {
      message: `'${specifier}' is outside ${dir ? `${dir}/` : "the project"}, and a page can only load the files in there.`,
      hint: "Move the file there and import it from its new place.",
    };
  }

  const similar = [...paths].find((path) => isModule(path) && stemOf(path).toLowerCase() === stemOf(target).toLowerCase());
  return {
    message: `There is no file '${projectPath(dir, target)}'.`,
    hint: similar
      ? `There is ${projectPath(dir, similar)}: write '${relativeSpecifier(importer, similar)}'. Upper and lower case must match.`
      : "Check the name, or add the file.",
  };
}

function refuseAbsolute(specifier: string, { importer, paths }: ImportContext): Refusal {
  const message = `This site cannot import '${specifier}'.`;
  if (specifier.startsWith("/__flamingo/client.js")) return { message, hint: "Use useSite() from 'flamingo/react': it has db and site." };
  if (specifier.startsWith("/__flamingo/")) return { message, hint: "Use the hooks and components of 'flamingo/react'." };
  if (specifier.startsWith("/npm/")) return { message, hint: EJECT_HINT };
  const target = specifier.slice(1);
  return {
    message,
    hint: `Import the site's files by relative path${paths.has(target) ? `: '${relativeSpecifier(importer, target)}'` : ", such as './row.jsx'"}.`,
  };
}

function refusePackage(specifier: string): Refusal {
  const message = `This site cannot import '${specifier}'.`;
  const instead = sitePackageInstead(specifier);
  if (instead) return { message, hint: instead };
  if (specifier.startsWith("react-dom/client")) {
    return { message, hint: "Flamingo renders the app: export its component as the default export of app.jsx or app.tsx." };
  }
  if (specifier.startsWith("react/jsx-")) return { message, hint: "Write JSX and remove this import: compiling adds what JSX needs." };
  if (specifier === "@flamingo/client" || specifier === "@semistrict/flamingo-client" || specifier === "@semistrict/flamingo" || specifier === "flamingo") {
    return { message, hint: "Use useSite() from 'flamingo/react': it has db and site." };
  }
  if (/^(?:[@~]\/|#)/.test(specifier)) return { message, hint: "Import the site's files by relative path, such as './row.jsx'." };
  if (specifier.startsWith("node:")) return { message, hint: "Pages run in the browser, which has no Node.js modules." };
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(specifier)) {
    return { message: `${message} Pages cannot load code from other places.`, hint: EJECT_HINT };
  }
  return { message, hint: EJECT_HINT };
}
