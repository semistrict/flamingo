import {
  doNames,
  FlamingoError,
  resolveOrgTheme,
  toFlamingoError,
  type AuthContext,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { assetStore } from "../asset-store.ts";
import { contentCacheControl } from "../content-cache.ts";
import type { DatabaseSitePreviewState } from "../dos/org-do.ts";
import { previewPage, type PreviewBrowserLauncher } from "./preview.ts";

const SITE_PREVIEW_WIDTH = 1280;
const SITE_PREVIEW_HEIGHT = 800;
const SITE_PREVIEW_WAIT_MS = 500;
/** How a plain database's preview is cached (an encrypting database's is revalidated on every use). */
const PLAIN_CACHE_CONTROL = "private, max-age=300, stale-while-revalidate=3600";

/** Deduplicate concurrent Chromium renders for the same database + version within one isolate. */
const inflightRenders = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();

export { sitePreviewObjectKey } from "../dos/database-objects.ts";

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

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
 * Serve an R2-cached PNG thumbnail of a database's hosted site for the console home page,
 * rendering on-demand via Cloudflare Browser Rendering (`previewPage`) whenever no fresh
 * screenshot exists for the current site revision + org theme version.
 *
 * The screenshot is the database's content: the database names where it is stored and the key it
 * is stored under (a database that encrypts its data stores it under a customer key, and never
 * serves one stored without), and refuses both once its key is revoked.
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
  const orgStub = env.ORG_DO.getByName(doNames.org(auth.orgId));
  const state = (await orgStub.getDatabaseSitePreviewState(databaseId)) as DatabaseSitePreviewState | null;

  if (!state || !state.hasSite) {
    throw new FlamingoError("NOT_FOUND", `Database '${databaseId}' does not have a hosted site.`);
  }
  const dbStub = env.DATABASE_DO.getByName(doNames.database(auth.orgId, databaseId));
  // A database that encrypts its data does not tell the organization a route derived from its
  // pages: ask the database itself (the route is used here, never stored).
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

  const cacheControl = contentCacheControl(resolved.encryptsData, PLAIN_CACHE_CONTROL);
  const expectedVersion = state.expectedPreviewVersion ?? `v0-t${state.orgThemeVersion}`;
  const etag = `"${expectedVersion}"`;

  if (!forceRefresh && state.sitePreviewVersion === expectedVersion && ifNoneMatch === etag) {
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
    const ref = await dbStub.storedSitePreviewObject({ objectKey: state.sitePreviewKey, keyId: state.sitePreviewKeyId });
    return ref ? store.get(ref) : null;
  };

  // Fast path: fresh cached PNG already in R2.
  if (!forceRefresh && state.sitePreviewKey && state.sitePreviewVersion === expectedVersion) {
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
  const inflightKey = `${auth.orgId}:${databaseId}:${expectedVersion}:${forceRefresh ? "refresh" : "std"}`;

  try {
    let renderPromise = !forceRefresh ? inflightRenders.get(inflightKey) : undefined;
    if (!renderPromise) {
      renderPromise = (async () => {
        try {
          const result = await previewPage(
            env,
            origin,
            auth,
            {
              databaseId,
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
          const pngBytes = base64ToBytes(result.screenshotBase64);
          // Where and under which key, asked right before writing (the database may have started encrypting).
          const target = await dbStub.sitePreviewObject();
          await store.put(target.ref, pngBytes, { contentType: "image/png" });
          await orgStub.setDatabaseSitePreview({
            databaseId,
            objectKey: target.ref.objectKey,
            keyId: target.keyId,
            previewVersion: expectedVersion,
          });
          // Written without a key, the database may have started encrypting meanwhile, and already
          // dropped the plaintext preview it had: if so, this one goes too (it would never be served).
          // Asked after recording it, so either this sees the database encrypting or its drop sees it.
          if (target.keyId === null) {
            const servable = await dbStub.storedSitePreviewObject({ objectKey: target.ref.objectKey, keyId: null });
            if (!servable) await orgStub.dropPlaintextSitePreview(databaseId);
          }
          return pngBytes;
        } finally {
          if (inflightRenders.get(inflightKey) === renderPromise) {
            inflightRenders.delete(inflightKey);
          }
        }
      })();

      inflightRenders.set(inflightKey, renderPromise);
    }

    const pngBytes = await renderPromise;
    return pngResponse(pngBytes, {
      etag,
      cacheControl,
      cacheStatus: "MISS",
    });
  } catch (err) {
    // If Chromium is unavailable or transiently rate-limited, fall back to a stale R2 screenshot when present.
    if (!forceRefresh && state.sitePreviewKey) {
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
