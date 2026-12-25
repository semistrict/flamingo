import {
  AuditLogQuerySchema,
  FlamingoError,
  MAX_QUERY_LIMIT,
  MAX_SLUG_LENGTH,
  PREVIEW_DEVICE_PRESETS,
  SiteNameSchema,
  SlugSchema,
  type AuditAction,
  type AuditResourceType,
  type LogEntry,
  type LogsQueryResponse,
  type OrgOverview,
  type PreviewDevicePreset,
  type SitePreviewFailedRequest,
  type SitePreviewResult,
  type SiteSummary,
} from "@flamingo/protocol";
import { confirmDestructiveAction, isNonInteractive } from "../../agent-context.ts";
import {
  printJson,
  requireSiteId,
  type CliArgs,
  type CliCommand,
  type CliContext,
  type CliOptionSpec,
} from "../../cli-command.ts";
import { parsePositiveInt, printCommandDryRun } from "./shared.ts";
import { siteSetPreviewCommand } from "./site-set-preview.ts";

const CATEGORY = "Hosted Sites" as const;
const MAX_SITE_ID_CHARS = 64;
const MAX_CHECKPOINT_LABEL_CHARS = 128;
const CHECK_CONCURRENCY = 4;
const DEFAULT_LOG_LIMIT = 20;
const MAX_LOG_LIMIT = 200;

const AuditActionSchema = AuditLogQuerySchema.shape.action.unwrap();
const AuditResourceTypeSchema = AuditLogQuerySchema.shape.resourceType.unwrap();

function parseSiteName(raw: string | undefined, label = "<name>"): string {
  const value = typeof raw === "string" ? raw : "";
  const parsed = SiteNameSchema.safeParse(value);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? "must be 1..64 characters";
    throw new FlamingoError("INVALID_QUERY", `Invalid site ${label}: ${reason}`, {
      details: {
        field: "name",
        value: raw,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: "Provide a non-empty site name between 1 and 64 characters.",
    });
  }
  return parsed.data;
}

function parseSiteSlug(raw: string | undefined): string {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const parsed = SlugSchema.safeParse(normalized);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? "Invalid site slug.";
    throw new FlamingoError("INVALID_QUERY", `Invalid site <slug> '${raw ?? ""}': ${reason}`, {
      details: {
        field: "slug",
        value: raw,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: `Use 1-${MAX_SLUG_LENGTH} lowercase letters, digits, or hyphens starting and ending with a letter or digit (reserved slugs are disallowed).`,
    });
  }
  return parsed.data;
}

function parseOptionalNonEmpty(
  raw: string | boolean | undefined,
  flag: string,
  field: string,
  maxLength?: number,
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", `--${flag} must be a non-empty string.`, {
      details: { field },
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", `--${flag} must be a non-empty string.`, {
      details: { field, value: raw },
    });
  }
  if (maxLength !== undefined && trimmed.length > maxLength) {
    throw new FlamingoError("INVALID_QUERY", `--${flag} must be at most ${maxLength} characters.`, {
      details: { field, length: trimmed.length, max: maxLength },
    });
  }
  return trimmed;
}

function parseCheckpointLabel(
  rawPositional: string | undefined,
  rawOption: string | boolean | undefined,
): string | undefined {
  if (rawPositional !== undefined && rawOption !== undefined) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "Provide a checkpoint label either as a positional [label] or via --label, not both.",
      {
        details: { positional: rawPositional, option: rawOption },
        hint: "Use either 'flamingo site checkpoint \"<label>\"' or 'flamingo site checkpoint --label \"<label>\"'.",
      },
    );
  }
  const raw = rawPositional !== undefined ? rawPositional : rawOption;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", "--label must be a non-empty string.", {
      details: { field: "label" },
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Checkpoint label must not be empty.", {
      details: { field: "label", value: raw },
    });
  }
  if (trimmed.length > MAX_CHECKPOINT_LABEL_CHARS) {
    throw new FlamingoError("INVALID_QUERY", `Checkpoint label must be at most ${MAX_CHECKPOINT_LABEL_CHARS} characters.`, {
      details: { field: "label", length: trimmed.length, max: MAX_CHECKPOINT_LABEL_CHARS },
    });
  }
  return trimmed;
}

