import type {
  InboxEvent,
  OrgThemeInput,
  ThemeAppearance,
  ThemeColorKey,
  ThemeColorOverrides,
} from "@flamingo/protocol";

export interface InboxListState {
  events: InboxEvent[];
  nextBeforeSeq: number | null;
  hasLoadedMore: boolean;
}

/**
 * Merge a freshly fetched first page from a live inbox update into the current
 * paginated list without collapsing pages the user already loaded.
 */
export function mergeInboxLivePage(
  prevEvents: InboxEvent[],
  prevNextBeforeSeq: number | null,
  incomingEvents: InboxEvent[],
  incomingNextBeforeSeq: number | null,
  hasLoadedMore: boolean,
): InboxListState {
  const fresh = { events: incomingEvents, nextBeforeSeq: incomingNextBeforeSeq, hasLoadedMore: false };
  if (!hasLoadedMore || incomingNextBeforeSeq === null || incomingEvents.length === 0) return fresh;
  const minIncomingSeq = incomingEvents.at(-1)!.seq;
  const incomingIds = new Set(incomingEvents.map((e) => e.id));
  // A burst can fill the entire first page. Its cursor is the only way to reach the gap.
  if (!prevEvents.some((e) => incomingIds.has(e.id))) return fresh;
  const preservedTail = prevEvents.filter((e) => e.seq < minIncomingSeq && !incomingIds.has(e.id));
  if (!preservedTail.length) return fresh;
  return {
    events: [...incomingEvents, ...preservedTail],
    nextBeforeSeq: prevNextBeforeSeq,
    hasLoadedMore: true,
  };
}

/**
 * Reconcile a single failed optimistic event mutation without clobbering
 * concurrent live updates or changes to other items in the list.
 */
export function reconcileInboxEventRollback(
  prevEvents: InboxEvent[],
  event: InboxEvent,
  opts: { restoredReadAt?: string | null; shouldBeVisible: boolean },
): InboxEvent[] {
  const restored: InboxEvent =
    opts.restoredReadAt !== undefined ? { ...event, readAt: opts.restoredReadAt } : event;
  if (prevEvents.some((item) => item.id === event.id)) {
    return prevEvents.map((item) =>
      item.id === event.id ? { ...item, readAt: restored.readAt } : item,
    );
  }
  if (!opts.shouldBeVisible) {
    return prevEvents;
  }
  const next = [...prevEvents, restored];
  next.sort((a, b) => b.seq - a.seq);
  return next;
}

export interface OrgThemeFormDraft {
  appearance: ThemeAppearance;
  darkColors: ThemeColorOverrides;
  lightColors: ThemeColorOverrides;
  fontSans: string;
  fontMono: string;
  googleFonts: string;
  radius: string;
  guidelines: string;
  customCss: string;
}

function cleanColorMap(map: ThemeColorOverrides): ThemeColorOverrides {
  const out: ThemeColorOverrides = {};
  for (const [k, v] of Object.entries(map) as Array<[ThemeColorKey, string | undefined]>) {
    if (v && v.trim()) out[k] = v.trim();
  }
  return out;
}

/**
 * Build the PUT `/api/console/org/theme` payload from the form state while
 * preserving fields not edited in the form (such as CLI/MCP `stylesheets`).
 */
export function buildOrgThemePayload(
  draft: OrgThemeFormDraft,
  existingConfig: OrgThemeInput | null | undefined,
): OrgThemeInput {
  const cleanDark = cleanColorMap(draft.darkColors);
  const cleanLight = cleanColorMap(draft.lightColors);
  const gFonts = draft.googleFonts
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const fonts: NonNullable<OrgThemeInput["fonts"]> = {};
  if (draft.fontSans.trim()) fonts.sans = draft.fontSans.trim();
  if (draft.fontMono.trim()) fonts.mono = draft.fontMono.trim();
  if (gFonts.length > 0) fonts.googleFonts = gFonts;

  const payload: OrgThemeInput = { appearance: draft.appearance };
  if (draft.appearance === "system") {
    if (Object.keys(cleanDark).length > 0) payload.darkColors = cleanDark;
    if (Object.keys(cleanLight).length > 0) payload.lightColors = cleanLight;
  } else if (draft.appearance === "light") {
    if (Object.keys(cleanLight).length > 0) payload.lightColors = cleanLight;
  } else {
    if (Object.keys(cleanDark).length > 0) payload.darkColors = cleanDark;
  }
  if (Object.keys(fonts).length > 0) payload.fonts = fonts;
  if (draft.radius.trim()) payload.radius = draft.radius.trim();
  if (existingConfig?.stylesheets && existingConfig.stylesheets.length > 0) {
    payload.stylesheets = [...existingConfig.stylesheets];
  }
  if (draft.guidelines.trim()) payload.guidelines = draft.guidelines.trim();
  if (draft.customCss.trim()) payload.customCss = draft.customCss;
  return payload;
}

