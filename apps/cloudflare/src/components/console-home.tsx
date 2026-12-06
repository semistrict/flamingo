import { useMemo, useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  Database,
  ExternalLink,
  LayoutTemplate,
  Loader2,
  Plus,
  Search,
} from "lucide-react";
import type { DatabaseTemplateInfo } from "@flamingo/protocol";
import type { ConsoleOverview } from "@/server/console-fns.ts";
import { ConsoleHeader } from "@/components/console-header";
import { CopyButton } from "@/components/copy-button";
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
import { toastManager } from "@/components/ui/toast";

interface ConsoleHomeProps {
  initialOverview: ConsoleOverview;
}

function templateId(t: DatabaseTemplateInfo): string {
  return `${t.orgId}/${t.databaseId}`;
}

function formatApiError(data: unknown, status: number): string {
  if (data && typeof data === "object" && "error" in data) {
    const err = (data as { error?: { message?: string; hint?: string } }).error;
    if (err?.message) {
      return err.hint ? `${err.message} (${err.hint})` : err.message;
    }
  }
  return `Request failed (HTTP ${status})`;
}

export function ConsoleHome({ initialOverview }: ConsoleHomeProps) {
  const [databases, setDatabases] = useState(initialOverview.databases);
  const [newDbIds, setNewDbIds] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState("");

  // Create Database modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [dbName, setDbName] = useState("");
  const [dbTemplate, setDbTemplate] = useState("");
  const [creatingDb, setCreatingDb] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const templates = initialOverview.templates;
  const ownTemplateIds = useMemo(
    () =>
      new Set(
        templates
          .filter((t) => t.orgId === initialOverview.orgId)
          .map((t) => t.databaseId),
      ),
    [templates, initialOverview.orgId],
  );
  const selectedTemplate = templates.find((t) => templateId(t) === dbTemplate) ?? null;

  const filteredDatabases = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return databases;
    return databases.filter(
      (db) => db.name.toLowerCase().includes(q) || db.id.toLowerCase().includes(q),
    );
  }, [databases, filter]);

  function openCreateModal(presetTemplate = "") {
    setDbName("");
    setDbTemplate(presetTemplate);
    setCreateError(null);
    setCreateOpen(true);
  }

  async function handleCreateDatabase(e: FormEvent) {
    e.preventDefault();
    const template = templates.find((t) => templateId(t) === dbTemplate) ?? null;
    const trimmed = dbName.trim() || template?.title || "";
    if (!trimmed || creatingDb) return;

    setCreatingDb(true);
    setCreateError(null);
    try {
      const res = await fetch("/api/console/databases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: trimmed,
          ...(template ? { template: templateId(template) } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = formatApiError(data, res.status);
        setCreateError(msg);
        toastManager.add({ title: "Database creation failed", description: msg, type: "error" });
        return;
      }
      const created = data as { id: string; name: string; createdAt?: string };
      setDatabases((prev) => [
        {
          id: created.id,
          name: created.name,
          createdAt: created.createdAt ?? new Date().toISOString(),
        },
        ...prev,
      ]);
      setNewDbIds((prev) => new Set(prev).add(created.id));
      setCreateOpen(false);
      toastManager.add({
        title: `Created "${created.name}"`,
        description: created.id,
        type: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      setCreateError(msg);
      toastManager.add({ title: "Network error", description: msg, type: "error" });
    } finally {
      setCreatingDb(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      {creatingDb && (
        <div className="animate-flamingo-progress fixed inset-x-0 top-0 z-50 h-0.5" />
      )}

      <ConsoleHeader orgName={initialOverview.name} active="databases" />

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-4 pt-8 pb-16 sm:px-5 sm:pt-10">
        {/* Page Heading */}
        <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">
              Databases
            </h1>
            <p className="text-sm text-muted-foreground">
              {databases.length === 0
                ? `No databases in ${initialOverview.name} yet.`
                : `${databases.length} ${databases.length === 1 ? "database" : "databases"} in ${initialOverview.name}`}
            </p>
          </div>
          <Button onClick={() => openCreateModal()}>
            <Plus className="size-4" />
            <span>New database</span>
          </Button>
        </div>

        {/* Search (shown only when helpful) */}
        {databases.length > 5 && (
          <div className="relative mb-5 max-w-sm">
            <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
            <Input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter databases…"
              aria-label="Filter databases"
              className="pl-9"
            />
          </div>
        )}

        {/* Database Cards */}
        {databases.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-card/40 px-6 py-14 text-center">
            <div className="mb-3 flex size-11 items-center justify-center rounded-xl border border-border bg-card text-primary">
              <Database className="size-5" />
            </div>
            <h2 className="text-base font-semibold text-foreground">
              Create your first database
            </h2>
            <p className="mt-1 max-w-sm text-sm text-muted-foreground">
              Each database gets isolated storage, Security Rules, realtime LiveQuery, and a live
              hosted site.
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
              <Button onClick={() => openCreateModal()}>
                <Plus className="size-4" />
                <span>New database</span>
              </Button>
              {templates.slice(0, 2).map((t) => (
                <Button
                  key={templateId(t)}
                  variant="outline"
                  onClick={() => openCreateModal(templateId(t))}
                >
                  <LayoutTemplate className="size-4" />
                  <span>Start from {t.title}</span>
                </Button>
              ))}
            </div>
          </div>
        ) : filteredDatabases.length === 0 ? (
          <div className="rounded-xl border border-border bg-card/50 px-5 py-10 text-center text-sm text-muted-foreground">
            No databases match &ldquo;{filter}&rdquo;.
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {filteredDatabases.map((db) => {
              const isNew = newDbIds.has(db.id);
              return (
                <div
                  key={db.id}
                  className={`group flex min-w-0 flex-col justify-between gap-4 rounded-xl border p-4 transition-colors sm:p-5 ${
                    isNew
                      ? "border-emerald-500/45 bg-emerald-500/5"
                      : "border-border/85 bg-card/80 hover:border-primary/40 hover:bg-card"
                  }`}
                >
                  <div className="min-w-0 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <Link
                          to="/databases/$databaseId"
                          params={{ databaseId: db.id }}
                          className="truncate text-base font-semibold text-foreground transition-colors hover:text-primary"
                        >
                          {db.name}
                        </Link>
                        {ownTemplateIds.has(db.id) && (
                          <Badge variant="secondary" className="text-[11px]">
                            <LayoutTemplate className="size-3" />
                            Template
                          </Badge>
                        )}
                      </div>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        {db.createdAt.slice(0, 10)}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <code className="truncate font-mono text-xs text-muted-foreground">
                        {db.id}
                      </code>
                      <CopyButton value={db.id} label="Copy" />
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-3">
                    <Button
                      size="sm"
                      variant="secondary"
                      render={
                        <Link
                          to="/databases/$databaseId"
                          params={{ databaseId: db.id }}
                        />
                      }
                    >
                      <span>Open</span>
                      <ArrowRight className="size-3.5" />
                    </Button>
                    <a
                      href={`/sites/${initialOverview.orgId}/${db.id}/`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-primary"
                    >
                      <span>Live site</span>
                      <ExternalLink className="size-3" />
                    </a>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Quiet pointer to Settings */}
        <footer className="mt-auto pt-12">
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-4 text-xs text-muted-foreground">
            <span>MCP, CLI setup, agents, API keys, and organization settings live in Settings.</span>
            <Link
              to="/settings"
              className="inline-flex items-center gap-1 font-medium text-foreground transition-colors hover:text-primary"
            >
              <span>Open Settings</span>
              <ArrowRight className="size-3" />
            </Link>
          </div>
        </footer>
      </main>

      {/* Create Database Dialog */}
      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          if (!open && !creatingDb) setCreateOpen(false);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New database</DialogTitle>
            <DialogDescription>
              Provision an isolated database in{" "}
              <strong className="text-foreground">{initialOverview.name}</strong>.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCreateDatabase} className="space-y-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">Name</span>
              <Input
                value={dbName}
                onChange={(e) => setDbName(e.target.value)}
                placeholder={selectedTemplate?.title ?? "my-app"}
                required={!selectedTemplate}
                disabled={creatingDb}
                autoFocus
              />
            </label>

            {templates.length > 0 && (
              <div className="space-y-1.5">
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-muted-foreground">Start from</span>
                  <select
                    value={dbTemplate}
                    onChange={(e) => setDbTemplate(e.target.value)}
                    disabled={creatingDb}
                    className="h-9 w-full rounded-lg border border-input bg-background/80 px-2.5 text-base text-foreground sm:text-sm"
                  >
                    <option value="">Empty database</option>
                    {templates.map((t) => (
                      <option key={templateId(t)} value={templateId(t)}>
                        Template: {t.title}
                      </option>
                    ))}
                  </select>
                </label>
                {selectedTemplate?.description && (
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {selectedTemplate.description}
                  </p>
                )}
              </div>
            )}

            {createError && <Alert variant="destructive">{createError}</Alert>}

            <DialogFooter>
              <DialogClose render={<Button variant="outline" disabled={creatingDb} />}>
                Cancel
              </DialogClose>
              <Button type="submit" disabled={creatingDb}>
                {creatingDb ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    <span>Creating…</span>
                  </>
                ) : (
                  <>
                    <Plus className="size-4" />
                    <span>Create database</span>
                  </>
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
