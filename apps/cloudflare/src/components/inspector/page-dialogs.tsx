import { useEffect, useState, type FormEvent } from "react";
import { ArrowRight, Globe, Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { MAX_SLUG_LENGTH, SLUG_PATTERN, slugifyName, type PageThemeMode } from "@flamingo/protocol";
import type { ConsolePageSummary } from "@/api/console-databases-api.ts";
import { Alert } from "@/components/ui/alert";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SelectField, type SelectOption } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import { consoleApiError, type ConsoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";

type RouteMode = "auto" | "home" | "custom";

const ROUTE_MODE_OPTIONS: ReadonlyArray<SelectOption<RouteMode>> = [
  { value: "auto", label: "Auto from title" },
  { value: "home", label: "Home page (/)" },
  { value: "custom", label: "Custom slug" },
];
const THEME_OPTIONS: ReadonlyArray<SelectOption<PageThemeMode>> = [
  { value: "inherit", label: "Inherit org theme" },
  { value: "flamingo", label: "Flamingo default" },
  { value: "none", label: "Unstyled / custom" },
];

const escapeHtmlText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function buildStarterHtml(title: string, databaseName: string): string {
  const safe = escapeHtmlText(title.trim() || databaseName || "New Page");
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${safe}</title>
    <link rel="stylesheet" href="/__flamingo/ui.css" />
    <script type="module" src="/__flamingo/ui.js"></script>
  </head>
  <body>
    <main class="fl-page">
      <div class="fl-stack">
        <header class="fl-stack-xs">
          <h1>${safe}</h1>
          <p style="color: var(--muted-foreground);">Live hosted page powered by Flamingo.</p>
        </header>
        <section class="fl-card" style="background: var(--card); border: 1px solid var(--border); border-radius: var(--radius);">
          <div class="fl-card-body fl-stack-sm">
            <h2 class="fl-card-title">Ready to customize</h2>
            <p class="fl-card-description">Inherits your organization's theme colors, fonts, and light/dark appearance.</p>
          </div>
        </section>
      </div>
    </main>
  </body>
</html>`;
}

const previewPageUrl = (siteBaseUrl: string, route: string) =>
  `${siteBaseUrl.endsWith("/") ? siteBaseUrl : `${siteBaseUrl}/`}${route.replace(/^\/+/, "")}`;

function validatePageSlug(raw: string): string | null {
  const clean = raw.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
  if (!clean) return "Enter a URL slug.";
  if (!SLUG_PATTERN.test(clean) || clean.startsWith("__flamingo")) {
    return `Use 1–${MAX_SLUG_LENGTH} lowercase letters, digits, or hyphens, starting and ending with a letter or digit.`;
  }
  return null;
}

async function requestPageApi<T>(
  url: string,
  method: "POST" | "PATCH" | "DELETE",
  sessionId: string | null | undefined,
  body?: Record<string, unknown>,
): Promise<{ ok: true; data: T } | { ok: false; error: ConsoleApiError }> {
  try {
    const res = await fetch(url, {
      method,
      headers: buildSessionHeaders(sessionId, body ? { "Content-Type": "application/json" } : undefined),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    return res.ok ? { ok: true, data: data as T } : { ok: false, error: consoleApiError(data, res.status) };
  } catch (err) {
    return { ok: false, error: { code: null, message: err instanceof Error ? err.message : "Network error", hint: null } };
  }
}

const pageEndpoint = (databaseId: string, pageId?: string) =>
  pageId
    ? `/api/console/databases/${encodeURIComponent(databaseId)}/pages/${encodeURIComponent(pageId)}`
    : `/api/console/databases/${encodeURIComponent(databaseId)}/pages`;

interface PageSettingsState {
  theme: PageThemeMode;
  hideChrome: boolean;
  spaFallback: boolean;
}

function ApiErrorAlert({ error }: { error: ConsoleApiError }) {
  return (
    <Alert variant="destructive">
      <div className="min-w-0 space-y-1">
        <p className="font-medium break-words whitespace-pre-wrap">{error.message}</p>
        {error.hint && <p className="text-xs opacity-90">{error.hint}</p>}
      </div>
    </Alert>
  );
}

function UrlPreviewBox({ label, route, siteBaseUrl }: { label: string; route: string; siteBaseUrl: string }) {
  return (
    <div className="space-y-1 rounded-lg border border-border bg-muted/40 px-3 py-2.5">
      <div className="flex items-center justify-between gap-2 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
        <span className="inline-flex items-center gap-1.5"><Globe className="size-3" />{label}</span>
        <code className="font-mono normal-case text-foreground">{route}</code>
      </div>
      <div className="truncate font-mono text-xs text-foreground">{previewPageUrl(siteBaseUrl, route)}</div>
    </div>
  );
}

function PageSettingsFields({
  idPrefix, settings, disabled, onChange,
}: { idPrefix: string; settings: PageSettingsState; disabled: boolean; onChange: (next: PageSettingsState) => void }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-1.5">
        <label htmlFor={`${idPrefix}-theme`} className="block text-xs font-medium text-muted-foreground">Theme</label>
        <SelectField id={`${idPrefix}-theme`} value={settings.theme} onValueChange={(theme) => onChange({ ...settings, theme })} options={THEME_OPTIONS} disabled={disabled} />
      </div>
      <div className="flex flex-col justify-center gap-2.5 rounded-lg border border-border/80 bg-muted/20 px-3 py-2">
        <label className="flex items-center justify-between gap-2 text-xs text-foreground">
          <span>Hide Flamingo chrome</span>
          <Switch checked={settings.hideChrome} onCheckedChange={(hideChrome) => onChange({ ...settings, hideChrome })} size="sm" disabled={disabled} />
        </label>
        <label className="flex items-center justify-between gap-2 text-xs text-foreground">
          <span>SPA fallback</span>
          <Switch checked={settings.spaFallback} onCheckedChange={(spaFallback) => onChange({ ...settings, spaFallback })} size="sm" disabled={disabled} />
        </label>
      </div>
    </div>
  );
}

function PageDialogFooter({ saving, disabled, idleLabel, busyLabel }: { saving: boolean; disabled: boolean; idleLabel: string; busyLabel: string }) {
  return (
    <DialogFooter>
      <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>Cancel</DialogClose>
      <Button type="submit" disabled={disabled}>
        {saving ? <><Loader2 className="size-4 animate-spin" /><span>{busyLabel}</span></> : <span>{idleLabel}</span>}
      </Button>
    </DialogFooter>
  );
}

interface PageDialogBaseProps {
  databaseId: string;
  sessionId?: string | null;
}

export function CreatePageDialog({
  open, databaseId, databaseName, siteBaseUrl, hasRootPage, sessionId, onOpenChange, onCreated,
}: PageDialogBaseProps & {
  open: boolean; databaseName: string; siteBaseUrl: string; hasRootPage: boolean;
  onOpenChange: (open: boolean) => void; onCreated: (page: ConsolePageSummary) => void;
}) {
  const [title, setTitle] = useState("");
  const [routeMode, setRouteMode] = useState<RouteMode>(hasRootPage ? "auto" : "home");
  const [customSlug, setCustomSlug] = useState("");
  const [settings, setSettings] = useState<PageSettingsState>({ theme: "inherit", hideChrome: false, spaFallback: false });
  const [body, setBody] = useState("");
  const [bodyDirty, setBodyDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ConsoleApiError | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle("");
    setRouteMode(hasRootPage ? "auto" : "home");
    setCustomSlug("");
    setSettings({ theme: "inherit", hideChrome: false, spaFallback: !hasRootPage });
    setBody(buildStarterHtml("", databaseName));
    setBodyDirty(false);
    setError(null);
  }, [open, hasRootPage, databaseName]);

  const autoSlug = title.trim() ? slugifyName(title, "page") : "new-page";
  const normalizedCustom = customSlug.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
  const effectiveRoute = routeMode === "home" ? "/" : routeMode === "auto" ? `/${autoSlug}` : normalizedCustom ? `/${normalizedCustom}` : "/your-slug";
  const customSlugError = routeMode === "custom" ? validatePageSlug(customSlug) : null;
  const canSubmit = !saving && !customSlugError && (routeMode !== "auto" || title.trim().length > 0) && body.trim().length > 0;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setSaving(true);
    setError(null);
    const result = await requestPageApi<ConsolePageSummary>(pageEndpoint(databaseId), "POST", sessionId, {
      body,
      contentType: "text/html; charset=utf-8",
      ...settings,
      ...(title.trim() ? { title: title.trim() } : {}),
      ...(routeMode === "home" ? { route: "/" } : { slug: routeMode === "custom" ? normalizedCustom : autoSlug }),
    });
    setSaving(false);
    if (!result.ok) { setError(result.error); return; }
    toastManager.add({ title: `Created page "${result.data.title || result.data.route}"`, type: "success" });
    onCreated(result.data);
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent className="w-[min(95vw,660px)]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Plus className="size-4 text-primary" /><span>New HTML Page</span></DialogTitle>
          <DialogDescription>Publish a live page to <code className="font-mono text-xs">flamingo:pages</code>.</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="fl-create-page-title" className="block text-xs font-medium text-muted-foreground">
                Title {routeMode === "home" ? "(optional)" : ""}
              </label>
              <Input
                id="fl-create-page-title"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  if (!bodyDirty) setBody(buildStarterHtml(e.target.value, databaseName));
                  if (error) setError(null);
                }}
                placeholder={routeMode === "home" ? "Team Home" : "Q4 Roadmap"}
                disabled={saving}
                autoFocus
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="fl-create-page-route-mode" className="block text-xs font-medium text-muted-foreground">URL Slug</label>
              <SelectField
                id="fl-create-page-route-mode"
                value={routeMode}
                onValueChange={(next) => {
                  setRouteMode(next);
                  if (next === "home") setSettings((s) => ({ ...s, spaFallback: true }));
                  if (error) setError(null);
                }}
                options={ROUTE_MODE_OPTIONS}
                disabled={saving}
              />
            </div>
          </div>
          {routeMode === "custom" && (
            <div className="space-y-1.5">
              <label htmlFor="fl-create-page-slug" className="block text-xs font-medium text-muted-foreground">Custom Slug</label>
              <Input id="fl-create-page-slug" value={customSlug} onChange={(e) => { setCustomSlug(e.target.value); if (error) setError(null); }} placeholder="getting-started" maxLength={MAX_SLUG_LENGTH} autoCapitalize="none" autoCorrect="off" spellCheck={false} disabled={saving} />
              {customSlugError && customSlug.length > 0 && <p className="text-xs text-destructive">{customSlugError}</p>}
            </div>
          )}
          <UrlPreviewBox label="Live Page URL Preview" route={effectiveRoute} siteBaseUrl={siteBaseUrl} />
          <PageSettingsFields idPrefix="fl-create-page" settings={settings} disabled={saving} onChange={setSettings} />
          <div className="space-y-1.5">
            <label htmlFor="fl-create-page-body" className="block text-xs font-medium text-muted-foreground">HTML Body</label>
            <Textarea id="fl-create-page-body" value={body} onChange={(e) => { setBody(e.target.value); setBodyDirty(true); if (error) setError(null); }} rows={8} className="font-mono text-xs" disabled={saving} required />
          </div>
          {error && <ApiErrorAlert error={error} />}
          <PageDialogFooter saving={saving} disabled={!canSubmit} idleLabel="Publish Page" busyLabel="Publishing…" />
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function EditPageDialog({
  page, databaseId, siteBaseUrl, sessionId, onClose, onSaved,
}: PageDialogBaseProps & {
  page: ConsolePageSummary | null; siteBaseUrl: string; onClose: () => void; onSaved: (page: ConsolePageSummary) => void;
}) {
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [settings, setSettings] = useState<PageSettingsState>({ theme: "inherit", hideChrome: false, spaFallback: false });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ConsoleApiError | null>(null);

  const isRootPage = page?.route === "/" || page?.route === "/index.html";
  const initialSlug = page ? page.slug ?? (isRootPage ? "" : page.route.replace(/^\/+|\/+$/g, "")) : "";
  const isEditableSlug = Boolean(page && !isRootPage && !initialSlug.includes("/") && !initialSlug.includes("."));

  useEffect(() => {
    if (!page) return;
    setTitle(page.title ?? "");
    setSlug(initialSlug);
    setSettings({ theme: page.theme, hideChrome: page.hideChrome, spaFallback: page.spaFallback });
    setError(null);
  }, [page, initialSlug]);

  const normalizedSlug = slug.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
  const slugChanged = isEditableSlug && normalizedSlug !== initialSlug;
  const slugError = isEditableSlug && slugChanged ? validatePageSlug(slug) : null;
  const previewRoute = page ? (isEditableSlug && normalizedSlug ? `/${normalizedSlug}` : page.route) : "/";

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!page || saving || slugError) return;
    setSaving(true);
    setError(null);
    const trimmedTitle = title.trim();
    const result = await requestPageApi<ConsolePageSummary>(pageEndpoint(databaseId, page.id), "PATCH", sessionId, {
      ifVersion: page.version,
      ...settings,
      ...(trimmedTitle !== (page.title ?? "") ? { title: trimmedTitle || null } : {}),
      ...(slugChanged ? { slug: normalizedSlug } : {}),
    });
    setSaving(false);
    if (!result.ok) { setError(result.error); return; }
    toastManager.add({ title: `Updated page "${result.data.title || result.data.route}"`, type: "success" });
    onSaved(result.data);
    onClose();
  }

  return (
    <Dialog open={page !== null} onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent className="w-[min(94vw,540px)]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Pencil className="size-4 text-primary" /><span>Edit Page Title &amp; Slug</span></DialogTitle>
          <DialogDescription>Update metadata and routing settings for <code className="font-mono text-xs">{page?.route}</code>.</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="fl-edit-page-title" className="block text-xs font-medium text-muted-foreground">Title</label>
            <Input id="fl-edit-page-title" value={title} onChange={(e) => { setTitle(e.target.value); if (error) setError(null); }} placeholder="Page title" disabled={saving} autoFocus />
          </div>
          {isEditableSlug ? (
            <div className="space-y-1.5">
              <label htmlFor="fl-edit-page-slug" className="block text-xs font-medium text-muted-foreground">URL Slug</label>
              <Input id="fl-edit-page-slug" value={slug} onChange={(e) => { setSlug(e.target.value); if (error) setError(null); }} placeholder="page-slug" maxLength={MAX_SLUG_LENGTH} autoCapitalize="none" autoCorrect="off" spellCheck={false} disabled={saving} />
              {slugError && <p className="text-xs text-destructive">{slugError}</p>}
              <div className="flex items-start gap-2 rounded-lg border border-sky-500/35 bg-sky-500/10 px-3 py-2 text-xs text-sky-900 dark:text-sky-100">
                <ArrowRight className="mt-0.5 size-3.5 shrink-0 text-sky-600 dark:text-sky-300" />
                <span>Changing the slug keeps <code className="font-mono font-medium">/{initialSlug}</code> working forever via a permanent <code className="font-mono">308</code> redirect.</span>
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-border bg-muted/35 px-3 py-2 text-xs text-muted-foreground">
              {isRootPage ? "This is the site's root home page (/) and always serves at the site base URL." : `Route ${page?.route ?? ""} uses a nested or file path and keeps its current route.`}
            </div>
          )}
          <UrlPreviewBox label="Canonical Page URL" route={previewRoute} siteBaseUrl={siteBaseUrl} />
          <PageSettingsFields idPrefix="fl-edit-page" settings={settings} disabled={saving} onChange={setSettings} />
          {error && <ApiErrorAlert error={error} />}
          <PageDialogFooter saving={saving} disabled={saving || Boolean(slugError)} idleLabel="Save Changes" busyLabel="Saving…" />
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function DeletePageAlertDialog({
  page, databaseId, sessionId, onClose, onDeleted,
}: PageDialogBaseProps & {
  page: ConsolePageSummary | null; onClose: () => void; onDeleted: (pageId: string) => void;
}) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<ConsoleApiError | null>(null);

  useEffect(() => { if (page) setError(null); }, [page]);

  async function handleConfirm() {
    if (!page || deleting) return;
    setDeleting(true);
    setError(null);
    const result = await requestPageApi<{ deleted: true; id: string }>(pageEndpoint(databaseId, page.id), "DELETE", sessionId);
    setDeleting(false);
    if (!result.ok) {
      setError(result.error);
      toastManager.add({ title: "Delete failed", description: result.error.message, type: "error" });
      return;
    }
    toastManager.add({ title: `Deleted page "${page.title || page.route}"`, type: "success" });
    onDeleted(page.id);
    onClose();
  }

  return (
    <AlertDialog open={page !== null} onOpenChange={(open) => !open && !deleting && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2"><Trash2 className="size-4 text-rose-600 dark:text-rose-400" /><span>Delete hosted page?</span></AlertDialogTitle>
          <AlertDialogDescription>
            Permanently delete <strong className="text-foreground">{page?.title || page?.route}</strong> (<code className="font-mono text-xs">{page?.route}</code>)? Deleting this page removes its live URL and any prior <code className="font-mono text-xs">308</code> redirects immediately.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && <ApiErrorAlert error={error} />}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={deleting} onClick={() => void handleConfirm()}>
            {deleting ? <><Loader2 className="size-4 animate-spin" /><span>Deleting…</span></> : <span>Delete Page</span>}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
