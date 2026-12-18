import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { FileEdit, FolderOpen } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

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
}: {
  value: unknown;
  fieldPath: string;
  onEditAsset?: (fieldPath: string, assetId: string) => void;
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
        <pre className="max-h-48 overflow-auto rounded-md border border-border/70 bg-background/80 p-2 font-mono text-[11px] leading-4.5 break-all whitespace-pre-wrap text-foreground/90">
          {value}
        </pre>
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
          className="font-mono text-[11px] text-amber-700 dark:text-amber-200"
        >
          $ts · {obj.$ts}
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
    if (typeof obj.$dbRef === "string") {
      return (
        <Link
          to="/databases/$databaseId"
          params={{ databaseId: obj.$dbRef }}
          className="inline-flex items-center gap-1 rounded-full border border-sky-500/40 bg-sky-500/12 px-2.5 py-0.5 font-mono text-[11px] text-sky-700 hover:bg-sky-500/20 dark:text-sky-200"
        >
          $dbRef · {typeof obj.name === "string" ? obj.name : obj.$dbRef}
        </Link>
      );
    }
    if (typeof obj.$ref === "string") {
      return (
        <Badge variant="secondary" className="font-mono text-[11px]">
          $ref · {obj.$ref}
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
