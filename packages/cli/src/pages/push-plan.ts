import { sha256Hex } from "@flamingo/core";
import {
  FlamingoError,
  type PageThemeMode,
  type ProjectPageRouteOverride,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { asExpandedAsset } from "../assets.ts";
import { canonicalPageRouteKey, pageIdForRoute, selectRouteMatch, type CollectedSiteFile } from "./collect.ts";

const INLINE_TEXT_MAX_BYTES = 64 * 1024;

/** Fields of a `flamingo:pages` document that hold its content (exactly one is set). */
export const CONTENT_FIELDS = ["body", "asset"] as const;

export interface PushPagesOptions {
  spa?: boolean;
  prune?: boolean;
  alwaysAsset?: boolean;
  cacheControl?: string;
  hideChrome?: boolean;
  theme?: PageThemeMode;
  routes?: Record<string, ProjectPageRouteOverride>;
  dryRun?: boolean;
  force?: boolean;
  ignoreHtmlErrors?: boolean;
  ignore?: readonly string[];
  fetch?: typeof globalThis.fetch;
}

export interface PushPagesResult {
  uploaded: number;
  unchanged?: number;
  pruned: number;
  routes: string[];
  prunedRoutes?: string[];
  dryRun?: boolean;
}

interface FileMatchCandidate {
  file: CollectedSiteFile;
  defaultId: string;
  fileCanonicalKey: string;
  initialOverride: ProjectPageRouteOverride | undefined;
  explicitSlug: string | undefined;
  effectiveTargetRoute: string;
  effectiveCanonicalKey: string;
  matched?: RecordEnvelope;
  matchedByDefaultId: boolean;
}

export interface PlannedFile {
  file: CollectedSiteFile;
  id: string;
  targetRoute: string;
  title?: string;
  slug?: string;
  contentType: string;
  cacheControl: string;
  inline: boolean;
  body?: string;
  sha256: string;
  spaFallback: boolean;
  hideChrome: boolean;
  theme: PageThemeMode;
  unchanged: boolean;
}

export interface PushPlan {
  existingById: Map<string, RecordEnvelope>;
  toUpload: PlannedFile[];
  unchangedCount: number;
  stale: string[];
  prunedRoutes: string[];
}

function isHtmlType(contentType: string): boolean {
  return contentType.toLowerCase().includes("text/html");
}

function isTextContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    lower.startsWith("text/") ||
    lower.includes("javascript") ||
    lower.includes("json") ||
    lower.includes("xml") ||
    lower.includes("svg")
  );
}

function isPageUnchanged(
  existing: RecordEnvelope | undefined,
  desired: {
    route: string;
    title?: string;
    slug?: string;
    contentType: string;
    cacheControl: string;
    spaFallback: boolean;
    hideChrome: boolean;
    theme: PageThemeMode;
    inline: boolean;
    body?: string;
    sha256: string;
  },
): boolean {
  const data = existing?.data;
  if (!data || typeof data !== "object") return false;
  if (data.route !== desired.route) return false;
  const existingTitle = typeof data.title === "string" && data.title.trim().length > 0 ? data.title : undefined;
  if (existingTitle !== desired.title) return false;
  const existingSlug = typeof data.slug === "string" && data.slug.trim().length > 0 ? data.slug : undefined;
  if (existingSlug !== desired.slug) return false;
  if (data.contentType !== desired.contentType) return false;
  if (data.cacheControl !== desired.cacheControl) return false;
  if (Boolean(data.spaFallback) !== desired.spaFallback) return false;
  if (Boolean(data.hideChrome) !== desired.hideChrome) return false;
  const existingTheme: PageThemeMode =
    data.theme === "flamingo" || data.theme === "none" ? data.theme : "inherit";
  if (existingTheme !== desired.theme) return false;
  if (desired.inline) {
    return typeof data.body === "string" && data.body === desired.body && data.asset === undefined;
  }
  const asset = asExpandedAsset(data.asset);
  return Boolean(asset && asset.sha256 === desired.sha256 && data.body === undefined);
}

