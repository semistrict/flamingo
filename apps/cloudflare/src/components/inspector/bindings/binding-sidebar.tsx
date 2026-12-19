import { Loader2, Plus, Terminal } from "lucide-react";
import type { ConsoleBindingInfo } from "@/api/console-databases-api.ts";
import { CopyButton } from "@/components/copy-button";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { TabsList, TabsTrigger } from "@/components/ui/tabs";
import { TypeHealthIcon } from "./binding-detail-card";

export function BindingSidebar({ bindings }: { bindings: readonly ConsoleBindingInfo[] }) {
  return (
    <Card className="h-fit p-3 sm:p-3">
      <TabsList
        aria-label="Stored bindings"
        className="flex h-auto w-full flex-col items-stretch gap-1 border-0 bg-transparent p-0"
      >
        {bindings.map((binding) => (
          <TabsTrigger
            key={binding.name}
            value={binding.name}
            className="flex w-full min-w-0 flex-col items-stretch gap-1 rounded-lg border border-transparent bg-transparent px-3 py-2.5 text-left font-normal whitespace-normal text-foreground hover:border-border/80 hover:bg-muted/50 data-[active]:border-primary/45 data-[active]:bg-primary/10 data-[active]:text-foreground dark:data-[active]:text-foreground"
          >
            <div className="flex items-center justify-between gap-2">
              <code className="truncate font-mono text-xs font-semibold">env.{binding.name}</code>
              <TypeHealthIcon binding={binding} />
            </div>
            <div className="text-[11px] text-muted-foreground">
              {binding.methods.length} {binding.methods.length === 1 ? "method" : "methods"}
            </div>
          </TabsTrigger>
        ))}
      </TabsList>
    </Card>
  );
}

export function BindingsLoadingSkeleton() {
  return (
    <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]" aria-busy="true">
      <Card>
        <CardContent className="space-y-2">
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="h-12 animate-pulse rounded-lg border border-border/70 bg-muted/60"
            />
          ))}
        </CardContent>
      </Card>
      <Card>
        <CardContent className="space-y-3">
          <div className="h-6 w-48 animate-pulse rounded-md bg-muted/60" />
          <div className="h-44 animate-pulse rounded-lg border border-border/70 bg-muted/50" />
        </CardContent>
      </Card>
    </div>
  );
}

export function BindingsEmptyState({ onCreate }: { onCreate: () => void }) {
  return (
    <Card>
      <CardContent className="flex flex-col items-start gap-3 py-4">
        <div className="flex items-center gap-2 text-sm font-medium text-foreground">
          <Terminal className="size-4 text-primary" />
          <span>No stored bindings installed yet</span>
        </div>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Stored bindings live in <code className="font-mono text-xs">flamingo:bindings</code> and
          run as trusted TypeScript classes exposed on{" "}
          <code className="font-mono text-xs">env.&lt;NAME&gt;</code> for agents (
          <code className="font-mono text-xs">code_execute</code>) and pages (
          <code className="font-mono text-xs">db.env()</code>). Create one right here, sync local{" "}
          <code className="font-mono text-xs">bindings/*.ts</code> files with the Flamingo CLI, or
          install one via <code className="font-mono text-xs">bindings_manage</code>.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" onClick={onCreate}>
            <Plus className="size-3.5" />
            <span>New binding</span>
          </Button>
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-1.5">
            <code className="font-mono text-xs text-foreground">
              npx @semistrict/flamingo push
            </code>
            <CopyButton value="npx @semistrict/flamingo push" label="Copy" />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export function DeleteBindingDialog({
  target,
  deleting,
  onOpenChange,
  onConfirm,
}: {
  target: ConsoleBindingInfo | null;
  deleting: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog open={target !== null} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete env.{target?.name ?? ""}?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently removes{" "}
            <code className="font-mono text-xs">flamingo:bindings/{target?.name ?? ""}</code> from
            this database. Agents and hosted pages calling{" "}
            <code className="font-mono text-xs">env.{target?.name ?? ""}</code> will stop working
            until it is reinstalled.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
          <Button type="button" variant="destructive" disabled={deleting} onClick={onConfirm}>
            {deleting && <Loader2 className="size-3.5 animate-spin" />}
            <span>Delete</span>
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
