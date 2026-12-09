import { DOCS, FlamingoError, type DocInfo, type DocSlug } from "@flamingo/protocol";
import llmsMd from "./docs/llms.md?raw";
import httpApiMd from "./docs/http-api.md?raw";
import gettingStartedMd from "./docs/getting-started.md?raw";
import buildAnAgentBoardMd from "./docs/build-an-agent-board.md?raw";
import backingEndUserAgentsMd from "./docs/backing-end-user-agents.md?raw";
import mcpMd from "./docs/mcp.md?raw";
import authAndPermissionsMd from "./docs/auth-and-permissions.md?raw";
import hostedSitesMd from "./docs/hosted-sites.md?raw";
import extensionsMd from "./docs/extensions.md?raw";
import dataModelMd from "./docs/data-model.md?raw";
import assetsMd from "./docs/assets.md?raw";
import realtimeMd from "./docs/realtime.md?raw";
import logsMd from "./docs/logs.md?raw";
import clientSdkMd from "./docs/client-sdk.md?raw";
import errorsMd from "./docs/errors.md?raw";
import templatesMd from "./docs/templates.md?raw";
import pageApisMd from "./docs/page-apis.md?raw";
import codeMd from "./docs/code.md?raw";
import cliMd from "./docs/cli.md?raw";
import privacyMd from "./docs/privacy.md?raw";
import securityMd from "./docs/security.md?raw";

/** A guide (its entry in `DOCS`) with its Markdown. */
export interface DocPage extends DocInfo {
  slug: DocSlug;
  markdown: string;
}

const MARKDOWN: Record<DocSlug, string> = {
  "getting-started": gettingStartedMd,
  "http-api": httpApiMd,
  "build-an-agent-board": buildAnAgentBoardMd,
  templates: templatesMd,
  "backing-end-user-agents": backingEndUserAgentsMd,
  llms: llmsMd,
  security: securityMd,
  mcp: mcpMd,
  cli: cliMd,
  "auth-and-permissions": authAndPermissionsMd,
  "hosted-sites": hostedSitesMd,
  extensions: extensionsMd,
  "page-apis": pageApisMd,
  code: codeMd,
  "data-model": dataModelMd,
  assets: assetsMd,
  realtime: realtimeMd,
  logs: logsMd,
  "client-sdk": clientSdkMd,
  errors: errorsMd,
  privacy: privacyMd,
};

export const DOC_PAGES: readonly DocPage[] = DOCS.map((doc) => ({ ...doc, markdown: MARKDOWN[doc.slug] }));

const DOCS_BY_SLUG = new Map<string, DocPage>(DOC_PAGES.map((p) => [p.slug, p]));

export function findDocPage(slug: string): DocPage | null {
  const clean = slug.replace(/\.md$/i, "").replace(/^\/+|\/+$/g, "");
  return DOCS_BY_SLUG.get(clean) ?? null;
}

export function getEmbeddedDoc(slug: string): string {
  const page = findDocPage(slug);
  if (!page) {
    throw new FlamingoError("NOT_FOUND", `Documentation slug '${slug}' not found.`, {
      details: { availableSlugs: DOC_PAGES.map((p) => p.slug) },
    });
  }
  return page.markdown;
}