/**
 * Build `/auth/login?return_to=...` preserving the full query string on deep links.
 */
export function buildLoginReturnUrl(
  pathname: string,
  searchStr: string,
  fallbackParams?: Record<string, string | undefined>,
): string {
  let qs = searchStr ? (searchStr.startsWith("?") ? searchStr : `?${searchStr}`) : "";
  if (!qs && fallbackParams) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(fallbackParams)) {
      if (value) params.set(key, value);
    }
    const serialized = params.toString();
    if (serialized) qs = `?${serialized}`;
  }
  return `/auth/login?return_to=${encodeURIComponent(`${pathname}${qs}`)}`;
}

// ---------------------------------------------------------------------------
// Console path-based routing & legacy query-param redirects
// ---------------------------------------------------------------------------

export const WORKSPACE_VIEW_PATHS = {
  sites: "/",
  inbox: "/inbox",
  starred: "/starred",
  opened: "/opened",
  edited: "/edited",
  all: "/databases",
  mine: "/mine",
  recent: "/recent",
  templates: "/templates",
  unfiled: "/unfiled",
} as const;

export type WorkspaceViewId = keyof typeof WORKSPACE_VIEW_PATHS;
export type WorkspaceRoutePath = (typeof WORKSPACE_VIEW_PATHS)[WorkspaceViewId];

const PATH_TO_WORKSPACE_VIEW = new Map<string, WorkspaceViewId>(
  (Object.entries(WORKSPACE_VIEW_PATHS) as Array<[WorkspaceViewId, WorkspaceRoutePath]>).map(
    ([view, path]) => [path, view],
  ),
);

export interface WorkspaceSearch {
  q?: string;
}

export function validateWorkspaceSearch(search: Record<string, unknown>): WorkspaceSearch {
  const rawQuery = typeof search.q === "string" ? search.q : "";
  return rawQuery.trim() ? { q: rawQuery } : {};
}

export function resolveWorkspaceViewFromPath(pathname: string): WorkspaceViewId {
  const normalized = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return PATH_TO_WORKSPACE_VIEW.get(normalized) ?? "sites";
}

export type LegacyWorkspaceRedirect =
  | { to: "/folders/$folderId"; params: { folderId: string }; search: WorkspaceSearch }
  | { to: WorkspaceRoutePath; search: WorkspaceSearch };

/**
 * Resolve legacy `/?view=...` and `/?folder=...` URLs into clean path routes
 * while preserving the optional `?q=` search filter.
 */
export function resolveLegacyWorkspaceRedirect(
  search: Record<string, unknown>,
): LegacyWorkspaceRedirect | null {
  const q = typeof search.q === "string" && search.q.trim() ? search.q : undefined;
  const preservedSearch: WorkspaceSearch = q ? { q } : {};

  const rawFolder = typeof search.folder === "string" ? search.folder.trim() : "";
  if (rawFolder) {
    return {
      to: "/folders/$folderId",
      params: { folderId: rawFolder },
      search: preservedSearch,
    };
  }

  const rawView = typeof search.view === "string" ? search.view.trim() : "";
  if (rawView && Object.prototype.hasOwnProperty.call(WORKSPACE_VIEW_PATHS, rawView)) {
    const view = rawView as WorkspaceViewId;
    return {
      to: WORKSPACE_VIEW_PATHS[view],
      search: preservedSearch,
    };
  }

  return null;
}

export const SETTINGS_SECTIONS = [
  "general",
  "connect",
  "connections",
  "appearance",
  "extensions",
  "agents",
  "keys",
  "audit",
  "account",
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

const CANONICAL_SETTINGS_SECTION_SET = new Set<string>(SETTINGS_SECTIONS);

export function isCanonicalSettingsSection(value: string | undefined | null): value is SettingsSection {
  return Boolean(value && CANONICAL_SETTINGS_SECTION_SET.has(value));
}

/**
 * Map a settings section slug or legacy `?tab=` value to its canonical path section.
 * Accepts `"organization"` as a legacy alias for `"general"`.
 */
export function resolveSettingsSection(raw: string | undefined | null): SettingsSection | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (trimmed === "organization") return "general";
  return isCanonicalSettingsSection(trimmed) ? trimmed : null;
}

