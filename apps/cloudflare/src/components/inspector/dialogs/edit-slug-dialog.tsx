import { useEffect, useState, type FormEvent } from "react";
import { Link2, Loader2 } from "lucide-react";
import {
  appendSlugSuffix,
  isReservedSubdomain,
  isValidSlug,
  MAX_SLUG_LENGTH,
  SLUG_PATTERN,
} from "@flamingo/protocol";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toastManager } from "@/components/ui/toast";
import { formatApiError } from "@/lib/api-error.ts";
import { resolveDatabaseSiteBaseUrl } from "@/lib/site-url.ts";
import { whilePending } from "@/lib/pending.ts";

function validateClientSlug(raw: string): string | null {
  const candidate = raw.trim().toLowerCase();
  if (!candidate) {
    return "Enter a URL slug.";
  }
  if (!SLUG_PATTERN.test(candidate)) {
    return `Use 1–${MAX_SLUG_LENGTH} lowercase letters, digits, or hyphens, starting and ending with a letter or digit.`;
  }
  if (isReservedSubdomain(candidate)) {
    return `'${candidate}' is reserved by Flamingo. Try '${appendSlugSuffix(candidate, "site")}'.`;
  }
  return null;
}

function buildSlugPreviewUrl(params: {
  orgSlug: string | null;
  siteSubdomainBase: string | null;
  origin: string;
  orgId: string;
  databaseId: string;
  slug: string;
  siteRoute: string | null;
}): string {
  const candidateSlug = params.slug.trim().toLowerCase();
  const previewSlug = isValidSlug(candidateSlug) ? candidateSlug : "your-slug";
  const baseUrl = resolveDatabaseSiteBaseUrl({
    origin: params.origin,
    subdomainBase: params.siteSubdomainBase,
    orgId: params.orgId,
    orgSlug: params.orgSlug,
    databaseId: params.databaseId,
    databaseSlug: previewSlug,
  });
  const cleanRoute = (params.siteRoute ?? "").replace(/^\/+/, "");
  return `${baseUrl}${cleanRoute}`;
}

export function EditSlugDialog({
  open,
  databaseId,
  databaseName,
  orgId,
  orgSlug,
  siteSubdomainBase,
  origin,
  currentSlug,
  siteRoute,
  sessionId,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  databaseId: string;
  databaseName: string;
  orgId: string;
  orgSlug: string | null;
  siteSubdomainBase: string | null;
  origin: string;
  currentSlug: string | null;
  siteRoute: string | null;
  sessionId?: string | null;
  onOpenChange: (open: boolean) => void;
  onSaved: (result: { slug: string; siteUrl: string | null }) => void;
}) {
  const [slugInput, setSlugInput] = useState(currentSlug ?? "");
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSlugInput(currentSlug ?? "");
    setServerError(null);
  }, [open, currentSlug]);

  const normalized = slugInput.trim().toLowerCase();
  const clientError = slugInput.length > 0 ? validateClientSlug(slugInput) : "Enter a URL slug.";
  const unchanged = normalized === (currentSlug ?? "");
  const previewUrl = buildSlugPreviewUrl({
    orgSlug,
    siteSubdomainBase,
    origin,
    orgId,
    databaseId,
    slug: normalized,
    siteRoute,
  });

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (saving || clientError || unchanged) return;
    setServerError(null);
    const sessionHeaders: Record<string, string> = sessionId
      ? { "X-Flamingo-Session-Id": sessionId }
      : {};
    await whilePending(setSaving, async () => {
      try {
        const res = await fetch(`/api/console/sites/${encodeURIComponent(databaseId)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", ...sessionHeaders },
          body: JSON.stringify({ slug: normalized }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          slug?: string | null;
          siteUrl?: string | null;
          error?: { code?: string; message?: string; hint?: string };
        };
        if (!res.ok) {
          setServerError(formatApiError(data, res.status));
          return;
        }
        const nextSlug = typeof data.slug === "string" ? data.slug : normalized;
        const nextSiteUrl = typeof data.siteUrl === "string" ? data.siteUrl : null;
        toastManager.add({
          title: `Updated URL slug to "${nextSlug}"`,
          type: "success",
        });
        onSaved({ slug: nextSlug, siteUrl: nextSiteUrl });
        onOpenChange(false);
      } catch (err) {
        setServerError(err instanceof Error ? err.message : "Network error");
      }
    });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent className="w-[min(94vw,520px)]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Link2 className="size-4 text-primary" />
            <span>Edit URL slug</span>
          </DialogTitle>
          <DialogDescription>
            Customize the short site URL for{" "}
            <strong className="text-foreground">{databaseName}</strong>. Prior slugs stay reserved
            for this database and permanently redirect (<code className="font-mono text-xs">308</code>)
            to the new URL so shared links never break; canonical{" "}
            <code className="font-mono text-xs">/sites/…</code> links also keep working.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="flamingo-edit-slug-input"
              className="block text-xs font-medium text-muted-foreground"
            >
              App slug
            </label>
            <Input
              id="flamingo-edit-slug-input"
              value={slugInput}
              onChange={(e) => {
                setSlugInput(e.target.value);
                if (serverError) setServerError(null);
              }}
              placeholder="ops-hub"
              maxLength={MAX_SLUG_LENGTH}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              disabled={saving}
              autoFocus
            />
            {clientError && slugInput !== (currentSlug ?? "") && (
              <p className="text-xs text-destructive">{clientError}</p>
            )}
          </div>

          <div className="space-y-1.5 rounded-lg border border-border bg-muted/40 px-3 py-2.5">
            <div className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              Resulting site URL
            </div>
            <div className="truncate font-mono text-xs text-foreground">{previewUrl}</div>
            {!orgSlug && (
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                Short links (<code className="font-mono">/s/&lt;org&gt;/{normalized || "slug"}/</code>
                {siteSubdomainBase ? (
                  <>
                    {" "}
                    or <code className="font-mono">https://&lt;org&gt;.{siteSubdomainBase}/{normalized || "slug"}/</code>
                  </>
                ) : null}
                ) activate automatically once this organization has a slug.
              </p>
            )}
          </div>

          {serverError && <Alert variant="destructive">{serverError}</Alert>}

          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>
              Cancel
            </DialogClose>
            <Button type="submit" disabled={saving || Boolean(clientError) || unchanged}>
              {saving ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Saving…</span>
                </>
              ) : (
                <span>Save URL slug</span>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
