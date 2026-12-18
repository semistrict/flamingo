import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  installInspectorExtension,
  removeInspectorExtension,
  type InspectorOverviewDto,
} from "@/server/inspector-fns.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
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

type InstalledExtensions = NonNullable<InspectorOverviewDto["extensions"]>;

export function ExtensionsDialog({
  open,
  databaseId,
  installedExtensions,
  featuredExtensions,
  onOpenChange,
  onExtensionsChange,
  onInvalidate,
}: {
  open: boolean;
  databaseId: string;
  installedExtensions: InstalledExtensions;
  featuredExtensions: InspectorOverviewDto["featuredExtensions"];
  onOpenChange: (open: boolean) => void;
  onExtensionsChange: Dispatch<SetStateAction<InstalledExtensions>>;
  onInvalidate: () => Promise<void>;
}) {
  const installExtensionFn = useServerFn(installInspectorExtension);
  const removeExtensionFn = useServerFn(removeInspectorExtension);

  const [sourceUrl, setSourceUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) setError(null);
  }, [open]);

  async function handleRemove(extensionId: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await removeExtensionFn({
        data: { databaseId, extensionId },
      });
      if (res.ok) {
        onExtensionsChange((prev) =>
          prev.filter((item) => !(item.scope === "database" && item.id === extensionId)),
        );
        await onInvalidate();
      } else {
        setError(res.error);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleInstall(source: string, clearUrl = false) {
    setBusy(true);
    setError(null);
    try {
      const res = await installExtensionFn({
        data: { databaseId, source },
      });
      if (res.ok) {
        onExtensionsChange((prev) => [
          ...prev.filter((e) => e.id !== res.extension.id),
          res.extension,
        ]);
        if (clearUrl) setSourceUrl("");
        await onInvalidate();
      } else {
        setError(res.error);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        if (next) setError(null);
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Site Extensions</DialogTitle>
          <DialogDescription>
            Isolated extensions mounted on hosted sites in this database. Each runs in its own
            sandbox with data scoped to <code className="font-mono">ext:&lt;id&gt;</code>.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4 py-2">
          {error && (
            <Alert variant="destructive" className="text-xs">
              {error}
            </Alert>
          )}

          <div className="flex flex-col gap-2">
            <div className="text-xs font-medium text-muted-foreground">Installed</div>
            {installedExtensions.length === 0 ? (
              <div className="rounded-md border border-border/70 bg-muted/30 px-3 py-3 text-xs text-muted-foreground">
                No extensions installed yet.
              </div>
            ) : (
              installedExtensions.map((ext) => (
                <div
                  key={`${ext.scope}:${ext.id}`}
                  className="flex items-center justify-between gap-3 rounded-md border border-border bg-card px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-sm font-medium">
                      <span>{ext.name}</span>
                      <Badge variant="secondary" className="font-mono text-[10px]">
                        v{ext.version}
                      </Badge>
                      {ext.scope === "org" && (
                        <Badge variant="outline" className="text-[10px]">
                          Org-wide
                        </Badge>
                      )}
                    </div>
                    <div className="truncate font-mono text-[11px] text-muted-foreground">
                      {ext.namespace} · {ext.sha256.slice(0, 12)}
                    </div>
                  </div>
                  {ext.scope === "database" && (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void handleRemove(ext.id)}
                    >
                      Remove
                    </Button>
                  )}
                </div>
              ))
            )}
          </div>

          {featuredExtensions.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="text-xs font-medium text-muted-foreground">Featured Extensions</div>
              {featuredExtensions.map((feat) => {
                const already = installedExtensions.some((e) => e.id === feat.id);
                return (
                  <div
                    key={feat.slug}
                    className="flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium">{feat.name}</div>
                      <div className="text-xs text-muted-foreground">{feat.description}</div>
                    </div>
                    <Button
                      size="xs"
                      variant={already ? "secondary" : "default"}
                      disabled={busy || already}
                      onClick={() => void handleInstall(feat.slug)}
                    >
                      {already ? "Installed" : "Install"}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex flex-col gap-2">
            <div className="text-xs font-medium text-muted-foreground">
              Install from Release Tarball URL (<code className="font-mono">.tar.gz</code>)
            </div>
            <div className="flex items-center gap-2">
              <Input
                placeholder="https://github.com/org/repo/releases/download/.../ext.tar.gz"
                value={sourceUrl}
                onChange={(e) => setSourceUrl(e.target.value)}
                disabled={busy}
              />
              <Button
                size="sm"
                disabled={busy || !sourceUrl.trim()}
                onClick={() => void handleInstall(sourceUrl.trim(), true)}
              >
                Install
              </Button>
            </div>
            <div className="text-[11px] text-muted-foreground">
              Or push a local extension directly from the CLI:{" "}
              <code className="font-mono">
                npx @semistrict/flamingo extensions push ./extensions/comments --db {databaseId}
              </code>
            </div>
          </div>
        </div>

        <DialogFooter>
          <DialogClose render={<Button variant="outline">Close</Button>} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
