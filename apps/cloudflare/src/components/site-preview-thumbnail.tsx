import { useEffect, useRef, useState, type MouseEvent } from "react";
import { ExternalLink, Globe, RefreshCw } from "lucide-react";

const MAX_CONCURRENT_RENDERS = 2;

let activeUncachedRenders = 0;
const renderWaiters: Array<() => void> = [];

function acquireRenderSlot(): Promise<() => void> {
  return new Promise((resolve) => {
    const grant = () => {
      activeUncachedRenders += 1;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        activeUncachedRenders = Math.max(0, activeUncachedRenders - 1);
        const next = renderWaiters.shift();
        if (next) next();
      });
    };

    if (activeUncachedRenders < MAX_CONCURRENT_RENDERS) {
      grant();
    } else {
      renderWaiters.push(grant);
    }
  });
}

export interface SitePreviewThumbnailProps {
  databaseId: string;
  databaseName: string;
  siteHref: string;
  siteRoute: string | null;
  previewVersion: string | null;
  previewCached: boolean;
  onOpen?: () => void;
}

function buildPreviewUrl(databaseId: string, version: string | null, refreshNonce: number): string {
  const params = new URLSearchParams();
  if (version) params.set("v", version);
  if (refreshNonce > 0) {
    params.set("refresh", "1");
    params.set("r", String(refreshNonce));
  }
  const qs = params.toString();
  return `/api/console/databases/${encodeURIComponent(databaseId)}/site-preview${qs ? `?${qs}` : ""}`;
}

export function SitePreviewThumbnail({
  databaseId,
  databaseName,
  siteHref,
  siteRoute,
  previewVersion,
  previewCached,
  onOpen,
}: SitePreviewThumbnailProps) {
  const [refreshNonce, setRefreshNonce] = useState(0);
  const needsRenderSlot = !previewCached || refreshNonce > 0;
  const [slotReady, setSlotReady] = useState(!needsRenderSlot);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const releaseRef = useRef<(() => void) | null>(null);

  function releaseSlot() {
    releaseRef.current?.();
    releaseRef.current = null;
  }

  useEffect(() => {
    let cancelled = false;

    if (!needsRenderSlot) {
      setSlotReady(true);
      return;
    }

    setSlotReady(false);
    void acquireRenderSlot().then((release) => {
      if (cancelled) {
        release();
        return;
      }
      releaseRef.current = release;
      setSlotReady(true);
    });

    return () => {
      cancelled = true;
      releaseSlot();
    };
  }, [databaseId, previewVersion, needsRenderSlot, refreshNonce]);

  const imgSrc = slotReady ? buildPreviewUrl(databaseId, previewVersion, refreshNonce) : null;

  // Catch images that already finished loading (or failed) from browser cache before React attached onLoad/onError.
  useEffect(() => {
    const img = imgRef.current;
    if (!img || !imgSrc) return;
    if (img.complete) {
      if (img.naturalWidth > 0) {
        setLoadedSrc(imgSrc);
      } else {
        setFailedSrc(imgSrc);
      }
      releaseSlot();
    }
  }, [imgSrc]);

  const isError = Boolean(imgSrc && failedSrc === imgSrc);
  const isLoaded = Boolean(imgSrc && loadedSrc === imgSrc);
  // Cached R2 screenshots paint immediately on SSR/reload without flashing a "Rendering preview…" overlay.
  const showRenderingOverlay = !isError && !isLoaded && needsRenderSlot;
  const imgVisible = isLoaded || (!needsRenderSlot && !isError);

  function handleLoad() {
    if (imgSrc) setLoadedSrc(imgSrc);
    releaseSlot();
  }

  function handleError() {
    if (imgSrc) setFailedSrc(imgSrc);
    releaseSlot();
  }

  function handleRefresh(e: MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    e.stopPropagation();
    setRefreshNonce((n) => n + 1);
  }

  return (
    <div className="group/preview relative aspect-[16/10] w-full overflow-hidden border-b border-border/70 bg-muted/35">
      <a
        href={siteHref}
        target="_blank"
        rel="noreferrer"
        onClick={onOpen}
        aria-label={`Open live site for ${databaseName}`}
        className="block size-full outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
      >
        {isError ? (
          <div className="flex size-full flex-col items-center justify-center gap-2 bg-gradient-to-br from-muted/50 via-card/70 to-background/80 px-4 text-center">
            <div className="flex size-9 items-center justify-center rounded-lg border border-border/80 bg-card/80 text-muted-foreground transition-colors group-hover/preview:border-primary/40 group-hover/preview:text-primary">
              <Globe className="size-4" />
            </div>
            <div className="space-y-0.5">
              <p className="text-xs font-medium text-foreground/90">Hosted site</p>
              <p className="font-mono text-[11px] text-muted-foreground">
                {siteRoute && siteRoute !== "/" ? siteRoute : "/"}
              </p>
            </div>
          </div>
        ) : (
          <>
            {showRenderingOverlay && (
              <div className="absolute inset-0 flex flex-col justify-between bg-gradient-to-br from-muted/55 via-card/80 to-muted/35 p-3">
                <div className="flex items-center gap-1.5 opacity-60">
                  <span className="size-2 rounded-full bg-border" />
                  <span className="size-2 rounded-full bg-border" />
                  <span className="size-2 rounded-full bg-border" />
                </div>
                <div className="mx-auto flex items-center gap-1.5 rounded-full border border-border/70 bg-background/65 px-2.5 py-1 text-[11px] text-muted-foreground backdrop-blur-xs">
                  <Globe className="size-3 animate-pulse text-primary/80" />
                  <span>Rendering preview…</span>
                </div>
                <div className="h-1.5 w-1/3 rounded-full bg-border/50" />
              </div>
            )}

            {imgSrc && (
              <img
                ref={imgRef}
                src={imgSrc}
                alt={`${databaseName} live site preview`}
                loading={needsRenderSlot ? "eager" : "lazy"}
                decoding="async"
                onLoad={handleLoad}
                onError={handleError}
                className={`size-full object-cover object-top transition-all duration-300 group-hover/preview:scale-[1.02] ${
                  imgVisible ? "opacity-100" : "opacity-0"
                }`}
              />
            )}
          </>
        )}

        {/* Subtle bottom-right open cue on hover */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-end bg-gradient-to-t from-black/55 via-black/15 to-transparent p-2.5 opacity-0 transition-opacity duration-200 group-hover/preview:opacity-100">
          <span className="inline-flex items-center gap-1 rounded-md border border-white/15 bg-background/85 px-2 py-0.5 text-[11px] font-medium text-foreground shadow-sm backdrop-blur-xs">
            <span>Open site</span>
            <ExternalLink className="size-3" />
          </span>
        </div>
      </a>

      {/* Quiet manual refresh button (hover / focus) */}
      {!showRenderingOverlay && (
        <button
          type="button"
          onClick={handleRefresh}
          title="Refresh site preview"
          aria-label={`Refresh site preview for ${databaseName}`}
          className="absolute top-2 right-2 inline-flex size-6 items-center justify-center rounded-md border border-border/70 bg-background/80 text-muted-foreground opacity-0 shadow-xs backdrop-blur-xs transition-all hover:border-primary/50 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/preview:opacity-100 [@media(hover:none)]:opacity-80"
        >
          <RefreshCw className="size-3" />
        </button>
      )}
    </div>
  );
}
