import { isIgnoredSiteFile } from "@flamingo/protocol";
import { isAsset, isImportOfProject, isModule, projectPath, specifierOf, stemOf, targetOf } from "./paths.ts";
import { SITE_PACKAGES, sitePackageInstead } from "./site-packages.ts";

const EJECT_HINT = `Built in are ${SITE_PACKAGES.map((name) => `'${name}'`).join(", ")} and 'flamingo/icons/<name>'. Run 'npx @semistrict/flamingo eject' to use npm packages.`;

/** Why an import is refused, and what to write instead. */
export interface Refusal {
  message: string;
  hint: string;
}

/** The project an import is in. All paths are from its root. */
export interface ImportContext {
  /** The importing file. */
  importer: string;
  /** Every file the app can import. */
  files: ReadonlySet<string>;
  /** The site's directory; empty when it is the project's root. */
  dir: string;
}

/** Why the app cannot have an import that leads to none of Flamingo's packages and to no file it can import. */
export function refuseImport(specifier: string, context: ImportContext): Refusal {
  if (isImportOfProject(specifier)) return refuseFileOfProject(specifier, context);
  if (specifier.startsWith("/") && !specifier.startsWith("//")) return refuseAbsolute(specifier, context);
  return refusePackage(specifier);
}

/** Why the app cannot import `file`, which the project has, as `specifier`; null when it can. */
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

function refuseFileOfProject(specifier: string, { importer, files }: ImportContext): Refusal {
  const target = targetOf(specifier, importer);
  if (target === null) {
    return {
      message: `'${specifier}' is outside the project, and a page can only load the files in there.`,
      hint: "Move the file into the project, for example to components/, and import it as '@/components/<name>'.",
    };
  }
  if (target.startsWith("bindings/")) {
    return {
      message: `'${specifier}' is a binding, which runs on the server, so a page cannot import it.`,
      hint: "Call it through useEnv() from 'flamingo/react'. 'import type' is fine, for its types.",
    };
  }
  if (isIgnoredSiteFile(target, [], { isProjectDir: true })) {
    return {
      message: `'${specifier}' is for the project alone, and what a page imports is there for all who open it to read.`,
      hint: "Put what the page needs into a file of its own, for example in lib/, and import that.",
    };
  }
  const similar = [...files].find((path) => isModule(path) && stemOf(path).toLowerCase() === stemOf(target).toLowerCase());
  return {
    message: `There is no file '${target}'.`,
    hint: similar
      ? `There is ${similar}: write '${specifierOf(similar, importer)}'. Upper and lower case must match.`
      : "Check the name, or add the file.",
  };
}

function refuseAbsolute(specifier: string, { importer, files, dir }: ImportContext): Refusal {
  const message = `This site cannot import '${specifier}'.`;
  if (specifier.startsWith("/__flamingo/client.js")) return { message, hint: "Use useSite() from 'flamingo/react': it has db and site." };
  if (specifier.startsWith("/__flamingo/")) return { message, hint: "Use the hooks and components of 'flamingo/react'." };
  if (specifier.startsWith("/npm/")) return { message, hint: EJECT_HINT };
  const path = specifier.slice(1);
  const found = [projectPath(dir, path), path].find((candidate) => files.has(candidate));
  return { message, hint: `Write '${found ? specifierOf(found, importer) : `@${specifier}`}': '@/' is the project's root.` };
}

function refusePackage(specifier: string): Refusal {
  const message = `This site cannot import '${specifier}'.`;
  const instead = sitePackageInstead(specifier);
  if (instead) return { message, hint: instead };
  if (specifier.startsWith("react-dom/client")) {
    return { message, hint: "Flamingo renders the pages: it needs no createRoot()." };
  }
  if (specifier === "@flamingo/client" || specifier === "@semistrict/flamingo-client" || specifier === "@semistrict/flamingo" || specifier === "flamingo") {
    return { message, hint: "Use useSite() from 'flamingo/react': it has db and site." };
  }
  if (/^(?:~\/|#)/.test(specifier)) return { message, hint: "For the project's root, write '@/', as in '@/components/row.jsx'." };
  if (specifier.startsWith("node:")) return { message, hint: "Pages run in the browser, which has no Node.js modules." };
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(specifier)) {
    return { message: `${message} Pages cannot load code from other places.`, hint: EJECT_HINT };
  }
  return { message, hint: EJECT_HINT };
}
