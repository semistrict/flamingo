import type { ConsoleBindingInfo } from "@/api/console-databases-api.ts";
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
