import { FlamingoError } from "@flamingo/protocol";
import { printJson, type CliCommand } from "../../cli-command.ts";

/** Valid database Console Inspector route tabs (matches `/databases/$databaseId/$tab`). */
export const INSPECTOR_TABS = [
  "records",
  "pages",
  "comments",
  "rules",
  "bindings",
  "checkpoints",
  "internals",
  "template",
  "logs",
  "audit",
] as const;

const INSPECTOR_TAB_SET = new Set<string>(INSPECTOR_TABS);

interface DatabaseSummaryLike {
  siteUrl?: string | null;
  database?: { siteUrl?: string | null };
}

function assertSameOriginHttpUrl(url: URL, serverOrigin: string, label: string): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FlamingoError("INVALID_QUERY", `Refusing to open non-HTTP(S) ${label}: ${url.href}`);
  }
  if (url.origin !== serverOrigin) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Refusing to open ${label} outside server origin '${serverOrigin}': ${url.href}`,
    );
  }
}

function appendSiteRoute(baseSiteUrl: string, rawRoute: string, serverOrigin: string): URL {
  let baseUrl: URL;
  try {
    baseUrl = new URL(baseSiteUrl);
  } catch {
    throw new FlamingoError("INVALID_QUERY", `Server returned an invalid site URL: '${baseSiteUrl}'.`);
  }
  assertSameOriginHttpUrl(baseUrl, serverOrigin, "site URL");

  const trimmed = rawRoute.trim();
  if (!trimmed) return baseUrl;

  if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid route '${trimmed}': control characters and backslashes are not allowed.`);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith("//")) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid route '${trimmed}': external URLs are not allowed. Pass a relative site route like '/about'.`,
    );
  }

  const hashIdx = trimmed.indexOf("#");
  const hash = hashIdx >= 0 ? trimmed.slice(hashIdx) : "";
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const queryIdx = beforeHash.indexOf("?");
  const search = queryIdx >= 0 ? beforeHash.slice(queryIdx) : "";
  const rawPath = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;

  for (const segment of rawPath.split("/")) {
    if (!segment) continue;
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new FlamingoError("INVALID_QUERY", `Invalid route '${trimmed}': malformed percent-encoding.`);
    }
    if (segment === ".." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid route '${trimmed}': path traversal ('..') is not allowed.`,
      );
    }
  }

  const basePath = baseUrl.pathname.endsWith("/") ? baseUrl.pathname : `${baseUrl.pathname}/`;
  const relPath = rawPath.replace(/^\/+/, "");
  const joined = new URL(`${basePath}${relPath}${search}${hash}`, baseUrl.origin);

  if (!joined.pathname.startsWith(basePath)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid route '${trimmed}': escapes site root '${basePath}'.`);
  }
  assertSameOriginHttpUrl(joined, serverOrigin, "site URL");
  return joined;
}

const openCommand: CliCommand = {
  path: ["open"],
  category: "Hosted Sites (flamingo:pages)",
  summary: "Open the current database's live hosted site (or Console Inspector with --console) in your browser",
  positionals: [{ name: "route", optional: true }],
  options: {
    console: {
      type: "boolean",
      description: "Open the Flamingo Console Inspector (/databases/<id>) instead of the hosted site",
    },
    tab: {
      type: "string",
      valueName: "tab",
      description: `With --console, open a specific Inspector tab (${INSPECTOR_TABS.join(", ")})`,
    },
    print: {
      type: "boolean",
      description: "Print the URL in JSON output without opening the browser",
    },
  },
  async run(ctx, { positionals: [route], options }) {
    const serverUrl = new URL(ctx.serverUrl);
    assertSameOriginHttpUrl(serverUrl, serverUrl.origin, "server URL");
    const serverOrigin = serverUrl.origin;

    const rawTab = typeof options.tab === "string" ? options.tab.trim().toLowerCase() : undefined;
    if (options.tab !== undefined && !rawTab) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `--tab requires a tab name. Valid tabs: ${INSPECTOR_TABS.join(", ")}.`,
      );
    }
    const isConsole = options.console === true || rawTab !== undefined;

    if (isConsole && rawTab && !INSPECTOR_TAB_SET.has(rawTab)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Unknown Inspector tab '${rawTab}'. Valid tabs: ${INSPECTOR_TABS.join(", ")}.`,
      );
    }
    if (isConsole && route !== undefined && route.trim().length > 0) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "A site [route] cannot be combined with --console; use --tab <tab> to open a specific Inspector tab.",
      );
    }

    const databaseId = await ctx.resolveDatabaseId();

    let finalUrl: URL;
    if (isConsole) {
      const path = rawTab
        ? `/databases/${encodeURIComponent(databaseId)}/${encodeURIComponent(rawTab)}`
        : `/databases/${encodeURIComponent(databaseId)}`;
      finalUrl = new URL(path, serverOrigin);
    } else {
      const connection = await ctx.connect();
      const summary = (await connection.call("database_inspect", {
        databaseId,
        section: "summary",
      })) as DatabaseSummaryLike;
      const canonical =
        (typeof summary.siteUrl === "string" && summary.siteUrl.trim()) ||
        (typeof summary.database?.siteUrl === "string" && summary.database.siteUrl.trim()) ||
        undefined;

      let baseSiteUrl = canonical;
      if (!baseSiteUrl) {
        const orgId = await ctx.resolveOrgId();
        baseSiteUrl = new URL(
          `/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(databaseId)}/`,
          serverOrigin,
        ).href;
      }

      finalUrl = appendSiteRoute(baseSiteUrl, route ?? "", serverOrigin);
    }

    assertSameOriginHttpUrl(finalUrl, serverOrigin, isConsole ? "console URL" : "site URL");

    let opened = false;
    if (options.print !== true && ctx.io.openUrl) {
      ctx.io.openUrl(finalUrl.href);
      opened = true;
    }

    printJson(ctx.io, {
      url: finalUrl.href,
      databaseId,
      target: isConsole ? "console" : "site",
      opened,
    });
  },
};

export const OPEN_COMMANDS = [openCommand] as const;
