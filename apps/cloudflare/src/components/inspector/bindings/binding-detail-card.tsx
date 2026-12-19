import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Code2,
  FileCode2,
  ShieldAlert,
  Terminal,
  Trash2,
} from "lucide-react";
import type { ConsoleBindingInfo } from "@/api/console-databases-api.ts";
import { CopyButton } from "@/components/copy-button";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";

const AMBER_BADGE = "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-200";

export function TypeHealthBadge({ binding }: { binding: ConsoleBindingInfo }) {
  if (binding.inspectError) {
    return (
      <Badge variant="destructive">
        <ShieldAlert className="size-3" /> Compile error
      </Badge>
    );
  }
  if (!binding.types.trim()) {
    return (
      <Badge variant="outline" className={AMBER_BADGE}>
        <AlertTriangle className="size-3" /> Types unavailable
      </Badge>
    );
  }
  if (binding.typeWarnings.length === 0) {
    return (
      <Badge variant="success">
        <CheckCircle2 className="size-3" /> Clean types
      </Badge>
    );
  }
  const n = binding.typeWarnings.length;
  return (
    <Badge variant="outline" className={AMBER_BADGE}>
      <AlertTriangle className="size-3" /> {n} type {n === 1 ? "warning" : "warnings"}
    </Badge>
  );
}

export function TypeHealthIcon({ binding }: { binding: ConsoleBindingInfo }) {
  if (binding.inspectError) {
    return <ShieldAlert className="size-3.5 shrink-0 text-rose-600 dark:text-rose-400" />;
  }
  if (!binding.types.trim() || binding.typeWarnings.length > 0) {
    return <AlertTriangle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-300" />;
  }
  return <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />;
}

export function buildUsageSnippet(binding: ConsoleBindingInfo): string {
  const method = binding.methods[0];
  return method
    ? `const { ${binding.name} } = await db.env();\nconst result = await ${binding.name}.${method}();`
    : `const { ${binding.name} } = await db.env();`;
}

function buildCliRunSnippet(binding: ConsoleBindingInfo, databaseId: string): string {
  const method = binding.methods[0];
  const callExpr = method ? `env.${binding.name}.${method}()` : `env.${binding.name}`;
  return `npx @semistrict/flamingo code run 'export default async (env) => ${callExpr}' --db ${databaseId}`;
}

export function BindingDetailCard({
  binding,
  databaseId,
  onDelete,
}: {
  binding: ConsoleBindingInfo;
  databaseId: string;
  onDelete: (binding: ConsoleBindingInfo) => void;
}) {
  const sourceLines = binding.source ? binding.source.split("\n").length : 0;
  const usageSnippet = buildUsageSnippet(binding);
  const cliRunSnippet = buildCliRunSnippet(binding, databaseId);
  const cliPushSnippet = `npx @semistrict/flamingo bindings push ${binding.name} ./binding.ts --db ${databaseId}`;

  return (
    <Card className="min-w-0">
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="font-mono text-base">env.{binding.name}</CardTitle>
            <TypeHealthBadge binding={binding} />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="destructive"
              aria-label={`Delete binding env.${binding.name}`}
              onClick={() => onDelete(binding)}
            >
              <Trash2 className="size-3" />
              <span>Delete</span>
            </Button>
          </div>
        </div>
        <CardDescription>{binding.description}</CardDescription>
      </CardHeader>

      <CardContent className="min-w-0 space-y-4">
        {binding.inspectError && (
          <Alert variant="destructive">
            <div className="min-w-0 space-y-1">
              <p className="font-medium">Binding could not be compiled or inspected</p>
              <p className="break-words font-mono text-xs">{binding.inspectError}</p>
            </div>
          </Alert>
        )}

        {binding.typeWarnings.length > 0 && (
          <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 text-amber-900 dark:text-amber-100">
            <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold">
              <AlertTriangle className="size-3.5 shrink-0" />
              <span>oxc isolatedDeclarations warnings ({binding.typeWarnings.length})</span>
            </div>
            <ul className="space-y-1 font-mono text-xs leading-relaxed">
              {binding.typeWarnings.map((warning, idx) => (
                <li key={`${idx}-${warning}`} className="break-words">
                  {warning}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="space-y-1.5">
          <div className="text-xs font-medium text-muted-foreground">
            Public Methods ({binding.methods.length})
          </div>
          {binding.methods.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {binding.methods.map((method) => (
                <code
                  key={method}
                  className="inline-flex items-center rounded-md border border-border bg-muted/60 px-2 py-0.5 font-mono text-xs text-foreground"
                >
                  {method}()
                </code>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No public class methods detected.</p>
          )}
        </div>

        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium text-foreground">
              <Terminal className="size-3.5 text-primary" />
              <span>CLI</span>
            </div>
            <CopyButton value={cliRunSnippet} label="Copy run command" copiedLabel="Copied" />
          </div>
          <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-muted/40">
            <pre className="overflow-auto p-3 font-mono text-xs leading-relaxed text-foreground">
              <code>{cliRunSnippet}</code>
            </pre>
          </div>
          <div className="flex max-w-full flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-1.5">
            <code className="min-w-0 break-all font-mono text-[11px] text-muted-foreground">
              {cliPushSnippet}
            </code>
            <CopyButton value={cliPushSnippet} label="Copy update" copiedLabel="Copied" />
          </div>
        </div>

        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium text-foreground">
              <Terminal className="size-3.5 text-primary" />
              <span>Usage</span>
            </div>
            <CopyButton value={usageSnippet} label="Copy snippet" copiedLabel="Copied" />
          </div>
          <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-muted/40">
            <pre className="overflow-auto p-3 font-mono text-xs leading-relaxed text-foreground">
              <code>{usageSnippet}</code>
            </pre>
          </div>
        </div>

        <Separator />

        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium text-foreground">
              <FileCode2 className="size-3.5 text-primary" />
              <span>Extracted Declarations (.d.ts)</span>
              <span className="font-normal text-muted-foreground">oxc isolatedDeclarations</span>
            </div>
            <CopyButton
              value={binding.types}
              label="Copy .d.ts"
              copiedLabel="Copied .d.ts"
              disabled={!binding.types}
            />
          </div>
          <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-muted/40">
            <pre className="max-h-96 overflow-auto p-3.5 font-mono text-xs leading-relaxed text-foreground">
              <code>{binding.types || "// No TypeScript declarations emitted."}</code>
            </pre>
          </div>
        </div>

        {binding.source !== undefined && (
          <details className="group min-w-0 rounded-lg border border-border/80 bg-muted/20">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-foreground select-none hover:bg-muted/40">
              <span className="flex items-center gap-1.5">
                <ChevronRight className="size-3.5 text-muted-foreground transition-transform group-open:rotate-90" />
                <Code2 className="size-3.5 text-muted-foreground" />
                <span>TypeScript Source</span>
              </span>
              <span className="font-mono text-[11px] font-normal text-muted-foreground">
                {sourceLines} {sourceLines === 1 ? "line" : "lines"}
              </span>
            </summary>
            <div className="min-w-0 border-t border-border/70">
              <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
                <span className="truncate font-mono">flamingo:bindings/{binding.name}</span>
                <CopyButton value={binding.source} label="Copy source" copiedLabel="Copied" />
              </div>
              <pre className="max-h-[28rem] overflow-auto p-3.5 font-mono text-xs leading-relaxed text-foreground">
                <code>{binding.source}</code>
              </pre>
            </div>
          </details>
        )}
      </CardContent>
    </Card>
  );
}