export interface SettingsSectionLoaderPlan {
  fetchBouncerOrgs: boolean;
  fetchOrgMembers: boolean;
  fetchOrgInvitations: boolean;
  fetchBouncerClients: boolean;
  fetchOrgTheme: boolean;
  fetchTemplates: false;
}

/**
 * Route-scoped loader plan for each Settings section so fast sections like
 * `/settings/connections` and `/settings/appearance` skip unrelated Bouncer
 * management calls and Settings never fetches unused templates.
 */
export function settingsSectionLoaderPlan(section: SettingsSection): SettingsSectionLoaderPlan {
  switch (section) {
    case "general":
      return {
        fetchBouncerOrgs: true,
        fetchOrgMembers: true,
        fetchOrgInvitations: true,
        fetchBouncerClients: false,
        fetchOrgTheme: false,
        fetchTemplates: false,
      };
    case "agents":
      return {
        fetchBouncerOrgs: false,
        fetchOrgMembers: false,
        fetchOrgInvitations: false,
        fetchBouncerClients: true,
        fetchOrgTheme: false,
        fetchTemplates: false,
      };
    case "appearance":
      return {
        fetchBouncerOrgs: false,
        fetchOrgMembers: false,
        fetchOrgInvitations: false,
        fetchBouncerClients: false,
        fetchOrgTheme: true,
        fetchTemplates: false,
      };
    case "connect":
    case "connections":
    case "extensions":
    case "keys":
    case "audit":
    case "account":
      return {
        fetchBouncerOrgs: false,
        fetchOrgMembers: false,
        fetchOrgInvitations: false,
        fetchBouncerClients: false,
        fetchOrgTheme: false,
        fetchTemplates: false,
      };
  }
}

export function sectionNeedsServerData(section: SettingsSection): boolean {
  const plan = settingsSectionLoaderPlan(section);
  return (
    plan.fetchBouncerOrgs ||
    plan.fetchOrgMembers ||
    plan.fetchOrgInvitations ||
    plan.fetchBouncerClients ||
    plan.fetchOrgTheme
  );
}

function normalizeHash(hash: string | undefined): string | undefined {
  if (!hash) return undefined;
  const stripped = hash.startsWith("#") ? hash.slice(1) : hash;
  return stripped || undefined;
}

