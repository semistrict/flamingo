import { directoryOf, isAsset, isModule, joinPath, projectPath, relativeSpecifier, stemOf } from "./paths.ts";
import { SITE_PACKAGES, sitePackageInstead } from "./site-packages.ts";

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

/** Why the app cannot have an import that leads to none of Flamingo's packages and to no file of the site. */
export function refuseImport(specifier: string, context: ImportContext): Refusal {
  if (/^\.\.?(?:\/|$)/.test(specifier)) return refuseRelative(specifier, context);
  if (specifier.startsWith("/") && !specifier.startsWith("//")) return refuseAbsolute(specifier, context);
  return refusePackage(specifier);
}

/** Why the app cannot import `file`, which the site has, as `specifier`; null when it can. */
export function refuseFile(specifier: string, file: string): Refusal | null {
  if (file.endsWith(".d.ts")) {
    return { message: `'${specifier}' holds only types.`, hint: "Write 'import type' or 'export type'." };
  }
  // With `?raw` and the like, any file can be: its text, or its address.
  if (specifier.includes("?") || isModule(file) || isAsset(file) || /\.(?:css|json)$/.test(file)) return null;
  if (file.endsWith(".md")) {
    return {
      message: `'${specifier}' is plain Markdown, which cannot be imported.`,
      hint: `Rename it to ${file.slice(file.lastIndexOf("/") + 1)}x and import that: its default export is a component that shows the text.`,
    };
  }
  return {
    message: `'${specifier}' is not a kind of file that can be imported.`,
    hint: `Write '${specifier}?raw' for its text, or '${specifier}?url' for its address.`,
  };
}

function refuseRelative(specifier: string, { importer, paths, dir }: ImportContext): Refusal {
  const file = specifier.split("?")[0]!;
  const target = joinPath(directoryOf(importer), file);
  if (target === null) {
    const inProject = joinPath(projectPath(dir, directoryOf(importer)), file);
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
