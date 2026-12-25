import { fromBase64 } from "@flamingo/core";
import {
  doNames,
  FlamingoError,
  resolveOrgTheme,
  toFlamingoError,
  type AuthContext,
} from "@flamingo/protocol";
import { orgMemberOnly } from "../auth.ts";
import type { Env } from "../env.ts";
import { assetStore } from "../asset-store.ts";
import { contentCacheControl } from "../content-cache.ts";
import { InFlight } from "../in-flight.ts";
import type { DatabaseSitePreviewState } from "../dos/org-do.ts";
import { previewPage } from "./preview.ts";
import type { PreviewBrowserLauncher } from "./preview-browser.ts";

const SITE_PREVIEW_WIDTH = 1280;
const SITE_PREVIEW_HEIGHT = 800;
const SITE_PREVIEW_WAIT_MS = 500;

/** Deduplicate concurrent Chromium renders for the same database + version within one isolate. */
const renders = new InFlight<Uint8Array<ArrayBuffer>>();

function pngResponse(
  body: BodyInit,
  opts: { etag?: string; cacheControl: string; cacheStatus: "HIT" | "MISS" | "STALE" },
): Response {
  const headers = new Headers({
    "Content-Type": "image/png",
    "Cache-Control": opts.cacheControl,
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Site-Preview-Cache": opts.cacheStatus,
  });
  if (opts.etag) headers.set("ETag", opts.etag);
  return new Response(body, { status: 200, headers });
}

/**
 * Serve the PNG thumbnail of a database's hosted site for the console home page: the one a client
 * submitted (`submitSitePreview`), or else one rendered on demand in this server's browser
 * (`previewPage`). Either is kept in R2 for the current site revision + org theme version. Without a
 * newer one, such as on a server with no browser, an older one is still served.
 *
 * The screenshot is the database's content: the database names where it is stored and the key it
 * is stored under (always a customer key; a legacy preview stored without one is never served),
 * and refuses both once its key is revoked.
 */
export async function renderOrServeSitePreview(input: {
  env: Env;
  origin: string;
  auth: AuthContext;
  databaseId: string;
  ifNoneMatch?: string | null;
  forceRefresh?: boolean;
  launcher?: PreviewBrowserLauncher;
}): Promise<Response> {
  const { env, origin, auth, databaseId, ifNoneMatch, forceRefresh = false, launcher } = input;
  // Shared thumbnails are rendered with non-guest member permissions.
  orgMemberOnly(auth);
  const orgStub = env.ORG_DO.getByName(doNames.org(auth.orgId));
  const state = (await orgStub.getDatabaseSitePreviewState(databaseId)) as DatabaseSitePreviewState | null;

  if (!state || !state.hasSite) {
    throw new FlamingoError("NOT_FOUND", `Database '${databaseId}' does not have a hosted site.`);
  }
  const dbStub = env.DATABASE_DO.getByName(doNames.site(auth.orgId, databaseId));
  // A database does not tell the organization a route derived from its pages (other than `/`):
  // ask the database itself (the route is used here, never stored).
  const siteRoute = state.siteRoute ?? (await dbStub.siteEntryRoute());
  if (!siteRoute) {
    throw new FlamingoError("NOT_FOUND", `Database '${databaseId}' does not have a hosted site.`);
  }

  // Always verify the requesting console user is allowed to read the site's entry route.
  const routePath = siteRoute.replace(/^\/+/, "");
  let resolved;
  try {
    resolved = await dbStub.resolveSitePage(auth, routePath);
  } catch (err) {
    throw toFlamingoError(err);
  }
  if (!resolved) {
    throw new FlamingoError("NOT_FOUND", `Database '${databaseId}' does not have a matching site page.`);
  }

  const cacheControl = contentCacheControl();
  const expectedVersion = state.expectedPreviewVersion ?? `member-v1-v0-t${state.orgThemeVersion}`;
  const etag = `"${state.shownPreviewVersion ?? expectedVersion}"`;
  const isCurrent = state.sitePreviewKey !== null && state.sitePreviewVersion === expectedVersion;
  // What someone submitted for the site as it is now stays: no rendering takes its place.
  const renderAnew = forceRefresh && !(isCurrent && state.sitePreviewSource === "submitted");

  if (!renderAnew && isCurrent && ifNoneMatch === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Cache-Control": cacheControl,
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  }

  const store = assetStore(env);
  /** The stored screenshot (any version), or `null` when there is none the database lets us serve. */
  const readStored = async () => {
    if (!state.sitePreviewKey) return null;
    const ref = await dbStub.storedSitePreviewObject({
      objectKey: state.sitePreviewKey,
      keyId: state.sitePreviewKeyId,
      source: state.sitePreviewSource,
    });
    return ref ? store.get(ref) : null;
  };

  // Fast path: fresh cached PNG already in R2.
  if (!renderAnew && isCurrent) {
    const cached = await readStored();
    if (cached?.body) {
      return pngResponse(cached.body, {
        etag,
        cacheControl,
        cacheStatus: "HIT",
      });
    }
  }

  const resolvedTheme = resolveOrgTheme(state.orgThemeRecord);
  const colorScheme = resolvedTheme.appearance === "light" ? "light" : "dark";
  const render = async () => {
    const result = await previewPage(
      env,
      origin,
      // A sealed preview cookie requires a non-empty UID. Use a reserved synthetic
      // principal, independent of the requester, with roles pinned on every refresh.
      {
        orgId: auth.orgId,
        uid: "flamingo:site-preview",
        principalType: "user",
        issuer: null,
        member: { id: "flamingo:site-preview", roles: [], siteGrants: [databaseId] },
        siteRoles: ["member"],
        roleSimulation: {
          roles: ["member"],
          authorizedByUid: "flamingo:site-preview",
          authorizedByPrincipalType: "service",
        },
        enforceRules: true,
        agent: null,
        session: null,
        claims: {},
        scopes: ["data:read"],
      },
      {
        siteId: databaseId,
        route: siteRoute,
        device: "desktop",
        width: SITE_PREVIEW_WIDTH,
        height: SITE_PREVIEW_HEIGHT,
        deviceScaleFactor: 1,
        fullPage: false,
        colorScheme,
        waitMs: SITE_PREVIEW_WAIT_MS,
        hideChrome: true,
      },
      launcher,
    );
    const pngBytes = fromBase64(result.screenshotBase64);
    // Where and under which key, asked right before writing (its current data key).
    const target = await dbStub.sitePreviewObject("rendered");
    await store.put(target.ref, pngBytes, { contentType: "image/png" });
    await orgStub.setDatabaseSitePreview({
      databaseId,
      objectKey: target.ref.objectKey,
      keyId: target.keyId,
      previewVersion: expectedVersion,
      source: "rendered",
    });
    return pngBytes;
  };

  try {
    // A forced refresh asks for a new screenshot, so it never takes one already under way.
    const pngBytes = await (renderAnew
      ? render()
      : renders.run(`${auth.orgId}:${databaseId}:${expectedVersion}`, render));
    return pngResponse(pngBytes, {
      etag,
      cacheControl,
      cacheStatus: "MISS",
    });
  } catch (err) {
    // If Chromium is unavailable or transiently rate-limited, fall back to a stale R2 screenshot when present.
    if (!renderAnew && state.sitePreviewKey) {
      const stale = await readStored().catch(() => null);
      if (stale?.body) {
        return pngResponse(stale.body, {
          cacheControl: "no-store",
          cacheStatus: "STALE",
        });
      }
    }
    throw toFlamingoError(err);
  }
}
