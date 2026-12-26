import type { StoredObjectRef } from "@flamingo/protocol";
import { assetStore } from "../../asset-store.ts";
import type { ResolvedSitePage } from "../../dos/database-do.ts";
import type { Env } from "../../env.ts";
import { serveStoredObject } from "../../object-response.ts";

/** The text of a site's file, from Cloudflare's cache or object storage; `null` when it is not there. */
export async function readStoredText(
  env: Env,
  object: StoredObjectRef,
  contentType: string,
  { url, ctx }: { url: string; ctx?: ExecutionContext },
): Promise<string | null> {
  // The whole file, whatever part or condition the visitor's own request names.
  const served = await serveStoredObject(assetStore(env), object, new Request(url), new Headers({ "Content-Type": contentType }), { ctx });
  return served && served.text();
}

/**
 * The title an HTML page starts with. Reading its file is no detour: the frame asks for it next,
 * and gets it from Cloudflare's cache. A page is shown without a title rather than not at all.
 */
export async function resolvePageTitle(
  env: Env,
  page: Pick<ResolvedSitePage, "title" | "object" | "contentType">,
  request: { url: string; ctx?: ExecutionContext },
): Promise<string | undefined> {
  if (page.title || !page.object) return page.title;
  const html = await readStoredText(env, page.object, page.contentType, request).catch(() => null);
  return /<title[^>]*>([^<]{1,200})<\/title>/i.exec(html ?? "")?.[1]?.trim() || undefined;
}