function parseCheckpointId(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Provide a non-empty <checkpointId>.", {
      details: { field: "checkpointId" },
      hint: "Pass a checkpoint ID (e.g. 'chk_...') created by 'flamingo site checkpoint'.",
    });
  }
  return trimmed;
}

function parseAuditAction(raw: string | boolean | undefined): AuditAction | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", "--action must be a valid audit action string.", {
      details: { field: "action" },
    });
  }
  const trimmed = raw.trim();
  const parsed = AuditActionSchema.safeParse(trimmed);
  if (!parsed.success) {
    const validActions = [...AuditActionSchema.options];
    throw new FlamingoError("INVALID_QUERY", `Invalid --action '${raw}'.`, {
      details: { field: "action", value: raw, validActions },
      hint: `Choose a valid audit action (for example: ${validActions.slice(0, 6).join(", ")}).`,
    });
  }
  return parsed.data;
}

function parseAuditResourceType(raw: string | boolean | undefined): AuditResourceType | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", "--resource-type must be a valid audit resource type string.", {
      details: { field: "resourceType" },
    });
  }
  const trimmed = raw.trim();
  const parsed = AuditResourceTypeSchema.safeParse(trimmed);
  if (!parsed.success) {
    const validResourceTypes = [...AuditResourceTypeSchema.options];
    throw new FlamingoError("INVALID_QUERY", `Invalid --resource-type '${raw}'.`, {
      details: { field: "resourceType", value: raw, validResourceTypes },
      hint: `Choose one of: ${validResourceTypes.join(", ")}.`,
    });
  }
  return parsed.data;
}

function parseAuditLimit(raw: string | boolean | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new FlamingoError("INVALID_QUERY", `--limit must be an integer between 1 and ${MAX_QUERY_LIMIT}.`, {
      details: { field: "limit", min: 1, max: MAX_QUERY_LIMIT },
    });
  }
  const trimmed = raw.trim();
  const n = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_QUERY_LIMIT) {
    throw new FlamingoError("INVALID_QUERY", `--limit must be an integer between 1 and ${MAX_QUERY_LIMIT}.`, {
      details: { field: "limit", limit: raw, min: 1, max: MAX_QUERY_LIMIT },
      hint: `Pass a whole number from 1 to ${MAX_QUERY_LIMIT}, e.g. --limit 25.`,
    });
  }
  return n;
}

/* ----------------------------- Site Health Check ----------------------------- */

export interface SiteCheckLogError {
  seq: number;
  ts: string;
  source: LogEntry["source"];
  message: string;
  code?: string;
  route?: string;
}

export interface SiteCheckFailure {
  siteId: string;
  name: string;
  siteUrl: string | null;
  pageErrors: string[];
  consoleErrors: string[];
  failedRequests: SitePreviewFailedRequest[];
  recentLogErrors: SiteCheckLogError[];
}

export interface SiteCheckReport {
  ok: boolean;
  checked: number;
  failures: SiteCheckFailure[];
}

export interface CheckSitesOptions {
  all?: boolean;
  siteId?: string;
  route?: string;
  device?: PreviewDevicePreset;
  colorScheme?: "dark" | "light";
  logLimit?: number;
  since?: string;
}

interface SiteTarget {
  siteId: string;
  name: string;
  route: string;
}

