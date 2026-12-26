import { doNames, type OrgThemeRecord } from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import type { ServerTiming } from "../../lib/server-timing.ts";
import { defaultEdgeCache } from "../../object-edge-cache.ts";

export interface OrgThemeState {
  record: OrgThemeRecord | null;
  version: number;
}

/** The request a theme is loaded for: its zone's cache keeps it. */
export interface ThemeRequest {
  origin: string;
  ctx?: ExecutionContext;
}

const MAX_KEPT_THEMES = 200;
/** A version never changes; this only bounds how long one stays that nobody uses. */
const EDGE_CACHE_CONTROL = "public, max-age=2592000, immutable";

const kept = new Map<string, OrgThemeState>();

/** The organization's theme as it is now, kept for the page the shell is about to frame. */
export async function loadTheme(env: Env, orgId: string, request: ThemeRequest, timing: ServerTiming): Promise<OrgThemeState> {
  const state = await timing.measure(
    "theme",
    () => env.ORG_DO.getByName(doNames.org(orgId)).getOrgThemeState() as Promise<OrgThemeState>,
  );
  keep(orgId, state, request);
  return state;
}

/**
 * The theme of a page, whose URL names the version. Shells have seen that version, so it is near,
 * except in a location that has not shown the organization's sites lately: that one asks the
 * organization, whose theme may be newer by then.
 */
export async function loadThemeVersion(
  env: Env,
  orgId: string,
  version: number,
  request: ThemeRequest,
  timing: ServerTiming,
): Promise<OrgThemeState> {
  if (version === 0) return { record: null, version };
  const known = kept.get(themeKey(orgId, version)) ?? (await timing.measure("theme-cache", () => readEdge(orgId, version, request)));
  if (!known) return loadTheme(env, orgId, request, timing);
  remember(themeKey(orgId, version), known);
  return known;
}

function keep(orgId: string, state: OrgThemeState, { origin, ctx }: ThemeRequest): void {
  const key = themeKey(orgId, state.version);
  if (state.version === 0 || kept.has(key)) return;
  remember(key, state);
  const written = defaultEdgeCache()
    ?.put(edgeUrl(origin, key), Response.json(state, { headers: { "Cache-Control": EDGE_CACHE_CONTROL } }))
    .catch(() => {});
  if (written) ctx?.waitUntil(written);
}

async function readEdge(orgId: string, version: number, { origin }: ThemeRequest): Promise<OrgThemeState | null> {
  try {
    const cached = await defaultEdgeCache()?.match(edgeUrl(origin, themeKey(orgId, version)));
    return cached ? await cached.json<OrgThemeState>() : null;
  } catch {
    return null;
  }
}

function remember(key: string, state: OrgThemeState): void {
  kept.delete(key);
  kept.set(key, state);
  if (kept.size > MAX_KEPT_THEMES) kept.delete(kept.keys().next().value!);
}

const themeKey = (orgId: string, version: number) => `${orgId}/${version}`;
const edgeUrl = (origin: string, key: string) => `${origin}/__flamingo_cache/themes/${key}`;
