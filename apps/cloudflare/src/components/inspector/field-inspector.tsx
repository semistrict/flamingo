import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Filter } from "lucide-react";
import {
  FieldValueRenderer,
  formatFieldFilter,
  isFlamingoMarkerObject,
} from "@/components/inspector/record-views";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { toastManager } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const MAX_TREE_DEPTH = 4;

export interface FieldInspectorProps {
  data: Record<string, unknown>;
  /** Optional callback to apply `field==value` directly to the Records search bar. */
  onQuickFilter?: (expr: string) => void;
  onEditAsset?: (fieldPath: string, assetId: string) => void;
  onSelectRef?: (refPath: string) => void;
  onSelectCollection?: (collection: string) => void;
}

function isExpandableContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value && typeof value === "object" && !isFlamingoMarkerObject(value) && Object.keys(value).length > 0);
}

function summarizeContainer(value: Record<string, unknown> | unknown[]): string {
  if (Array.isArray(value)) return `[${value.length} ${value.length === 1 ? "item" : "items"}]`;
  const keys = Object.keys(value);
  const preview = keys.slice(0, 3).join(", ");
  return keys.length > 3 ? `{${preview}, +${keys.length - 3}}` : `{${preview}}`;
}

function ScalarFilterButton({
  expr,
  onQuickFilter,
}: {
  expr: string;
  onQuickFilter?: (expr: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  async function handleClick() {
    if (onQuickFilter) {
      onQuickFilter(expr);
      return;
    }
    try {
      await navigator.clipboard.writeText(expr);
      setCopied(true);
      toastManager.add({
        title: `Copied filter: ${expr}`,
        description: "Paste into the Records search bar to filter this collection.",
        type: "success",
      });
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      toastManager.add({ title: "Clipboard copy failed", type: "error" });
    }
  }

  const label = onQuickFilter ? `Filter by ${expr}` : `Copy filter ${expr}`;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => void handleClick()}
            aria-label={label}
            className="h-5.5 gap-1 px-1.5 font-mono text-[10px] text-muted-foreground opacity-70 transition-opacity hover:text-primary [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/field:opacity-100 [@media(hover:hover)]:focus-visible:opacity-100 dark:hover:text-pink-200"
          >
            {copied ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" /> : <Filter className="size-3" />}
            <span className="hidden sm:inline">{copied ? "Copied" : "Filter"}</span>
          </Button>
        }
      />
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

interface NodeCallbacks {
  onQuickFilter?: (expr: string) => void;
  onEditAsset?: (fieldPath: string, assetId: string) => void;
  onSelectRef?: (refPath: string) => void;
  onSelectCollection?: (collection: string) => void;
}

function NestedValueNode({
  value,
  fieldPath,
  depth,
  defaultExpanded,
  ...callbacks
}: {
  value: unknown;
  fieldPath: string;
  depth: number;
  defaultExpanded: boolean;
} & NodeCallbacks) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  useEffect(() => { setExpanded(defaultExpanded); }, [defaultExpanded]);

  if (Array.isArray(value) && value.length === 0) {
    return <span className="font-mono text-muted-foreground">[]</span>;
  }
  if (value && typeof value === "object" && !Array.isArray(value) && !isFlamingoMarkerObject(value) && Object.keys(value).length === 0) {
    return <span className="font-mono text-muted-foreground">{"{}"}</span>;
  }

  if (!isExpandableContainer(value) || depth >= MAX_TREE_DEPTH) {
    return (
      <FieldValueRenderer
        value={value}
        fieldPath={fieldPath}
        onEditAsset={callbacks.onEditAsset}
        onSelectRef={callbacks.onSelectRef}
        onSelectCollection={callbacks.onSelectCollection}
      />
    );
  }

  const isArr = Array.isArray(value);
  const items: Array<[string, unknown, string | null]> = isArr
    ? value.map((item, idx) => [String(idx), item, null])
    : Object.entries(value).map(([k, v]) => [k, v, `${fieldPath}.${k}`]);

  return (
    <div className="space-y-1.5">
      <Button
        type="button"
        size="xs"
        variant="ghost"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="-ml-1.5 h-6 gap-1 px-1.5 font-mono text-[11px] text-muted-foreground hover:text-foreground"
      >
        {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        <span>{summarizeContainer(value)}</span>
      </Button>

      {expanded && (
        <div className="space-y-1 border-l border-border/80 pl-3">
          {items.map(([key, childValue, childFilterPath]) => {
            const childPath = isArr ? `${fieldPath}[${key}]` : `${fieldPath}.${key}`;
            const filterExpr = childFilterPath ? formatFieldFilter(childFilterPath, childValue) : null;
            return (
              <div
                key={childPath}
                className="group/field flex items-start justify-between gap-2 rounded px-1.5 py-1 hover:bg-muted/35"
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-2.5 gap-y-1">
                  <span className="shrink-0 font-mono text-[11px] font-medium text-muted-foreground">
                    {isArr ? `[${key}]` : key}
                  </span>
                  <div className="min-w-0 flex-1">
                    <NestedValueNode
                      value={childValue}
                      fieldPath={childPath}
                      depth={depth + 1}
                      defaultExpanded={false}
                      {...callbacks}
                    />
                  </div>
                </div>
                {filterExpr && (
                  <div className="shrink-0">
                    <ScalarFilterButton expr={filterExpr} onQuickFilter={callbacks.onQuickFilter} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Structured Fields table & collapsible nested tree with 1-click scalar `field==value` filtering. */
export function FieldInspector({
  data,
  onQuickFilter,
  onEditAsset,
  onSelectRef,
  onSelectCollection,
}: FieldInspectorProps) {
  const entries = useMemo(() => Object.entries(data), [data]);
  const hasContainers = useMemo(() => entries.some(([, value]) => isExpandableContainer(value)), [entries]);
  const [expandAll, setExpandAll] = useState(false);

  if (entries.length === 0) {
    return (
      <div className="rounded-lg border border-border/80 bg-background/50 px-4 py-6 text-center font-mono text-xs text-muted-foreground">
        Empty document ({"{}"})
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-lg border border-border/80 bg-background/50">
      <div className="flex items-center justify-between gap-2 border-b border-border/80 bg-background/80 px-3 py-1.5">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
            Fields
          </span>
          <Badge variant="outline" className="px-1.5 py-0 font-mono text-[10px]">
            {entries.length}
          </Badge>
        </div>
        {hasContainers && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => setExpandAll((prev) => !prev)}
            className="h-5.5 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
          >
            {expandAll ? "Collapse nested" : "Expand nested"}
          </Button>
        )}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-border/70 bg-muted/25 text-left text-[10px] text-muted-foreground uppercase">
              <th className="w-28 px-3 py-1.5 font-medium sm:w-44">Field</th>
              <th className="px-3 py-1.5 font-medium">Value</th>
              <th className="w-16 px-2 py-1.5 text-right font-medium">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {entries.map(([field, value]) => {
              const filterExpr = formatFieldFilter(field, value);
              return (
                <tr key={field} className="group/field align-top transition-colors hover:bg-muted/25">
                  <td className="px-3 py-2.5 font-mono font-medium break-words text-primary dark:text-pink-200">
                    {field}
                  </td>
                  <td className="min-w-0 px-3 py-2.5">
                    <NestedValueNode
                      value={value}
                      fieldPath={field}
                      depth={0}
                      defaultExpanded={expandAll}
                      onQuickFilter={onQuickFilter}
                      onEditAsset={onEditAsset}
                      onSelectRef={onSelectRef}
                      onSelectCollection={onSelectCollection}
                    />
                  </td>
                  <td className="px-2 py-2 text-right whitespace-nowrap">
                    {filterExpr && (
                      <ScalarFilterButton expr={filterExpr} onQuickFilter={onQuickFilter} />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