const SITE_CHECK_OPTIONS: Readonly<Record<string, CliOptionSpec>> = {
  all: {
    type: "boolean",
    description: "Check every deployed site in the current organization",
  },
  route: {
    type: "string",
    valueName: "path",
    description: "Hosted route to verify (default '/' or the site's entry route)",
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
    description: `Max recent error-level log entries to inspect per site (default ${DEFAULT_LOG_LIMIT}, max ${MAX_LOG_LIMIT})`,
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

function buildSiteUrl(serverUrl: string, orgId: string | undefined, siteId: string): string | null {
  if (!orgId) return null;
  return new URL(`/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(siteId)}/`, serverUrl).toString();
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

function isHtmlRoute(page: { route: string; contentType: string }): boolean {
  const ct = page.contentType.toLowerCase();
  if (ct.includes("text/html")) return true;
  const lower = page.route.toLowerCase();
  return lower === "/" || lower.endsWith(".html") || lower.endsWith(".htm");
}

function selectHtmlEntryRoute(pages: ReadonlyArray<{ route: string; contentType: string }>): string | null {
  let hasRoot = false;
  let hasIndexHtml = false;
  const otherHtmlRoutes: string[] = [];

  for (const page of pages) {
    const route = nonEmptyRoute(page.route);
    if (!route || !isHtmlRoute(page)) continue;
    if (route === "/") {
      hasRoot = true;
    } else if (route === "/index.html") {
      hasIndexHtml = true;
    } else {
      otherHtmlRoutes.push(route);
    }
  }

  if (hasRoot) return "/";
  if (hasIndexHtml) return "/";
  if (otherHtmlRoutes.length === 0) return null;
  otherHtmlRoutes.sort();
  return otherHtmlRoutes[0]!;
}

async function resolveSiteEntryRoute(
  connection: Awaited<ReturnType<CliContext["connect"]>>,
  siteId: string,
): Promise<string | null> {
  const summary = (await connection.call("site_inspect", {
    siteId,
    section: "summary",
  })) as SiteSummary;
  return selectHtmlEntryRoute(summary.pages ?? []);
}

function noDeployedSiteFailure(siteId: string, name: string): SiteCheckFailure {
  return {
    siteId,
    name,
    siteUrl: null,
    pageErrors: [`Site '${siteId}' has no deployed hosted site files.`],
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

/** Verify one site (`--site`) or every deployed site in the current org (`--all`). */
export async function checkSites(ctx: CliContext, options: CheckSitesOptions): Promise<SiteCheckReport> {
  const all = options.all === true;
  const siteId = options.siteId;
  if (!all && !siteId) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "Specify --site <siteId> (or set a default with 'flamingo use --site <id>') or pass --all to check every deployed site in your organization.",
      {
        details: { missing: ["site", "all"] },
        hint: "Run 'npx @semistrict/flamingo site check --site <siteId>' or 'npx @semistrict/flamingo site check --all'.",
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
      overview.sites,
      CHECK_CONCURRENCY,
      async (site): Promise<PlannedSiteCheck | null> => {
        if (site.hasSite === false) return null;
        const summaryRoute = nonEmptyRoute(site.siteRoute);
        if (site.hasSite === true) {
          const knownRoute = explicitRoute ?? summaryRoute;
          if (knownRoute) {
            return { kind: "target", target: { siteId: site.id, name: site.name, route: knownRoute } };
          }
        }
        try {
          const entryRoute = await resolveSiteEntryRoute(connection, site.id);
          if (!entryRoute) return null;
          return {
            kind: "target",
            target: {
              siteId: site.id,
              name: site.name,
              route: explicitRoute ?? entryRoute,
            },
          };
        } catch (err) {
          return {
            kind: "failure",
            failure: {
              siteId: site.id,
              name: site.name,
              siteUrl: buildSiteUrl(ctx.requireServerUrl(), orgId, site.id),
              pageErrors: [formatCheckError("site_inspect", err)],
              consoleErrors: [],
              failedRequests: [],
              recentLogErrors: [],
            },
          };
        }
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
    const siteMeta = overview?.sites.find((s) => s.id === siteId);
    const siteName = siteMeta?.name ?? siteId!;
    if (siteMeta?.hasSite === false) {
      return {
        ok: false,
        checked: 0,
        failures: [noDeployedSiteFailure(siteId!, siteName)],
      };
    }
    const summaryRoute = nonEmptyRoute(siteMeta?.siteRoute);
    let resolvedRoute: string | null = null;
    if (siteMeta?.hasSite === true && (explicitRoute ?? summaryRoute)) {
      resolvedRoute = explicitRoute ?? summaryRoute;
    } else {
      try {
        const entryRoute = await resolveSiteEntryRoute(connection, siteId!);
        resolvedRoute = entryRoute ? (explicitRoute ?? entryRoute) : null;
      } catch (err) {
        if (err instanceof FlamingoError && (err.code === "FORBIDDEN_SCOPE" || err.code === "NOT_FOUND")) {
          resolvedRoute = explicitRoute ?? "/";
        } else {
          throw err;
        }
      }
    }
    if (!resolvedRoute) {
      return {
        ok: false,
        checked: 0,
        failures: [noDeployedSiteFailure(siteId!, siteName)],
      };
    }
    planned.push({
      kind: "target",
      target: {
        siteId: siteId!,
        name: siteName,
        route: resolvedRoute,
      },
    });
  }

  const results = await mapPool(planned, CHECK_CONCURRENCY, async (item): Promise<SiteCheckFailure | null> => {
    if (item.kind === "failure") return item.failure;
    const { target } = item;
    const [previewRes, logsRes] = await Promise.allSettled([
      connection.call("site_preview", {
        siteId: target.siteId,
        route: target.route,
        device,
        colorScheme,
        fullPage: true,
        waitMs: 250,
        hideChrome: true,
      }) as Promise<SitePreviewResult>,
      connection.call("logs_read", {
        siteId: target.siteId,
        mode: "query",
        minLevel: "error",
        limit: logLimit,
        ...(options.since ? { since: options.since } : {}),
      }) as Promise<LogsQueryResponse>,
    ]);

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    let failedRequests: SitePreviewFailedRequest[] = [];
    let resolvedSiteUrl = buildSiteUrl(ctx.requireServerUrl(), orgId, target.siteId);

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
      pageErrors.push(formatCheckError("site_preview", previewRes.reason));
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
      siteId: target.siteId,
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
  const siteId =
    !all && ctx.defaultSiteId ? await ctx.resolveSiteId(ctx.defaultSiteId) : ctx.defaultSiteId;
  const report = await checkSites(ctx, {
    all,
    siteId,
    ...(typeof options.route === "string" ? { route: options.route } : {}),
    device: parseDevice(options.device),
    colorScheme: parseColorScheme(options["color-scheme"]),
    logLimit: parseLogLimit(options["log-limit"]),
    ...(typeof options.since === "string" ? { since: options.since } : {}),
  });
  printJson(ctx.io, report);
  return report.ok ? 0 : 1;
}

/* ----------------------------- Site Commands ----------------------------- */

const siteCreateCommand: CliCommand = {
  path: ["site", "create"],
  category: CATEGORY,
  summary: "Create a new isolated site, blank or from a template (--template)",
  supportsDryRun: true,
  description:
    "Shortcut for site_manage({ action: 'create', name, template?, folderId?, id? }). Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "name" }],
  options: {
    template: {
      type: "string",
      valueName: "name",
      description: "Start as one of Flamingo's templates, sample records included (e.g. board; to change its code, `flamingo clone` the site)",
    },
    folder: {
      type: "string",
      valueName: "folderId",
      description: "Optional shared organization folder ID to place the site in",
    },
    id: {
      type: "string",
      valueName: "id",
      description: `Optional caller-chosen site ID (1..${MAX_SITE_ID_CHARS} chars) for idempotent retries`,
    },
  },
  async run(ctx, { positionals: [rawName], options }) {
    const name = parseSiteName(rawName);
    const template = parseOptionalNonEmpty(options.template, "template", "template");
    const folderId = parseOptionalNonEmpty(options.folder, "folder", "folderId");
    const id = parseOptionalNonEmpty(options.id, "id", "id", MAX_SITE_ID_CHARS);
    const payload = {
      action: "create" as const,
      name,
      ...(template !== undefined ? { template } : {}),
      ...(folderId !== undefined ? { folderId } : {}),
      ...(id !== undefined ? { id } : {}),
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "site create", "site_manage", payload, { requiresSiteId: false });
      return;
    }
    const result = await (await ctx.connect()).call("site_manage", payload);
    printJson(ctx.io, result);
  },
};

const siteRenameCommand: CliCommand = {
  path: ["site", "rename"],
  category: CATEGORY,
  summary: "Rename a site",
  supportsDryRun: true,
  description:
    "Shortcut for site_manage({ action: 'update', siteId, name }). Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "name" }],
  async run(ctx, { positionals: [rawName], options }) {
    const name = parseSiteName(rawName);
    const actionPayload = {
      action: "update" as const,
      name,
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "site rename", "site_manage", actionPayload, { requiresSiteId: true });
      return;
    }
    const siteId = await requireSiteId(ctx);
    const result = await (await ctx.connect()).call("site_manage", {
      siteId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const siteSetSlugCommand: CliCommand = {
  path: ["site", "set-slug"],
  category: CATEGORY,
  summary: "Change a site's URL slug (prior slugs permanently 308-redirect)",
  supportsDryRun: true,
  description:
    "Shortcut for site_manage({ action: 'update', siteId, slug }). Prior slugs are preserved as permanent 308 redirects. Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "slug" }],
  async run(ctx, { positionals: [rawSlug], options }) {
    const slug = parseSiteSlug(rawSlug);
    const actionPayload = {
      action: "update" as const,
      slug,
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "site set-slug", "site_manage", actionPayload, { requiresSiteId: true });
      return;
    }
    const siteId = await requireSiteId(ctx);
    const result = await (await ctx.connect()).call("site_manage", {
      siteId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const siteCheckpointCommand: CliCommand = {
  path: ["site", "checkpoint"],
  category: CATEGORY,
  summary: "Save a restore checkpoint before risky database writes or rule changes",
  supportsDryRun: true,
  description:
    "Shortcut for site_manage({ action: 'checkpoint', siteId, label? }). Provide an optional label positionally or with --label. Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "label", optional: true }],
  options: {
    label: {
      type: "string",
      valueName: "text",
      description: `Optional human-readable label (up to ${MAX_CHECKPOINT_LABEL_CHARS} chars)`,
    },
  },
  async run(ctx, { positionals: [rawLabel], options }) {
    const label = parseCheckpointLabel(rawLabel, options.label);
    const actionPayload = {
      action: "checkpoint" as const,
      ...(label !== undefined ? { label } : {}),
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "site checkpoint", "site_manage", actionPayload, { requiresSiteId: true });
      return;
    }
    const siteId = await requireSiteId(ctx);
    const result = await (await ctx.connect()).call("site_manage", {
      siteId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const siteRollbackCommand: CliCommand = {
  path: ["site", "rollback"],
  category: CATEGORY,
  summary: "Restore a site's database to a previous checkpoint",
  supportsDryRun: true,
  description:
    "Shortcut for site_manage({ action: 'rollback', siteId, checkpointId }). Requires confirmation (or --force in non-interactive mode); pass --dry-run to validate and preview offline.",
  positionals: [{ name: "checkpointId" }],
  async run(ctx, { positionals: [rawCheckpointId], options }) {
    const checkpointId = parseCheckpointId(rawCheckpointId);
    const actionPayload = {
      action: "rollback" as const,
      checkpointId,
    };
    if (options["dry-run"] === true) {
      printCommandDryRun(ctx, "site rollback", "site_manage", actionPayload, { requiresSiteId: true });
      return;
    }
    const siteId = await requireSiteId(ctx);
    const confirmed = await confirmDestructiveAction(ctx, `site rollback ${siteId} ${checkpointId}`, {
      force: options.force === true,
      supportsDryRun: true,
    });
    if (!confirmed) return 1;
    const result = await (await ctx.connect()).call("site_manage", {
      siteId,
      ...actionPayload,
    });
    printJson(ctx.io, result);
  },
};

const siteAuditCommand: CliCommand = {
  path: ["site", "audit"],
  category: CATEGORY,
  summary: "Read a site's control-plane audit log",
  description:
    "Shortcut for site_inspect({ siteId, section: 'audit_log', ... }). Filter by --action, --resource-type, --resource-id, --actor-id, --since, --until, --limit, or --cursor.",
  options: {
    action: {
      type: "string",
      valueName: "action",
      description: "Filter by audit action (e.g. 'rules.apply', 'checkpoint.create', 'git.deploy')",
    },
    "resource-type": {
      type: "string",
      valueName: "type",
      description: "Filter by resource type (e.g. 'site', 'rules', 'checkpoint', 'git')",
    },
    "resource-id": {
      type: "string",
      valueName: "id",
      description: "Filter by resource ID",
    },
    "actor-id": {
      type: "string",
      valueName: "id",
      description: "Filter by actor ID",
    },
    since: {
      type: "string",
      valueName: "iso",
      description: "Include entries at or after this ISO timestamp",
    },
    until: {
      type: "string",
      valueName: "iso",
      description: "Include entries at or before this ISO timestamp",
    },
    limit: {
      type: "string",
      valueName: `1..${MAX_QUERY_LIMIT}`,
      description: `Maximum number of audit log entries to return (1..${MAX_QUERY_LIMIT}, default 50)`,
    },
    cursor: {
      type: "string",
      valueName: "cursor",
      description: "Pagination cursor from a previous audit query",
    },
  },
  async run(ctx, { options }) {
    const action = parseAuditAction(options.action);
    const resourceType = parseAuditResourceType(options["resource-type"]);
    const resourceId = parseOptionalNonEmpty(options["resource-id"], "resource-id", "resourceId");
    const actorId = parseOptionalNonEmpty(options["actor-id"], "actor-id", "actorId");
    const since = parseOptionalNonEmpty(options.since, "since", "since");
    const until = parseOptionalNonEmpty(options.until, "until", "until");
    const limit = parseAuditLimit(options.limit);
    const cursor = parseOptionalNonEmpty(options.cursor, "cursor", "cursor");
    const siteId = await requireSiteId(ctx);
    const result = await (await ctx.connect()).call("site_inspect", {
      siteId,
      section: "audit_log",
      ...(action !== undefined ? { action } : {}),
      ...(resourceType !== undefined ? { resourceType } : {}),
      ...(resourceId !== undefined ? { resourceId } : {}),
      ...(actorId !== undefined ? { actorId } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(until !== undefined ? { until } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    });
    printJson(ctx.io, result);
  },
};

const siteDeleteCommand: CliCommand = {
  path: ["site", "delete"],
  category: CATEGORY,
  summary: "Permanently delete a site and schedule deletion of its files",
  supportsDryRun: true,
  description:
    "Shortcut for site_manage({ action: 'delete', siteId, confirmSiteId }). Requires confirmation (or --force --confirm <siteId> in non-interactive mode); pass --dry-run to validate and preview offline.",
  options: {
    confirm: {
      type: "string",
      valueName: "siteId",
      description:
        "Confirm permanent deletion by repeating the exact target site ID (required with --force or non-interactively)",
    },
  },
  async run(ctx, { options }) {
    const confirmValue = typeof options.confirm === "string" ? options.confirm.trim() : undefined;
    if (options["dry-run"] === true) {
      const previewSite = ctx.defaultSiteId?.trim();
      if (confirmValue !== undefined && previewSite && confirmValue !== previewSite) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `--confirm '${confirmValue}' does not match target site '${previewSite}'.`,
          {
            details: { siteId: previewSite, confirm: confirmValue },
            hint: `Re-run with --confirm ${previewSite} to confirm permanent deletion.`,
          },
        );
      }
      printCommandDryRun(
        ctx,
        "site delete",
        "site_manage",
        { action: "delete" },
        {
          requiresSiteId: true,
          includeConfirmSiteId: true,
          confirmSiteId: confirmValue || undefined,
        },
      );
      return;
    }
    const siteId = await requireSiteId(ctx);
    if (confirmValue !== undefined && confirmValue !== siteId) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `--confirm '${confirmValue}' does not match target site '${siteId}'.`,
        {
          details: { siteId, confirm: confirmValue },
          hint: `Re-run with --confirm ${siteId} to confirm permanent deletion.`,
        },
      );
    }
    const force = options.force === true;
    if (force && confirmValue !== siteId) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "Deleting a site with --force also requires --confirm <siteId>.",
        {
          details: { siteId },
          hint: `Re-run with --force --confirm ${siteId} to permanently delete this site.`,
        },
      );
    }
    if (confirmValue !== siteId || (!force && isNonInteractive(ctx.io))) {
      const confirmed = await confirmDestructiveAction(ctx, `site delete ${siteId}`, {
        force,
        supportsDryRun: true,
      });
      if (!confirmed) return 1;
    }
    const result = await (await ctx.connect()).call("site_manage", {
      action: "delete",
      siteId,
      confirmSiteId: siteId,
    });
    printJson(ctx.io, result);
  },
};

const siteCheckCommand: CliCommand = {
  path: ["site", "check"],
  category: CATEGORY,
  summary: "Verify live hosted site health (preview runtime errors + error logs) for one site or --all",
  description: [
    "Runs headless Chromium site_preview (route '/' or --route) and logs_read (error-level entries) against a single site (--site) or every deployed site in the current organization (--all).",
    "Prints a structured JSON pass/fail report ({ ok, checked, failures }) and exits 1 if any site has uncaught pageErrors, consoleErrors, failedRequests, or recent error-level log entries.",
  ].join("\n\n"),
  options: SITE_CHECK_OPTIONS,
  run: runSiteCheck,
};

export const SITE_COMMANDS: readonly CliCommand[] = [
  siteCreateCommand,
  siteRenameCommand,
  siteSetSlugCommand,
  siteSetPreviewCommand,
  siteCheckpointCommand,
  siteRollbackCommand,
  siteAuditCommand,
  siteDeleteCommand,
  siteCheckCommand,
] as const;