function throwRootSlugError(route: string, slug: string): never {
  throw new FlamingoError(
    "INVALID_QUERY",
    `Cannot push '${route}': root pages ('/' or '/index.html') cannot set a custom slug ('${slug}').`,
    {
      details: { route, slug },
      hint: "Remove 'slug' from the root route entry in flamingo.jsonc (or move the page to a non-root file).",
    },
  );
}

function throwIdConflictError(route: string, id: string, conflict: unknown): never {
  throw new FlamingoError(
    "INVALID_QUERY",
    `Cannot push '${route}': page ID '${id}' is already used by '${String(conflict ?? "another page")}'.`,
    {
      details: { route, id, conflict },
      hint: "Rename the local file or move the conflicting remote page to a different ID before pushing.",
    },
  );
}

export async function planPush(
  files: readonly CollectedSiteFile[],
  existingRecords: readonly RecordEnvelope[],
  options: PushPagesOptions,
): Promise<PushPlan> {
  const existingById = new Map<string, RecordEnvelope>(existingRecords.map((r) => [r.id, r]));
  const existingByCanonicalRoute = new Map<string, RecordEnvelope[]>();
  for (const rec of existingRecords) {
    const route = rec.data?.route;
    if (typeof route !== "string") continue;
    const key = canonicalPageRouteKey(route);
    const list = existingByCanonicalRoute.get(key) ?? [];
    list.push(rec);
    existingByCanonicalRoute.set(key, list);
  }
  const pushed = new Map<string, string>();
  const defaultCacheControl = options.cacheControl ?? "private, no-store";

  const candidates: FileMatchCandidate[] = [];
  for (const file of files) {
    const defaultId = await pageIdForRoute(file.route);
    const fileCanonicalKey = canonicalPageRouteKey(file.route);
    const initialOverride =
      options.routes?.[file.route] ?? (file.route === "/index.html" ? options.routes?.["/"] : undefined);
    const explicitSlug = initialOverride?.slug?.trim().toLowerCase() || undefined;
    if (explicitSlug && fileCanonicalKey === "/index.html") {
      throwRootSlugError(file.route, explicitSlug);
    }
    const effectiveTargetRoute = explicitSlug ? `/${explicitSlug}` : file.route;
    const effectiveCanonicalKey = canonicalPageRouteKey(effectiveTargetRoute);
    candidates.push({
      file,
      defaultId,
      fileCanonicalKey,
      initialOverride,
      explicitSlug,
      effectiveTargetRoute,
      effectiveCanonicalKey,
      matchedByDefaultId: false,
    });
  }

  const claimedIds = new Map<string, string>();
  const claimMatch = (candidate: FileMatchCandidate, matched: RecordEnvelope, byDefaultId: boolean) => {
    if (claimedIds.has(matched.id)) {
      throwIdConflictError(candidate.file.route, matched.id, claimedIds.get(matched.id));
    }
    claimedIds.set(matched.id, candidate.file.route);
    candidate.matched = matched;
    candidate.matchedByDefaultId = byDefaultId;
  };

  // Pass 1a: match by effective target route (`/${slug}` when explicitly set, else local file route).
  for (const candidate of candidates) {
    const routeMatches = existingByCanonicalRoute.get(candidate.effectiveCanonicalKey) ?? [];
    const matched = selectRouteMatch(
      routeMatches,
      candidate.file.route,
      candidate.effectiveTargetRoute,
      candidate.defaultId,
      options.prune,
    );
    if (matched) claimMatch(candidate, matched, false);
  }

  // Pass 1b: when an explicit slug didn't match its new route yet, fall back to the local file's prior route.
  for (const candidate of candidates) {
    if (candidate.matched || !candidate.explicitSlug) continue;
    const unclaimed = (existingByCanonicalRoute.get(candidate.fileCanonicalKey) ?? []).filter(
      (rec) => !claimedIds.has(rec.id),
    );
    const matched = selectRouteMatch(
      unclaimed,
      candidate.file.route,
      candidate.file.route,
      candidate.defaultId,
      options.prune,
    );
    if (matched) claimMatch(candidate, matched, false);
  }

  // Pass 2: preserve pages externally renamed via slug by matching unclaimed deterministic IDs.
  for (const candidate of candidates) {
    if (candidate.matched) continue;
    const byId = existingById.get(candidate.defaultId);
    const byIdSlug =
      typeof byId?.data?.slug === "string" && byId.data.slug.trim().length > 0
        ? byId.data.slug.trim().toLowerCase()
        : undefined;
    if (byId && !claimedIds.has(byId.id) && byIdSlug && byId.data?.route === `/${byIdSlug}`) {
      claimMatch(candidate, byId, true);
    }
  }

  const planned: PlannedFile[] = [];
  for (const candidate of candidates) {
    const { file, defaultId, fileCanonicalKey, matched, matchedByDefaultId } = candidate;
    const id = matched?.id ?? defaultId;
    if ((!matched && existingById.has(id)) || pushed.has(id)) {
      throwIdConflictError(file.route, id, pushed.get(id) ?? existingById.get(id)?.data?.route);
    }
    pushed.set(id, file.route);
    const previousRoute = typeof matched?.data?.route === "string" ? matched.data.route : undefined;
    const override =
      (previousRoute !== undefined ? options.routes?.[previousRoute] : undefined) ?? candidate.initialOverride;
    const isRootRoute = previousRoute === "/" || fileCanonicalKey === "/index.html";
    const explicitSlug = override?.slug?.trim().toLowerCase() || undefined;
    if (explicitSlug && isRootRoute) {
      throwRootSlugError(file.route, explicitSlug);
    }
    const targetRoute = isRootRoute
      ? previousRoute === "/" ? "/" : file.route
      : explicitSlug
        ? `/${explicitSlug}`
        : matchedByDefaultId && previousRoute !== undefined
          ? previousRoute
          : file.route;
    const existingTitle =
      typeof matched?.data?.title === "string" && matched.data.title.trim().length > 0 ? matched.data.title : undefined;
    const existingSlug =
      typeof matched?.data?.slug === "string" && matched.data.slug.trim().length > 0 ? matched.data.slug : undefined;
    const explicitTitle = override?.title?.trim() || undefined;
    const desiredTitle = explicitTitle ?? existingTitle;
    const desiredSlug = explicitSlug ?? existingSlug;
    const contentType = override?.contentType ?? file.contentType;
    const cacheControl = override?.cacheControl ?? defaultCacheControl;
    const html = isHtmlType(contentType);
    const isText = override?.contentType ? isTextContentType(contentType) : file.isText;
    const inline = !options.alwaysAsset && isText && file.bytes.byteLength <= INLINE_TEXT_MAX_BYTES;
    const body = inline ? new TextDecoder().decode(file.bytes) : undefined;
    const sha256 = await sha256Hex(file.bytes);
    const spaFallback = override?.spaFallback ?? Boolean(options.spa && fileCanonicalKey === "/index.html");
    const hideChrome = override?.hideChrome ?? Boolean(options.hideChrome && html);
    const theme: PageThemeMode = override?.theme ?? (html ? (options.theme ?? "inherit") : "inherit");
    const unchanged =
      !options.force &&
      isPageUnchanged(matched, {
        route: targetRoute,
        title: desiredTitle,
        slug: desiredSlug,
        contentType,
        cacheControl,
        spaFallback,
        hideChrome,
        theme,
        inline,
        body,
        sha256,
      });
    planned.push({
      file,
      id,
      targetRoute,
      ...(explicitTitle !== undefined ? { title: explicitTitle } : {}),
      ...(explicitSlug !== undefined ? { slug: explicitSlug } : {}),
      contentType,
      cacheControl,
      inline,
      body,
      sha256,
      spaFallback,
      hideChrome,
      theme,
      unchanged,
    });
  }

  const toUpload = planned.filter((p) => !p.unchanged);
  const unchangedCount = planned.length - toUpload.length;
  const stale = options.prune ? [...existingById.keys()].filter((id) => !pushed.has(id)) : [];
  const prunedRoutes = stale.map((id) => {
    const rec = existingById.get(id);
    return typeof rec?.data?.route === "string" ? rec.data.route : `/${id}`;
  });
  return { existingById, toUpload, unchangedCount, stale, prunedRoutes };
}
