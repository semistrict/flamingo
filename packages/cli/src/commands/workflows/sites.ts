import { isHtmlPage } from "@flamingo/core";
import {
  FlamingoError,
  MAX_QUERY_LIMIT,
  PREVIEW_DEVICE_PRESETS,
  RESERVED_PAGES_COLLECTION,
  type LogEntry,
  type LogsQueryResponse,
  type OrgOverview,
  type PagePreviewFailedRequest,
  type PagePreviewResult,
  type PreviewDevicePreset,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { asExpandedAsset } from "../../assets.ts";
import { printJson, type CliArgs, type CliCommand, type CliContext, type CliOptionSpec } from "../../cli-command.ts";
import { parsePositiveInt } from "./shared.ts";

const CHECK_CONCURRENCY = 4;
const DEFAULT_LOG_LIMIT = 20;
const MAX_LOG_LIMIT = 200;

export interface SiteCheckLogError {
  seq: number;
  ts: string;
  source: LogEntry["source"];
  message: string;
  code?: string;
  route?: string;
}

export interface SiteCheckFailure {
  databaseId: string;
  name: string;
  siteUrl: string | null;
  pageErrors: string[];
  consoleErrors: string[];
  failedRequests: PagePreviewFailedRequest[];
  recentLogErrors: SiteCheckLogError[];
}

export interface SiteCheckReport {
  ok: boolean;
  checked: number;
  failures: SiteCheckFailure[];
}

export interface CheckSitesOptions {
  all?: boolean;
  databaseId?: string;
  route?: string;
  device?: PreviewDevicePreset;
  colorScheme?: "dark" | "light";
  logLimit?: number;
  since?: string;
}

interface SiteTarget {
  databaseId: string;
  name: string;
  route: string;
}

const SITE_CHECK_OPTIONS: Readonly<Record<string, CliOptionSpec>> = {
  all: {
    type: "boolean",
    description: "Check every database with hosted pages in the current organization",
  },
  route: {
    type: "string",
    valueName: "path",
    description: "Hosted page route to verify (default '/' or the database's entry route)",
  },
  device: {
    type: "string",
    valueName: "preset",
    description: `Preview device preset (${PREVIEW_DEVICE_PRESETS.join(", ")}; default 'desktop')`,
  },
  "color-scheme": {
    type: "string",
    valueName: "scheme",
    description: "Emulated color scheme ('dark' or 'light'; default 'dark')",
  },
  "log-limit": {
    type: "string",
    valueName: "number",
    description: `Max recent error-level log entries to inspect per database (default ${DEFAULT_LOG_LIMIT}, max ${MAX_LOG_LIMIT})`,
  },
  since: {
    type: "string",
    valueName: "iso",
    description: "Only count error-level log entries at or after this ISO timestamp",
  },
};

function formatCheckError(step: string, err: unknown): string {
  if (err instanceof FlamingoError) return `${step} failed (${err.code}): ${err.message}`;
  return `${step} failed: ${err instanceof Error ? err.message : String(err)}`;
}

function buildSiteUrl(serverUrl: string, orgId: string | undefined, databaseId: string): string | null {
  if (!orgId) return null;
  return new URL(`/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(databaseId)}/`, serverUrl).toString();
}

async function mapPool<T, R>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const out = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      out[idx] = await worker(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return out;
}

type PlannedSiteCheck =
  | { kind: "target"; target: SiteTarget }
  | { kind: "failure"; failure: SiteCheckFailure };

function nonEmptyRoute(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function selectHtmlEntryRoute(records: readonly RecordEnvelope[]): string | null {
  let hasRoot = false;
  let hasIndexHtml = false;
  const otherHtmlRoutes: string[] = [];

  for (const rec of records) {
    const data = rec.data;
    if (!data || typeof data !== "object") continue;
    const route = nonEmptyRoute(typeof data.route === "string" ? data.route : null);
    if (!route) continue;

    const asset = asExpandedAsset(data.asset);
    const contentType =
      typeof data.contentType === "string"
        ? data.contentType
        : asset
          ? (asset.mimeType ?? "")
          : "text/html; charset=utf-8";
    if (!isHtmlPage({ contentType, route })) continue;

    if (route === "/") {
      hasRoot = true;
    } else if (route === "/index.html") {
      hasIndexHtml = true;
    } else {
      otherHtmlRoutes.push(route);
    }
  }

  if (hasRoot) return "/";
  if (hasIndexHtml) return "/index.html";
  if (otherHtmlRoutes.length === 0) return null;
  otherHtmlRoutes.sort();
  return otherHtmlRoutes[0]!;
}

async function resolveDatabaseEntryRoute(
  connection: Awaited<ReturnType<CliContext["connect"]>>,
  databaseId: string,
): Promise<string | null> {
  const records: RecordEnvelope[] = [];
  let cursor: string | null = null;
  do {
    const res = (await connection.call("records_query", {
      databaseId,
      collection: RESERVED_PAGES_COLLECTION,
      limit: MAX_QUERY_LIMIT,
      ...(cursor ? { cursor } : {}),
    })) as QueryResponse;
    records.push(...res.records);
    cursor = res.nextCursor;
  } while (cursor);
  return selectHtmlEntryRoute(records);
}

function noHostedPagesFailure(databaseId: string, name: string): SiteCheckFailure {
  return {
    databaseId,
    name,
    siteUrl: null,
    pageErrors: [`Database '${databaseId}' has no hosted pages in '${RESERVED_PAGES_COLLECTION}'.`],
    consoleErrors: [],
    failedRequests: [],
    recentLogErrors: [],
  };
}

function parseDevice(raw: string | boolean | undefined): PreviewDevicePreset {
  if (raw === undefined) return "desktop";
  if (typeof raw === "string" && (PREVIEW_DEVICE_PRESETS as readonly string[]).includes(raw)) {
    return raw as PreviewDevicePreset;
  }
  throw new FlamingoError("INVALID_QUERY", `--device must be one of ${PREVIEW_DEVICE_PRESETS.join(", ")}.`, {
    details: { field: "device", allowed: [...PREVIEW_DEVICE_PRESETS] },
  });
}

function parseColorScheme(raw: string | boolean | undefined): "dark" | "light" {
  if (raw === undefined) return "dark";
  if (raw === "dark" || raw === "light") return raw;
  throw new FlamingoError("INVALID_QUERY", "--color-scheme must be 'dark' or 'light'.", {
    details: { field: "colorScheme", allowed: ["dark", "light"] },
  });
}

function parseLogLimit(raw: string | boolean | undefined): number {
  const parsed = parsePositiveInt(raw, "log-limit");
  if (parsed === undefined) return DEFAULT_LOG_LIMIT;
  if (parsed > MAX_LOG_LIMIT) {
    throw new FlamingoError("INVALID_QUERY", `--log-limit must be between 1 and ${MAX_LOG_LIMIT}.`, {
      details: { field: "logLimit", min: 1, max: MAX_LOG_LIMIT },
    });
  }
  return parsed;
}

/** Verify one database (`--db`) or every hosted site in the current org (`--all`). */
export async function checkSites(ctx: CliContext, options: CheckSitesOptions): Promise<SiteCheckReport> {
  const all = options.all === true;
  const databaseId = options.databaseId;
  if (!all && !databaseId) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "Specify --db <databaseId> (or set a default with 'flamingo use --db <id>') or pass --all to check every hosted site in your organization.",
      {
        details: { missing: ["db", "all"] },
        hint: "Run 'npx @semistrict/flamingo sites check --db <databaseId>' or 'npx @semistrict/flamingo sites check --all'.",
      },
    );
  }

  const device = options.device ?? "desktop";
  const colorScheme = options.colorScheme ?? "dark";
  const logLimit = options.logLimit ?? DEFAULT_LOG_LIMIT;
  const connection = await ctx.connect();

  let orgId = ctx.defaultOrgId;
  const planned: PlannedSiteCheck[] = [];
  const explicitRoute = nonEmptyRoute(options.route);

  if (all) {
    const overview = (await connection.call("org_inspect", { section: "overview" })) as OrgOverview;
    orgId = overview.orgId;
    const candidates = await mapPool(
      overview.databases,
      CHECK_CONCURRENCY,
      async (db): Promise<PlannedSiteCheck | null> => {
        if (db.hasSite === false) return null;
        const summaryRoute = nonEmptyRoute(db.siteRoute);
        if (db.hasSite === true) {
          const knownRoute = explicitRoute ?? summaryRoute;
          if (knownRoute) {
            return { kind: "target", target: { databaseId: db.id, name: db.name, route: knownRoute } };
          }
          try {
            const entryRoute = await resolveDatabaseEntryRoute(connection, db.id);
            if (!entryRoute) return null;
            return { kind: "target", target: { databaseId: db.id, name: db.name, route: entryRoute } };
          } catch (err) {
            return {
              kind: "failure",
              failure: {
                databaseId: db.id,
                name: db.name,
                siteUrl: buildSiteUrl(ctx.requireServerUrl(), orgId, db.id),
                pageErrors: [formatCheckError("records_query", err)],
                consoleErrors: [],
                failedRequests: [],
                recentLogErrors: [],
              },
            };
          }
        }
        const entryRoute = await resolveDatabaseEntryRoute(connection, db.id);
        if (!entryRoute) return null;
        return {
          kind: "target",
          target: {
            databaseId: db.id,
            name: db.name,
            route: explicitRoute ?? entryRoute,
          },
        };
      },
    );
    for (const candidate of candidates) {
      if (candidate) planned.push(candidate);
    }
  } else {
    let overview: OrgOverview | undefined;
    try {
      overview = (await connection.call("org_inspect", { section: "overview" })) as OrgOverview;
      orgId = overview.orgId;
    } catch (err) {
      if (!(err instanceof FlamingoError && (err.code === "FORBIDDEN_SCOPE" || err.code === "NOT_FOUND"))) throw err;
    }
    const dbMeta = overview?.databases.find((d) => d.id === databaseId);
    const dbName = dbMeta?.name ?? databaseId!;
    if (dbMeta?.hasSite === false) {
      return {
        ok: false,
        checked: 0,
        failures: [noHostedPagesFailure(databaseId!, dbName)],
      };
    }
    const summaryRoute = nonEmptyRoute(dbMeta?.siteRoute);
    let resolvedRoute: string | null = null;
    if (dbMeta?.hasSite === true && (explicitRoute ?? summaryRoute)) {
      resolvedRoute = explicitRoute ?? summaryRoute;
    } else {
      const entryRoute = await resolveDatabaseEntryRoute(connection, databaseId!);
      resolvedRoute = entryRoute ? (explicitRoute ?? entryRoute) : null;
    }
    if (!resolvedRoute) {
      return {
        ok: false,
        checked: 0,
        failures: [noHostedPagesFailure(databaseId!, dbName)],
      };
    }
    planned.push({
      kind: "target",
      target: {
        databaseId: databaseId!,
        name: dbName,
        route: resolvedRoute,
      },
    });
  }

  const results = await mapPool(planned, CHECK_CONCURRENCY, async (item): Promise<SiteCheckFailure | null> => {
    if (item.kind === "failure") return item.failure;
    const { target } = item;
    const [previewRes, logsRes] = await Promise.allSettled([
      connection.call("pages_preview", {
        databaseId: target.databaseId,
        route: target.route,
        device,
        colorScheme,
        fullPage: true,
        waitMs: 250,
        hideChrome: true,
      }) as Promise<PagePreviewResult>,
      connection.call("logs_read", {
        databaseId: target.databaseId,
        mode: "query",
        minLevel: "error",
        limit: logLimit,
        ...(options.since ? { since: options.since } : {}),
      }) as Promise<LogsQueryResponse>,
    ]);

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    let failedRequests: PagePreviewFailedRequest[] = [];
    let resolvedSiteUrl = buildSiteUrl(ctx.requireServerUrl(), orgId, target.databaseId);

    if (previewRes.status === "fulfilled") {
      const preview = previewRes.value;
      pageErrors.push(...preview.pageErrors);
      if (preview.status !== undefined && preview.status >= 400) {
        pageErrors.push(`HTTP ${preview.status} loading ${target.route}`);
      }
      for (const entry of preview.console) {
        if (entry.type === "error") consoleErrors.push(entry.text);
      }
      failedRequests = [...preview.failedRequests];
      if (preview.siteUrl) resolvedSiteUrl = preview.siteUrl;
    } else {
      pageErrors.push(formatCheckError("pages_preview", previewRes.reason));
    }

    const recentLogErrors: SiteCheckLogError[] = [];
    if (logsRes.status === "fulfilled") {
      for (const entry of logsRes.value.entries) {
        recentLogErrors.push({
          seq: entry.seq,
          ts: entry.ts,
          source: entry.source,
          message: entry.message,
          ...(entry.code ? { code: entry.code } : {}),
          ...(entry.route ? { route: entry.route } : {}),
        });
      }
    } else {
      pageErrors.push(formatCheckError("logs_read", logsRes.reason));
    }

    if (
      pageErrors.length === 0 &&
      consoleErrors.length === 0 &&
      failedRequests.length === 0 &&
      recentLogErrors.length === 0
    ) {
      return null;
    }

    return {
      databaseId: target.databaseId,
      name: target.name,
      siteUrl: resolvedSiteUrl,
      pageErrors,
      consoleErrors,
      failedRequests,
      recentLogErrors,
    };
  });

  const failures = results.filter((item): item is SiteCheckFailure => item !== null);
  return {
    ok: failures.length === 0,
    checked: planned.length,
    failures,
  };
}

