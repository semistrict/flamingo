import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WORKER_RUNTIME } from "./runtime/load-worker.ts";

const REACT_PATH = "/__flamingo/react/";

/**
 * Where built-in React is: the files a page loads during development, and `types/` for editors.
 * The npm package has them beside the CLI; in the source repository `scripts/build-runtime.ts`
 * writes them.
 */
export function reactRuntimeDir(): string {
  const packaged = fileURLToPath(new URL("./react", import.meta.url));
  return existsSync(packaged) ? packaged : fileURLToPath(new URL("../generated/react", import.meta.url));
}

/** Answers a request for one of built-in React's files; null when it is for something else, or there is none. */
export async function reactFileResponse(request: Request, url: URL): Promise<Response | null> {
  const name = url.pathname.startsWith(REACT_PATH) ? url.pathname.slice(REACT_PATH.length) : "";
  if (!/^(?:icons-\w+\/)?[\w.-]+\.js$/.test(name) || (request.method !== "GET" && request.method !== "HEAD")) return null;
  const source = await readFile(join(reactRuntimeDir(), name)).catch(() => null);
  if (!source) return null;
  return new Response(request.method === "HEAD" ? null : new Uint8Array(source), {
    headers: {
      ...WORKER_RUNTIME.SANDBOX_RESOURCE_HEADERS,
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}
