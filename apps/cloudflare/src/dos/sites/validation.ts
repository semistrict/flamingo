import { FlamingoError, RESERVED_PAGES_COLLECTION } from "@flamingo/protocol";
import { formatHtmlLintSummary, isHtmlPage, lintPageHtml } from "@flamingo/core";
import type { DatabaseSitesDependencies } from "./types.ts";

/**
 * Lint and validate HTML pages written to `flamingo:pages` (inline `body` or `$asset`-backed HTML).
 * Rejects with structured diagnostics unless `ignoreHtmlErrors` is explicitly set.
 */
export async function validatePageHtmlIfNeeded(
  deps: Pick<DatabaseSitesDependencies, "assetsStore">,
  collectionPath: string,
  data: Record<string, unknown>,
  opts?: { ignoreHtmlErrors?: boolean; assetText?: string; mimeType?: string },
): Promise<void> {
  if (opts?.ignoreHtmlErrors || collectionPath !== RESERVED_PAGES_COLLECTION) return;

  const route = typeof data.route === "string" ? data.route : undefined;
  const contentType = typeof data.contentType === "string" ? data.contentType : undefined;
  if (!isHtmlPage({ contentType, route, mimeType: opts?.mimeType })) return;

  let html: string | null = null;
  if (opts?.assetText !== undefined) {
    html = opts.assetText;
  } else if (typeof data.body === "string") {
    html = data.body;
  } else if (data.asset && typeof data.asset === "object" && !Array.isArray(data.asset)) {
    const assetId = (data.asset as Record<string, unknown>).$asset;
    if (typeof assetId === "string") {
      html = await deps.assetsStore.readTextIfEditable(assetId);
    }
  }

  if (html === null) return;
  const lint = lintPageHtml(html);
  if (!lint.valid) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `HTML validation failed for page '${route ?? "(unknown)"}':\n${formatHtmlLintSummary(lint.errors, route)}`,
      {
        details: {
          route: route ?? null,
          errors: lint.errors,
          warnings: lint.warnings,
        },
        hint: "Fix the HTML lint errors above, or pass ignoreHtmlErrors: true (CLI: --no-lint) to override and publish anyway.",
      },
    );
  }
}
