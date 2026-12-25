import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { Clock, FileEdit, FolderOpen, Link2, Lock, User } from "lucide-react";
import { CopyButton } from "@/components/copy-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  extractRefCollection,
  formatFieldFilter,
  inferQuickFilterFacets,
  isFilterableFieldName,
  isFlamingoMarkerObject,
  type InspectorRecordItem,
  type QuickFilterChip,
  type QuickFilterFacet,
} from "@/lib/inspector-records.ts";

export {
  extractRefCollection,
  formatFieldFilter,
  inferQuickFilterFacets,
  isFilterableFieldName,
  isFlamingoMarkerObject,
  type QuickFilterChip,
  type QuickFilterFacet,
};

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** One document in the documents pane: a listed record, or a data-less document holding subcollections. */
export function DocumentRow({
  id,
  selected,
  flash,
  dataLess = false,
  subcollections,
  badge,
  onSelect,
  children,
}: {
  id: string;
  selected: boolean;
  flash?: "create" | "update";
  dataLess?: boolean;
  subcollections: number;
  badge?: string;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={selected ? "true" : undefined}
      className={`flex w-full flex-col gap-1 border-l-2 px-3.5 py-2.5 text-left transition-colors ${
        flash === "create"
          ? "border-l-emerald-500 bg-emerald-500/15 dark:border-l-emerald-400"
          : flash === "update"
            ? "border-l-amber-500 bg-amber-500/12 dark:border-l-amber-400"
            : selected
              ? "border-l-primary bg-primary/10"
              : "border-l-transparent hover:bg-muted/40"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <code
          className={`truncate font-mono text-xs font-semibold ${
            dataLess ? "text-muted-foreground italic" : "text-foreground"
          }`}
        >
          {id}
        </code>
        <span className="flex shrink-0 items-center gap-1">
          {subcollections > 0 && (
            <Badge
              variant="outline"
              className="gap-1 px-1.5 py-0 font-mono text-[10px]"
              title={`${subcollections} ${subcollections === 1 ? "subcollection" : "subcollections"}`}
            >
              <FolderOpen className="size-2.5" />
              {subcollections}
            </Badge>
          )}
          {badge && (
            <Badge variant="outline" className="px-1.5 py-0 font-mono text-[10px]">
              {badge}
            </Badge>
          )}
        </span>
      </div>
      {children}
    </button>
  );
}

export function FieldValueRenderer({
  value,
  fieldPath,
  onEditAsset,
  onSelectRef,
  onSelectCollection,
}: {
  value: unknown;
  fieldPath: string;
  onEditAsset?: (fieldPath: string, assetId: string) => void;
  onSelectRef?: (refPath: string) => void;
  onSelectCollection?: (collection: string) => void;
}) {
  if (value === null) {
    return <span className="font-mono text-muted-foreground italic">null</span>;
  }
  if (typeof value === "boolean") {
    return (
      <Badge variant={value ? "success" : "outline"} className="font-mono text-[10px]">
        {String(value)}
      </Badge>
    );
  }
  if (typeof value === "number") {
    return <span className="font-mono text-sky-700 dark:text-sky-300">{String(value)}</span>;
  }
  if (typeof value === "string") {
    if (value.length > 220 || value.includes("\n")) {
      return (
        <div className="group/long relative">
          <pre className="max-h-48 overflow-auto rounded-md border border-border/70 bg-background/80 p-2 pr-16 font-mono text-[11px] leading-4.5 break-all whitespace-pre-wrap text-foreground/90">
            {value}
          </pre>
          <CopyButton
            value={value}
            label="Copy"
            copiedLabel="Copied"
            aria-label={`Copy ${fieldPath}`}
            className="absolute top-1.5 right-1.5 opacity-85 transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/long:opacity-100 [@media(hover:hover)]:focus-visible:opacity-100"
          />
        </div>
      );
    }
    if (ISO_TIMESTAMP_RE.test(value)) {
      return (
        <Badge
          variant="outline"
          className="gap-1 border-amber-500/30 bg-amber-500/8 font-mono text-[11px] text-amber-800 dark:text-amber-200"
          title={value}
        >
          <Clock className="size-3 shrink-0" />
          <span>{value.slice(0, 19).replace("T", " ")}</span>
        </Badge>
      );
    }
    return <span className="break-words text-foreground">{value}</span>;
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.$ts === "string") {
      return (
        <Badge
          variant="outline"
          className="gap-1 border-amber-500/35 bg-amber-500/10 font-mono text-[11px] text-amber-800 dark:text-amber-200"
          title={`Timestamp: ${obj.$ts}`}
        >
          <Clock className="size-3 shrink-0" />
          <span>$ts · {obj.$ts}</span>
        </Badge>
      );
    }
    if (typeof obj.$asset === "string") {
      const assetId = obj.$asset;
      return (
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="default" className="font-mono text-[11px]">
            $asset · {assetId}
          </Badge>
          {onEditAsset && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onEditAsset(fieldPath, assetId)}
            >
              <FileEdit className="size-3" />
              <span>Find &amp; Replace</span>
            </Button>
          )}
        </div>
      );
    }
    if (typeof obj.$siteRef === "string") {
      return (
        <Link
          to="/console/sites/$siteId"
          params={{ siteId: obj.$siteRef }}
          className="inline-flex items-center gap-1 rounded-full border border-sky-500/40 bg-sky-500/12 px-2.5 py-0.5 font-mono text-[11px] text-sky-700 transition-colors hover:bg-sky-500/20 dark:text-sky-200"
        >
          <Link2 className="size-3 shrink-0" />
          <span>$siteRef · {typeof obj.name === "string" ? obj.name : obj.$siteRef}</span>
        </Link>
      );
    }
    if (typeof obj.$user === "string") {
      return (
        <Badge
          variant="outline"
          className="gap-1 border-emerald-500/35 bg-emerald-500/10 font-mono text-[11px] text-emerald-800 dark:text-emerald-200"
          title={`Person: ${obj.$user}`}
        >
          <User className="size-3 shrink-0" />
          <span>$user · {typeof obj.name === "string" ? obj.name : obj.$user}</span>
        </Badge>
      );
    }
    if (typeof obj.$ref === "string") {
      const refPath = obj.$ref;
      const refCollection = extractRefCollection(refPath);
      const onDelete = typeof obj.$onDelete === "string" && obj.$onDelete !== "none" ? obj.$onDelete : null;
      const canNavigate = Boolean(onSelectRef || (onSelectCollection && refCollection));
      return (
        <div className="flex flex-wrap items-center gap-1.5">
          {canNavigate ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                if (onSelectRef) onSelectRef(refPath);
                else if (onSelectCollection && refCollection) onSelectCollection(refCollection);
              }}
              title={onSelectRef ? `Open referenced record ${refPath}` : `Open collection ${refCollection}`}
              className="h-5.5 rounded-full border-violet-500/35 bg-violet-500/10 px-2.5 font-mono text-[11px] text-violet-700 hover:border-violet-500/55 hover:bg-violet-500/18 dark:text-violet-200"
            >
              <Link2 className="size-3 shrink-0" />
              <span>$ref · {refPath}</span>
            </Button>
          ) : (
            <Badge variant="secondary" className="gap-1 font-mono text-[11px]">
              <Link2 className="size-3 shrink-0" />
              <span>$ref · {refPath}</span>
            </Badge>
          )}
          {onDelete && (
            <Badge variant="outline" className="px-1.5 py-0 font-mono text-[10px]">
              onDelete: {onDelete}
            </Badge>
          )}
        </div>
      );
    }
    if (obj.$secret === true) {
      return (
        <Badge variant="outline" className="gap-1 font-mono text-[11px] text-muted-foreground">
          <Lock className="size-3 shrink-0" />
          <span>$secret · write-only</span>
        </Badge>
      );
    }
  }
  return (
    <pre className="max-h-48 overflow-auto rounded-md border border-border/70 bg-background/80 p-2 font-mono text-[11px] leading-4.5 text-foreground/90">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}
