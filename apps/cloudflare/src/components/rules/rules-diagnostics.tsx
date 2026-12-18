import { CheckCircle2, Loader2 } from "lucide-react";
import type { RulesDiagnostic } from "@flamingo/protocol";
import { formatPosition, type JumpToLine } from "./rules-helpers";

export interface DiagnosticsListProps {
  diagnostics: RulesDiagnostic[];
  analyzing: boolean;
  onJump: JumpToLine;
}

export function DiagnosticsList({ diagnostics, analyzing, onJump }: DiagnosticsListProps) {
  if (diagnostics.length === 0) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {analyzing ? (
          <>
            <Loader2 className="size-3 animate-spin" />
            Checking…
          </>
        ) : (
          <>
            <CheckCircle2 className="size-3 text-primary" />
            No problems
          </>
        )}
      </p>
    );
  }
  return (
    <ul className="divide-y divide-border/60 overflow-hidden rounded-lg border border-destructive/40 bg-destructive/10 text-xs">
      {diagnostics.map((d, idx) => {
        const position = formatPosition(d);
        return (
          <li key={`${idx}-${position}-${d.message}`}>
            <button
              type="button"
              disabled={d.line === undefined}
              onClick={() => d.line !== undefined && onJump(d.line, d.column)}
              className="flex w-full items-baseline gap-2 px-3 py-1.5 text-left text-foreground transition-colors enabled:hover:bg-destructive/10"
            >
              {position && (
                <span className="shrink-0 font-mono text-destructive tabular-nums">{position}</span>
              )}
              <span>{d.message}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
