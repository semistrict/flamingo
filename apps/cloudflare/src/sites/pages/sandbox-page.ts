import type { SiteAppDescriptor, SiteThemeMode, StoredObjectRef } from "@flamingo/protocol";
import { contentCacheControl, versionedFileCacheControl } from "../../content-cache.ts";
import type { Env, LocalSitePage } from "../../env.ts";
import { answerSiteRoute, type SiteAnswer } from "../../site-files/answer.ts";
import type { SiteManifest, SiteManifestFile, SiteVersion } from "../../site-files/manifest.ts";
import { SITE_PAGE_CONTENT_TYPE } from "@flamingo/core";
import { loadSiteManifest } from "../manifests.ts";
import type { SandboxPageGrant } from "../sandbox-token.ts";
import { isHtml } from "./shared.ts";

/** What a sandbox URL answers with, wherever it comes from. */
export type SandboxAnswer = { kind: "redirect"; to: string } | SandboxPage;

export interface SandboxPage {
  kind: "page";
  /** The route of the file, which another route may have led to. */
  file: string;
  contentType: string;
  cacheControl: string;
  /** Changes whenever the content does. An HTML page's says nothing of what is added to it. */
  etag: string;
  content: { app: SiteAppDescriptor } | { object: StoredObjectRef } | { body: string | Uint8Array<ArrayBuffer> };
  hideChrome: boolean;
  comments: boolean;
  themeMode: SiteThemeMode;
}

/** `gone`: the site does not have the version any more. `null`: the version has nothing at the route. */
export async function findSandboxPage(
  env: Env,
  grant: SandboxPageGrant,
  route: string,
): Promise<SandboxAnswer | "gone" | null> {
  const { orgId, databaseId, version } = grant;
  if (!version) {
    const local = await env.EMULATOR?.resolveLocalSitePage?.({ orgId, siteId: databaseId, route, viewerIsOwner: false });
    return local ? fromLocalPage(local) : null;
  }
  const manifest = await loadSiteManifest(env, grant, version);
  if (!manifest) return "gone";
  const answer = answerSiteRoute(manifest, route);
  return answer && fromManifest(answer, manifest.settings, version);
}

function fromManifest(
  answer: SiteAnswer<SiteManifestFile>,
  { cacheControl, hideChrome, comments, theme }: SiteManifest["settings"],
  version: SiteVersion,
): SandboxAnswer {
  if (answer.kind === "redirect") return { kind: "redirect", to: answer.to };
  const served = {
    kind: "page" as const,
    hideChrome: hideChrome === true,
    comments: comments !== false,
    themeMode: theme ?? ("inherit" as const),
  };
  if (answer.kind === "app") {
    return {
      ...served,
      file: "/",
      contentType: SITE_PAGE_CONTENT_TYPE,
      cacheControl: contentCacheControl(cacheControl),
      etag: `"${version.id}"`,
      content: { app: answer.app },
    };
  }
  const { contentType, contentId, object } = answer.file;
  return {
    ...served,
    file: answer.route,
    contentType,
    // An HTML page is not only its file: a newer Flamingo adds other scripts to it.
    cacheControl: isHtml(contentType) ? contentCacheControl(cacheControl) : versionedFileCacheControl(cacheControl),
    etag: `"${contentId}"`,
    content: { object },
  };
}

function fromLocalPage(page: LocalSitePage): SandboxAnswer {
  if (page.redirectTo) return { kind: "redirect", to: page.redirectTo };
  return {
    kind: "page",
    file: page.pageId,
    contentType: page.contentType,
    cacheControl: page.cacheControl,
    etag: page.etag,
    content: page.app ? { app: page.app } : { body: page.bodyBytes ?? page.body ?? "" },
    hideChrome: page.hideChrome === true,
    comments: page.comments !== false,
    themeMode: page.themeMode ?? "inherit",
  };
}