function collectRemainingSearchParams(
  searchStr: string,
  omitKey: string,
): Record<string, string> {
  const params = new URLSearchParams(searchStr);
  params.delete(omitKey);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

export interface LegacySettingsRedirect {
  to: "/settings/$section";
  params: { section: SettingsSection };
  search: Record<string, string>;
  hash?: string;
}

/**
 * Resolve legacy `/settings?tab=...` URLs into `/settings/$section` while preserving
 * extra query parameters (such as `?setup=...`) and URL fragments (such as `#draft=...`).
 */
export function resolveLegacySettingsRedirect(
  searchStr: string,
  hash?: string,
): LegacySettingsRedirect | null {
  const params = new URLSearchParams(searchStr);
  const rawTab = params.get("tab");
  const section = resolveSettingsSection(rawTab);
  if (!section) return null;
  return {
    to: "/settings/$section",
    params: { section },
    search: collectRemainingSearchParams(searchStr, "tab"),
    hash: normalizeHash(hash),
  };
}

export const INSPECTOR_ROUTE_TABS = [
  "records",
  "rules",
  "checkpoints",
  "internals",
  "template",
  "logs",
  "audit",
] as const;
export type InspectorRouteTab = (typeof INSPECTOR_ROUTE_TABS)[number];

const INSPECTOR_ROUTE_TAB_SET = new Set<string>(INSPECTOR_ROUTE_TABS);

export function isInspectorRouteTab(value: string | undefined | null): value is InspectorRouteTab {
  return Boolean(value && INSPECTOR_ROUTE_TAB_SET.has(value));
}

export interface InspectorCollectionSearch {
  collection?: string;
}

export function validateInspectorSearch(search: Record<string, unknown>): InspectorCollectionSearch {
  const rawCollection = typeof search.collection === "string" ? search.collection.trim() : "";
  return rawCollection ? { collection: rawCollection } : {};
}

export type LegacyInspectorRedirect =
  | {
      to: "/databases/$databaseId";
      params: { databaseId: string };
      search: InspectorCollectionSearch;
      hash?: string;
    }
  | {
      to: "/databases/$databaseId/$tab";
      params: { databaseId: string; tab: InspectorRouteTab };
      search: InspectorCollectionSearch;
      hash?: string;
    };

/**
 * Resolve legacy `/databases/$databaseId?tab=...` URLs into clean path routes
 * while preserving `?collection=...` for data filtering.
 */
export function resolveLegacyInspectorRedirect(
  databaseId: string,
  searchStr: string,
  hash?: string,
): LegacyInspectorRedirect | null {
  const params = new URLSearchParams(searchStr);
  const rawTab = params.get("tab")?.trim();
  if (!rawTab || !isInspectorRouteTab(rawTab)) return null;
  const rawCollection = params.get("collection")?.trim();
  const preservedSearch: InspectorCollectionSearch = rawCollection
    ? { collection: rawCollection }
    : {};
  const normalizedHash = normalizeHash(hash);

  if (rawTab === "records") {
    return {
      to: "/databases/$databaseId",
      params: { databaseId },
      search: preservedSearch,
      hash: normalizedHash,
    };
  }

  return {
    to: "/databases/$databaseId/$tab",
    params: { databaseId, tab: rawTab },
    search: preservedSearch,
    hash: normalizedHash,
  };
}

/**
 * Canonicalize any persisted or legacy console `href` (such as inbox event targets
 * like `/?view=all`, `/settings?tab=connections`, or `/databases/db_1?tab=rules`)
 * into its clean path-based equivalent while preserving non-routing query params and hash.
 */
export function canonicalizeConsoleHref(href: string): string {
  if (!href || !href.startsWith("/") || href.startsWith("//") || href.startsWith("/sites/")) {
    return href;
  }
  let parsed: URL;
  try {
    parsed = new URL(href, "https://flamingo.local");
  } catch {
    return href;
  }

  const hashSuffix = parsed.hash || "";

  // 1. Legacy workspace query routing on `/`
  if (parsed.pathname === "/") {
    const searchObj: Record<string, string> = {};
    for (const [k, v] of parsed.searchParams.entries()) searchObj[k] = v;
    const redir = resolveLegacyWorkspaceRedirect(searchObj);
    if (redir) {
      const targetPath =
        redir.to === "/folders/$folderId"
          ? `/folders/${encodeURIComponent(redir.params.folderId)}`
          : redir.to;
      const qs = redir.search.q ? `?${new URLSearchParams({ q: redir.search.q }).toString()}` : "";
      return `${targetPath}${qs}${hashSuffix}`;
    }
    return href;
  }

  // 2. Legacy settings query routing or `/settings/organization` alias
  if (parsed.pathname === "/settings") {
    const redir = resolveLegacySettingsRedirect(parsed.search, parsed.hash);
    if (redir) {
      const qs = new URLSearchParams(redir.search).toString();
      return `/settings/${redir.params.section}${qs ? `?${qs}` : ""}${hashSuffix}`;
    }
    return href;
  }
  if (parsed.pathname === "/settings/organization") {
    return `/settings/general${parsed.search}${hashSuffix}`;
  }

  // 3. Legacy database inspector `?tab=` routing
  const dbMatch = /^\/databases\/([^/]+)$/.exec(parsed.pathname);
  if (dbMatch) {
    const rawDbId = dbMatch[1]!;
    let decodedId = rawDbId;
    try {
      decodedId = decodeURIComponent(rawDbId);
    } catch {
      // Keep raw segment if malformed percent-encoding.
    }
    const redir = resolveLegacyInspectorRedirect(decodedId, parsed.search, parsed.hash);
    if (redir) {
      const encodedDbId = encodeURIComponent(decodedId);
      const targetPath =
        redir.to === "/databases/$databaseId/$tab"
          ? `/databases/${encodedDbId}/${redir.params.tab}`
          : `/databases/${encodedDbId}`;
      const qs = redir.search.collection
        ? `?${new URLSearchParams({ collection: redir.search.collection }).toString()}`
        : "";
      return `${targetPath}${qs}${hashSuffix}`;
    }
  }

  return href;
}
