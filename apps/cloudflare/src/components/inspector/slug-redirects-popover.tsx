import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Check, Copy, Link2, Loader2, RefreshCw } from "lucide-react";
import { appendSlugSuffix, isReservedSubdomain, MAX_SLUG_LENGTH, SLUG_PATTERN } from "@flamingo/protocol";
import type { ConsoleDatabaseSlugResponse } from "@/api/console-databases-api.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { toastManager } from "@/components/ui/toast";
import { consoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";
import { resolveDatabaseSiteBaseUrl } from "@/lib/site-url.ts";
import { cn } from "@/lib/utils";

function validateClientSlug(raw: string): string | null {
  const c = raw.trim().toLowerCase();
  if (!c) return "Enter a URL slug.";
  if (!SLUG_PATTERN.test(c)) {
    return `Use 1–${MAX_SLUG_LENGTH} lowercase letters, digits, or hyphens, starting and ending with a letter or digit.`;
  }
  return isReservedSubdomain(c)
    ? `'${c}' is reserved by Flamingo. Try '${appendSlugSuffix(c, "site")}'.`
    : null;
}

function errorText(body: unknown, status: number): string {
  const parsed = consoleApiError(body, status);
  return parsed.hint ? `${parsed.message} ${parsed.hint}` : parsed.message;
}

export interface SlugRedirectsPopoverProps {
  databaseId: string;
  databaseName: string;
  orgId: string;
  orgSlug: string | null;
  siteSubdomainBase: string | null;
  origin: string;
  currentSlug: string | null;
  fallbackUrl: string;
  sessionId?: string | null;
  className?: string;
  onSlugSaved?: (result: { slug: string; siteUrl: string | null }) => void;
}

export function SlugRedirectsPopover({
  databaseId, databaseName, orgId, orgSlug, siteSubdomainBase, origin,
  currentSlug, fallbackUrl, sessionId, className, onSlugSaved,
}: SlugRedirectsPopoverProps) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<ConsoleDatabaseSlugResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [slugInput, setSlugInput] = useState(currentSlug ?? "");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const databaseIdRef = useRef(databaseId);
  databaseIdRef.current = databaseId;

  useEffect(() => { setSlugInput(currentSlug ?? ""); }, [currentSlug]);
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setData(null);
    setLoadError(null);
    setLoading(false);
  }, [databaseId]);
  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const loadSlugDetails = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestedDatabaseId = databaseId;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(requestedDatabaseId)}/slug`, {
        headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
        signal: controller.signal,
      });
      const body = (await res.json().catch(() => null)) as ConsoleDatabaseSlugResponse | null;
      if (controller.signal.aborted || requestedDatabaseId !== databaseIdRef.current) return;
      if (!res.ok) return setLoadError(errorText(body, res.status));
      if (body && body.databaseId === databaseIdRef.current) {
        setData(body);
        setSlugInput(body.slug ?? "");
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError") ||
        requestedDatabaseId !== databaseIdRef.current
      ) {
        return;
      }
      setLoadError(err instanceof Error ? err.message : "Network error");
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setLoading(false);
      }
    }
  }, [databaseId, sessionId]);

  async function handleCopy(key: string, value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      toastManager.add({ title: `Copied ${label}`, type: "success" });
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedKey(null), 1600);
    } catch {
      toastManager.add({ title: "Clipboard copy failed", type: "error" });
    }
  }

  const effectiveSlug = data?.slug ?? currentSlug;
  const effectiveOrgSlug = data ? data.orgSlug : orgSlug;
  const canonicalUrl = data?.canonicalUrl ?? fallbackUrl;
  const aliases = data?.aliases ?? [];
  const normalized = slugInput.trim().toLowerCase();
  const clientError = slugInput.length > 0 ? validateClientSlug(slugInput) : "Enter a URL slug.";
  const unchanged = normalized === (effectiveSlug ?? "");

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (saving || clientError || unchanged) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(databaseId)}`, {
        method: "PATCH",
        headers: buildSessionHeaders(sessionId, { "Content-Type": "application/json", Accept: "application/json" }),
        body: JSON.stringify({ slug: normalized }),
      });
      const body = (await res.json().catch(() => ({}))) as { slug?: string | null; siteUrl?: string | null };
      if (!res.ok) return setSaveError(errorText(body, res.status));
      const nextSlug = typeof body.slug === "string" ? body.slug : normalized;
      const nextSiteUrl = typeof body.siteUrl === "string" ? body.siteUrl : null;
      toastManager.add({ title: `Updated URL slug to "${nextSlug}"`, type: "success" });
      onSlugSaved?.({ slug: nextSlug, siteUrl: nextSiteUrl });
      setData((prev) => (prev ? { ...prev, slug: nextSlug, canonicalUrl: nextSiteUrl ?? prev.canonicalUrl } : prev));
      await loadSlugDetails();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Network error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setSaveError(null);
          void loadSlugDetails();
        } else {
          abortRef.current?.abort();
          abortRef.current = null;
          setLoading(false);
        }
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={`Manage URL slug and redirects for ${databaseName}`}
            title="Manage URL slug and 308 permanent redirects"
            className={cn(
              "inline-flex max-w-[180px] min-w-0 items-center gap-1.5 rounded-md border border-border/80 bg-card/70 px-2 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors outline-none hover:border-primary/40 hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 sm:max-w-[220px]",
              className,
            )}
          />
        }
      >
        <Link2 className="size-3 shrink-0 text-primary" aria-hidden="true" />
        <code className="truncate">{effectiveSlug ? `/${effectiveSlug}` : "set slug"}</code>
      </PopoverTrigger>

      <PopoverContent align="start" className="w-[min(92vw,420px)] space-y-3.5 p-4">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <PopoverTitle className="flex items-center gap-1.5">
              <Link2 className="size-3.5 text-primary" />
              <span>Short URL &amp; redirects</span>
            </PopoverTitle>
            <PopoverDescription>
              Prior slugs stay reserved and permanently redirect (<code className="font-mono">308</code>) so shared links never break.
            </PopoverDescription>
          </div>
          <Button
            type="button" variant="ghost" size="xs" className="size-7 p-0"
            disabled={loading} onClick={() => void loadSlugDetails()}
            aria-label="Refresh slug and redirects"
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
        </div>

        <div className="space-y-1.5 rounded-lg border border-border bg-muted/40 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Canonical URL</span>
            <Button type="button" variant="outline" size="xs" onClick={() => void handleCopy("canonical", canonicalUrl, "canonical URL")}>
              {copiedKey === "canonical" ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3" />}
              <span>{copiedKey === "canonical" ? "Copied" : "Copy"}</span>
            </Button>
          </div>
          <code className="block truncate font-mono text-xs text-foreground">{canonicalUrl}</code>
          {!effectiveOrgSlug && (
            <p className="text-[11px] text-muted-foreground">Short links activate automatically once this organization has a slug.</p>
          )}
        </div>

        <form onSubmit={handleSubmit} className="space-y-2">
          <label htmlFor={`slug-popover-input-${databaseId}`} className="block text-xs font-medium text-muted-foreground">
            Database slug
          </label>
          <div className="flex items-center gap-2">
            <Input
              id={`slug-popover-input-${databaseId}`}
              value={slugInput}
              onChange={(e) => { setSlugInput(e.target.value); if (saveError) setSaveError(null); }}
              placeholder="ops-hub"
              maxLength={MAX_SLUG_LENGTH}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              disabled={saving}
              className="h-8 font-mono text-xs"
            />
            <Button type="submit" size="sm" disabled={saving || Boolean(clientError) || unchanged}>
              {saving ? <Loader2 className="size-3.5 animate-spin" /> : "Save"}
            </Button>
          </div>
          {clientError && slugInput !== (effectiveSlug ?? "") && <p className="text-xs text-destructive">{clientError}</p>}
          {saveError && <Alert variant="destructive">{saveError}</Alert>}
        </form>

        <div className="space-y-2 border-t border-border pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">Permanent redirects</span>
            <span className="text-[11px] text-muted-foreground">{aliases.length}</span>
          </div>
          {loadError ? (
            <Alert variant="destructive">{loadError}</Alert>
          ) : loading && !data ? (
            <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              <span>Loading redirects…</span>
            </div>
          ) : aliases.length === 0 ? (
            <p className="text-xs text-muted-foreground">No prior slugs yet. Renaming keeps old links redirecting automatically.</p>
          ) : (
            <ul className="max-h-40 space-y-1.5 overflow-y-auto pr-0.5">
              {aliases.map((alias) => {
                const aliasUrl = effectiveOrgSlug
                  ? resolveDatabaseSiteBaseUrl({ origin, subdomainBase: siteSubdomainBase, orgId, orgSlug: effectiveOrgSlug, databaseId, databaseSlug: alias })
                  : `/${alias}`;
                const key = `alias:${alias}`;
                return (
                  <li key={alias} className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <code className="truncate font-mono text-xs text-foreground">/{alias}</code>
                      <Badge variant="secondary" className="shrink-0 px-2 py-0 text-[10px]">308 Permanent</Badge>
                    </div>
                    {effectiveOrgSlug && (
                      <Button
                        type="button" variant="ghost" size="xs" className="size-6 p-0"
                        aria-label={`Copy redirect link for /${alias}`} title={`Copy ${aliasUrl}`}
                        onClick={() => void handleCopy(key, aliasUrl, `redirect link /${alias}`)}
                      >
                        {copiedKey === key ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3" />}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