async function runSiteCheck(ctx: CliContext, { options }: CliArgs): Promise<number> {
  const all = options.all === true;
  const databaseId =
    !all && ctx.defaultDatabaseId ? await ctx.resolveDatabaseId(ctx.defaultDatabaseId) : ctx.defaultDatabaseId;
  const report = await checkSites(ctx, {
    all,
    databaseId,
    ...(typeof options.route === "string" ? { route: options.route } : {}),
    device: parseDevice(options.device),
    colorScheme: parseColorScheme(options["color-scheme"]),
    logLimit: parseLogLimit(options["log-limit"]),
    ...(typeof options.since === "string" ? { since: options.since } : {}),
  });
  printJson(ctx.io, report);
  return report.ok ? 0 : 1;
}

const sitesCheckCommand: CliCommand = {
  path: ["sites", "check"],
  category: "Hosted Sites (flamingo:pages)",
  summary: "Verify live hosted site health (preview runtime errors + error logs) for one DB or --all",
  description: [
    "Runs headless Chromium pages_preview (route '/' or --route) and logs_read (error-level entries) against a single database (--db) or every database with hosted pages in the current organization (--all).",
    "Prints a structured JSON pass/fail report ({ ok, checked, failures }) and exits 1 if any site has uncaught pageErrors, consoleErrors, failedRequests, or recent error-level log entries.",
  ].join("\n\n"),
  options: SITE_CHECK_OPTIONS,
  run: runSiteCheck,
};

const pagesCheckCommand: CliCommand = {
  path: ["pages", "check"],
  category: "Hosted Sites (flamingo:pages)",
  summary: "Alias for 'sites check': verify live hosted site health for one DB or --all",
  description: sitesCheckCommand.description,
  options: SITE_CHECK_OPTIONS,
  run: runSiteCheck,
};

export const SITES_COMMANDS = [sitesCheckCommand, pagesCheckCommand] as const;
