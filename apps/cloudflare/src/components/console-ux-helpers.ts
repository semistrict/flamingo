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
