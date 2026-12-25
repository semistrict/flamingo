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

/**
 * Where the files are. They are static assets, which are served without running the Worker
 * (`scripts/react-runtime.ts` puts them there, and `public/_headers` has their headers); the
 * emulator serves them itself.
 */
const RUNTIME_PATH = "/__flamingo/react/";

const runtimes = Object.fromEntries(
  Object.entries(JSON.parse(MANIFEST) as Record<RuntimeMode, ReactRuntime>).map(([mode, { imports, preload }]) => [
    mode,
    {
      imports: Object.fromEntries(Object.entries(imports).map(([specifier, file]) => [specifier, RUNTIME_PATH + file])),
      preload: preload.map((file) => RUNTIME_PATH + file),
    },
  ]),
) as Record<RuntimeMode, ReactRuntime>;

/** In `development`, React says what an error is; in `production`, only its number. */
export function reactRuntime(mode: RuntimeMode): ReactRuntime {
  return runtimes[mode];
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
