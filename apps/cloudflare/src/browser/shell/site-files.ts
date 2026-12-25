import { FlamingoError } from "@flamingo/protocol";

/** Where assets are, by URLs that are signed. The Worker's `asset-urls.ts` has the same. */
const ASSETS = "/v1/assets/get/";
const MAX_BYTES = 64 * 1024 * 1024;

/**
 * Reads a file for the sandboxed page, which has no network. Only what the page may show anyway: the
 * site's own files, under `sandboxBase`, and assets it has a signed URL of. The viewer's session is
 * not sent, so nothing else on this origin would answer as them either.
 */
export async function readSiteFile(url: string, sandboxBase: string): Promise<Uint8Array> {
  const target = URL.parse(url);
  const isReadable = target?.origin === location.origin && [`${sandboxBase}/`, ASSETS].some((path) => target.pathname.startsWith(path));
  if (!isReadable) {
    throw new FlamingoError("INVALID_QUERY", `site.readFile() cannot read '${url}'.`, {
      hint: "It reads the site's own files, by the URL that importing one gives, and assets by their URL. Call outside APIs with site.fetch().",
    });
  }
  const response = await fetch(target, { credentials: "omit", redirect: "error" });
  if (!response.ok) throw new FlamingoError("NOT_FOUND", `There is no file at '${target.pathname.replace(sandboxBase, "")}' (HTTP ${response.status}).`);
  if (Number(response.headers.get("Content-Length")) > MAX_BYTES) {
    throw new FlamingoError("ASSET_TOO_LARGE", "site.readFile() reads files of up to 64 MiB.");
  }
  return new Uint8Array(await response.arrayBuffer());
}
