import type {
  InboxEvent,
  OrgThemeInput,
  ThemeAppearance,
  ThemeColorKey,
  ThemeColorOverrides,
} from "@flamingo/protocol";
import { INSPECTOR_TABS, type InspectorTab } from "./inspector/inspector-types.ts";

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
// Console path-based routing
// ---------------------------------------------------------------------------

export const DATABASE_SORT_OPTIONS = ["opened", "edited", "newest", "name"] as const;
export type DatabaseSortKey = (typeof DATABASE_SORT_OPTIONS)[number];
export const DEFAULT_DATABASE_SORT: DatabaseSortKey = "opened";

const DATABASE_SORT_SET = new Set<string>(DATABASE_SORT_OPTIONS);

export function normalizeDatabaseSort(raw: unknown): DatabaseSortKey {
  if (typeof raw !== "string") return DEFAULT_DATABASE_SORT;
  const trimmed = raw.trim().toLowerCase();
  return DATABASE_SORT_SET.has(trimmed) ? (trimmed as DatabaseSortKey) : DEFAULT_DATABASE_SORT;
}

export const DATABASE_FILTER_KEYS = ["site", "mine", "recent", "unfiled"] as const;
export type DatabaseFilterKey = (typeof DATABASE_FILTER_KEYS)[number];

const DATABASE_FILTER_SET = new Set<string>(DATABASE_FILTER_KEYS);

export function parseDatabaseFilters(raw: unknown): DatabaseFilterKey[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const present = new Set<DatabaseFilterKey>();
  for (const part of raw.split(",")) {
    const token = part.trim().toLowerCase();
    if (DATABASE_FILTER_SET.has(token)) {
      present.add(token as DatabaseFilterKey);
    }
  }
  return DATABASE_FILTER_KEYS.filter((key) => present.has(key));
}

export function serializeDatabaseFilters(
  filters: readonly DatabaseFilterKey[],
): string | undefined {
  if (filters.length === 0) return undefined;
  const present = new Set(filters);
  const canonical = DATABASE_FILTER_KEYS.filter((key) => present.has(key));
  return canonical.length > 0 ? canonical.join(",") : undefined;
}

export function toggleDatabaseFilter(
  active: readonly DatabaseFilterKey[],
  key: DatabaseFilterKey,
): DatabaseFilterKey[] {
  const present = new Set(active);
  if (present.has(key)) {
    present.delete(key);
  } else {
    present.add(key);
  }
  return DATABASE_FILTER_KEYS.filter((k) => present.has(k));
}

export const WORKSPACE_VIEW_PATHS = {
  databases: "/console",
  inbox: "/console/inbox",
  starred: "/console/starred",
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
  sort?: DatabaseSortKey;
  filter?: string;
}

export function buildWorkspaceSearch(input: {
  q?: string;
  sort?: DatabaseSortKey;
  filters?: readonly DatabaseFilterKey[];
}): WorkspaceSearch {
  const out: WorkspaceSearch = {};
  if (input.q && input.q.trim()) out.q = input.q;
  if (input.sort && input.sort !== DEFAULT_DATABASE_SORT) out.sort = input.sort;
  const serializedFilters = input.filters ? serializeDatabaseFilters(input.filters) : undefined;
  if (serializedFilters) out.filter = serializedFilters;
  return out;
}

export function validateWorkspaceSearch(search: Record<string, unknown>): WorkspaceSearch {
  const out: WorkspaceSearch = {};
  const rawQuery = typeof search.q === "string" ? search.q : "";
  if (rawQuery.trim()) out.q = rawQuery;
  const sort = normalizeDatabaseSort(search.sort);
  if (sort !== DEFAULT_DATABASE_SORT) out.sort = sort;
  const serializedFilters = serializeDatabaseFilters(parseDatabaseFilters(search.filter));
  if (serializedFilters) out.filter = serializedFilters;
  return out;
}

export function resolveWorkspaceViewFromPath(pathname: string): WorkspaceViewId {
  const normalized = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return PATH_TO_WORKSPACE_VIEW.get(normalized) ?? "databases";
}

export const SETTINGS_SECTIONS = [
  "general",
  "connect",
  "connections",
  "appearance",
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
 * `/console/settings/connections` and `/console/settings/appearance` skip unrelated Bouncer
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

export const INSPECTOR_ROUTE_TABS = INSPECTOR_TABS;
export type InspectorRouteTab = InspectorTab;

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
