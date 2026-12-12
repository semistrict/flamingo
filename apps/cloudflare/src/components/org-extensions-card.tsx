import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { Loader2, Plus, Puzzle, RefreshCw, Trash2, Upload } from "lucide-react";
import type { FeaturedExtensionEntry, InstalledExtensionRecord } from "@flamingo/protocol";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { toastManager } from "@/components/ui/toast";

interface OrgExtensionsCardProps {
  orgId: string;
  orgName: string;
  isOrgAdmin: boolean;
}

export function OrgExtensionsCard({ orgId, orgName, isOrgAdmin }: OrgExtensionsCardProps) {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [extensions, setExtensions] = useState<InstalledExtensionRecord[]>([]);
  const [featured, setFeatured] = useState<FeaturedExtensionEntry[]>([]);
  const [sourceUrl, setSourceUrl] = useState("");

  const endpoint = `/v1/orgs/${encodeURIComponent(orgId)}/extensions`;

  const loadExtensions = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(endpoint, { credentials: "same-origin" });
      const data = (await res.json()) as {
        extensions?: InstalledExtensionRecord[];
        featured?: FeaturedExtensionEntry[];
        error?: { message?: string };
      };
      if (!res.ok) {
        throw new Error(data.error?.message || `Failed to load extensions (${res.status})`);
      }
      setExtensions(data.extensions ?? []);
      setFeatured(data.featured ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load org extensions.");
    } finally {
      setLoading(false);
    }
  }, [endpoint]);

  useEffect(() => {
    void loadExtensions();
  }, [loadExtensions]);

  async function installFromSource(source: string) {
    if (!isOrgAdmin || !source.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: source.trim() }),
      });
      const data = (await res.json()) as InstalledExtensionRecord & { error?: { message?: string } };
      if (!res.ok) {
        throw new Error(data.error?.message || `Install failed (${res.status})`);
      }
      setSourceUrl("");
      toastManager.add({
        title: `Installed ${data.name} v${data.version} org-wide`,
        type: "success",
      });
      await loadExtensions();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to install extension.");
    } finally {
      setBusy(false);
    }
  }

  async function handleUrlSubmit(ev: FormEvent) {
    ev.preventDefault();
    await installFromSource(sourceUrl);
  }

  async function handleTarballUpload(ev: ChangeEvent<HTMLInputElement>) {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (!file || !isOrgAdmin) return;
    setBusy(true);
    setError(null);
    try {
      const bytes = await file.arrayBuffer();
      const res = await fetch(endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/gzip" },
        body: bytes,
      });
      const data = (await res.json()) as InstalledExtensionRecord & { error?: { message?: string } };
      if (!res.ok) {
        throw new Error(data.error?.message || `Upload failed (${res.status})`);
      }
      toastManager.add({
        title: `Uploaded ${data.name} v${data.version} org-wide`,
        type: "success",
      });
      await loadExtensions();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to upload extension tarball.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(extId: string) {
    if (!isOrgAdmin) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${endpoint}?id=${encodeURIComponent(extId)}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      const data = (await res.json()) as { removed?: boolean; error?: { message?: string } };
      if (!res.ok) {
        throw new Error(data.error?.message || `Remove failed (${res.status})`);
      }
      toastManager.add({ title: `Removed org extension ${extId}`, type: "info" });
      await loadExtensions();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove extension.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Puzzle className="size-4 text-primary" />
              Organization-Wide Site Extensions
            </CardTitle>
            <CardDescription className="mt-1">
              Extensions installed here automatically mount on every hosted site across{" "}
              <strong className="text-foreground">{orgName}</strong> in opaque-origin sandboxes
              with isolated <code className="font-mono text-xs">ext:&lt;id&gt;</code> Security Rules.
            </CardDescription>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void loadExtensions()}
            disabled={loading || busy}
          >
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>Refresh</span>
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        {!isOrgAdmin && (
          <Alert>
            <div>
              Only organization admins can install or remove org-wide extensions. Database owners
              can still install extensions per database from the Database Inspector.
            </div>
          </Alert>
        )}

        {error && (
          <Alert variant="destructive">
            <div>{error}</div>
          </Alert>
        )}

        {/* Installed Org-Wide Extensions */}
        <div className="space-y-2">
          <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            Installed Org-Wide ({extensions.length})
          </div>
          {loading ? (
            <div className="flex items-center gap-2 rounded-lg border border-border/60 p-4 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              <span>Loading org extensions…</span>
            </div>
          ) : extensions.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border/70 p-4 text-xs text-muted-foreground">
              No org-wide extensions installed yet. Install a featured extension below, paste a
              release <code className="font-mono">.tar.gz</code> URL, upload a packed tarball, or
              push from the CLI.
            </div>
          ) : (
            <div className="space-y-2">
              {extensions.map((ext) => (
                <div
                  key={ext.id}
                  className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border bg-background/50 p-3"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-sm">{ext.name}</span>
                      <Badge variant="outline" className="font-mono text-[10px]">
                        v{ext.version}
                      </Badge>
                      <Badge variant="secondary" className="font-mono text-[10px]">
                        {ext.namespace}
                      </Badge>
                      <span className="font-mono text-[10px] text-muted-foreground">
                        sha256:{ext.sha256.slice(0, 12)}
                      </span>
                    </div>
                    {ext.description && (
                      <p className="text-xs text-muted-foreground">{ext.description}</p>
                    )}
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {ext.manifest.permissions.map((p) => (
                        <Badge key={p} variant="outline" className="font-mono text-[10px]">
                          {p}
                        </Badge>
                      ))}
                    </div>
                  </div>
                  {isOrgAdmin && (
                    <div className="flex items-center gap-1.5">
                      {ext.sourceUrl && (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void installFromSource(ext.sourceUrl!)}
                        >
                          <RefreshCw className="size-3" />
                          <span>Update</span>
                        </Button>
                      )}
                      <Button
                        size="xs"
                        variant="destructive"
                        disabled={busy}
                        onClick={() => void handleRemove(ext.id)}
                      >
                        <Trash2 className="size-3" />
                        <span>Remove</span>
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Featured Catalog */}
        {featured.length > 0 && (
          <div className="space-y-2">
            <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              Featured Releases
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {featured.map((item) => {
                const already = extensions.some((e) => e.id === item.id);
                return (
                  <div
                    key={item.slug}
                    className="flex items-start justify-between gap-3 rounded-lg border border-border/80 bg-card/60 p-3"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-medium text-sm">{item.name}</div>
                      <p className="text-xs text-muted-foreground">{item.description}</p>
                    </div>
                    {isOrgAdmin && (
                      <Button
                        size="xs"
                        variant={already ? "outline" : "default"}
                        disabled={busy}
                        onClick={() => void installFromSource(item.slug)}
                      >
                        {already ? "Reinstall" : "Install"}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Install from URL or Upload .tar.gz */}
        {isOrgAdmin && (
          <div className="space-y-3 border-t border-border/60 pt-4">
            <form onSubmit={handleUrlSubmit} className="flex flex-wrap items-center gap-2">
              <Input
                value={sourceUrl}
                onChange={(e) => setSourceUrl(e.target.value)}
                placeholder="https://github.com/org/repo/releases/download/.../ext.tar.gz"
                disabled={busy}
                className="min-w-0 flex-1 basis-64 font-mono text-xs"
              />
              <Button type="submit" size="sm" disabled={busy || !sourceUrl.trim()}>
                {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
                <span>Install from URL</span>
              </Button>
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-secondary px-3 py-1.5 text-xs font-medium text-secondary-foreground hover:bg-accent">
                <Upload className="size-3.5" />
                <span>Upload .tar.gz</span>
                <input
                  type="file"
                  accept=".tar.gz,.tgz,application/gzip"
                  className="hidden"
                  disabled={busy}
                  onChange={(e) => void handleTarballUpload(e)}
                />
              </label>
            </form>
            <p className="text-xs text-muted-foreground">
              Or push directly from a local extension checkout:{" "}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                npx @semistrict/flamingo extensions push ./my-extension --org-wide
              </code>
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
