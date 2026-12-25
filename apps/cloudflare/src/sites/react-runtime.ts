import type { SiteAppPackages } from "@flamingo/protocol";
import MANIFEST from "../../dist-browser/react-manifest.json?raw";
import { SANDBOX_RESOURCE_HEADERS } from "./security.ts";

/** The files of built-in React (`packages/react`) that an app's page loads, by their URLs. */
export interface ReactRuntime {
  /** For the page's import map. */
  imports: Record<string, string>;
  /** Everything the page needs before the app shows. */
  preload: string[];
}

type RuntimeMode = "production" | "development";

/** What `packages/react/scripts/build/manifest.ts` writes, for one mode. */
interface ReactManifest extends ReactRuntime {
  packages: Record<string, { file: string; preload: string[] }>;
  icons: { dir: string; preload: string[] };
}

/**
 * Where the files are. They are static assets, which are served without running the Worker
 * (`scripts/react-runtime.ts` puts them there, and `public/_headers` has their headers); the
 * emulator serves them itself.
 */
const RUNTIME_PATH = "/__flamingo/react/";
const ICONS = "flamingo/icons/";

const manifests = JSON.parse(MANIFEST) as Record<RuntimeMode, ReactManifest>;

/**
 * What the page of an app loads that imports `packages`: React, `flamingo/react`, and of the rest
 * only those. In `development`, React says what an error is; in `production`, only its number.
 */
export function reactRuntime(mode: RuntimeMode, packages: SiteAppPackages = { page: [], later: [] }): ReactRuntime {
  const manifest = manifests[mode];
  const imports = { ...manifest.imports };
  const preload = new Set(manifest.preload);
  for (const specifier of [...packages.page, ...packages.later]) {
    const files = packageFiles(manifest, specifier);
    // One that this Flamingo does not have: the browser says which when it comes to the import.
    if (!files) continue;
    imports[specifier] = files.file;
    if (packages.page.includes(specifier)) for (const file of files.preload) preload.add(file);
  }
  return {
    imports: Object.fromEntries(Object.entries(imports).map(([specifier, file]) => [specifier, RUNTIME_PATH + file])),
    preload: [...preload].map((file) => RUNTIME_PATH + file),
  };
}

function packageFiles({ packages, icons }: ReactManifest, specifier: string): ReactManifest["packages"][string] | undefined {
  if (Object.hasOwn(packages, specifier)) return packages[specifier];
  if (!specifier.startsWith(ICONS)) return undefined;
  const file = `${icons.dir}/${specifier.slice(ICONS.length)}.js`;
  return { file, preload: [file, ...icons.preload] };
}

/**
 * A request for one of the files that reaches the Worker names none there is: most likely one of
 * an earlier release, asked for by a page that has been open since.
 */
export function handleReactRuntimeRequest(url: URL): Response | null {
  if (!url.pathname.startsWith(RUNTIME_PATH)) return null;
  return new Response("There is no such file. If Flamingo was updated, reload the page.", {
    status: 404,
    headers: { ...SANDBOX_RESOURCE_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}
