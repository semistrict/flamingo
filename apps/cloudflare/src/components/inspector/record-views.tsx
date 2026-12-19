import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { Clock, FileEdit, FolderOpen, Link2, Lock } from "lucide-react";
import { CopyButton } from "@/components/copy-button";
import { parseJsonSafe } from "@/components/inspector/inspector-types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { InspectorRecordItem } from "@/lib/inspector-records.ts";

const FILTERABLE_FIELD_RE = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;
const NUMERIC_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const URL_PREFIX_RE = /^https?:\/\//i;
const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

const SKIP_FACET_FIELDS = new Set([
  "id", "path", "slug", "route", "url", "href", "email", "title", "name", "summary",
  "text", "message", "description", "body", "content", "html", "source",
  "createdAt", "updatedAt", "timestamp",
]);

const PREFERRED_FACET_FIELDS = new Set([
  "status", "state", "type", "kind", "category", "priority", "role", "stage", "tier",
  "env", "environment", "team", "teamId", "enabled", "active", "published", "archived", "visibility",
]);

export interface QuickFilterChip {
  label: string;
  expr: string;
  count: number;
}

export interface QuickFilterFacet {
  field: string;
  chips: QuickFilterChip[];
}

/** Whether `field` can be queried via the inspector's `field==value` equality syntax. */
export function isFilterableFieldName(field: string): boolean {
  return FILTERABLE_FIELD_RE.test(field);
}

/**
 * Format a `field==value` equality search expression compatible with `parseFieldEqualitySearch`.
 * Returns `null` when the field name or value cannot be expressed cleanly as a scalar filter.
 */
export function formatFieldFilter(field: string, value: unknown): string | null {
  if (!isFilterableFieldName(field)) return null;
  if (typeof value === "boolean") return `${field}==${value ? "true" : "false"}`;
  if (typeof value === "number") return Number.isFinite(value) ? `${field}==${String(value)}` : null;
  if (typeof value === "string") {
    if (value.length > 160 || value.includes("\n") || value.includes("\r")) return null;
    const needsQuotes =
      value.length === 0 ||
      value !== value.trim() ||
      /\s/.test(value) ||
      value === "true" ||
      value === "false" ||
      value === "null" ||
      NUMERIC_LITERAL_RE.test(value) ||
      value.startsWith('"') ||
      value.startsWith("'") ||
      value.endsWith('"') ||
      value.endsWith("'");
    if (!needsQuotes) return `${field}==${value}`;
    if (!value.includes('"')) return `${field}=="${value}"`;
    if (!value.includes("'")) return `${field}=='${value}'`;
    return null;
  }
  return null;
}

function isCompactFacetScalar(value: unknown): value is string | number | boolean {
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > 28) return false;
    if (value.includes("\n") || value.includes("\r")) return false;
    if (URL_PREFIX_RE.test(trimmed) || ISO_DATE_PREFIX_RE.test(trimmed)) return false;
    return true;
  }
  return false;
}

/** Infer up to 3 low-cardinality scalar fields from loaded records for 1-click filtering. */
export function inferQuickFilterFacets(records: readonly InspectorRecordItem[]): QuickFilterFacet[] {
  if (records.length < 2) return [];
  const fieldCounts = new Map<string, { total: number; values: Map<string, QuickFilterChip> }>();
  let parsedCount = 0;

  for (const rec of records) {
    const parsed = parseJsonSafe(rec.dataJson);
    if (!parsed) continue;
    parsedCount += 1;
    for (const [field, value] of Object.entries(parsed)) {
      if (SKIP_FACET_FIELDS.has(field) || !isFilterableFieldName(field)) continue;
      if (!isCompactFacetScalar(value)) continue;
      const expr = formatFieldFilter(field, value);
      if (!expr) continue;
      let entry = fieldCounts.get(field);
      if (!entry) {
        entry = { total: 0, values: new Map() };
        fieldCounts.set(field, entry);
      }
      entry.total += 1;
      const existing = entry.values.get(expr);
      if (existing) existing.count += 1;
      else entry.values.set(expr, { label: String(value), expr, count: 1 });
    }
  }

  if (parsedCount < 2) return [];
  const minCoverage = Math.max(2, Math.ceil(parsedCount * 0.4));
  const candidates: Array<{ field: string; total: number; preferred: boolean; chips: QuickFilterChip[] }> = [];

  for (const [field, stats] of fieldCounts.entries()) {
    const distinct = stats.values.size;
    if (stats.total < minCoverage || distinct < 2 || distinct > 5 || distinct >= stats.total) continue;
    const chips = [...stats.values.values()]
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .slice(0, 4);
    candidates.push({ field, total: stats.total, preferred: PREFERRED_FACET_FIELDS.has(field), chips });
  }

  candidates.sort((a, b) => {
    if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
    if (a.total !== b.total) return b.total - a.total;
    if (a.chips.length !== b.chips.length) return a.chips.length - b.chips.length;
    return a.field.localeCompare(b.field);
  });

  return candidates.slice(0, 3).map(({ field, chips }) => ({ field, chips }));
}

/** Whether `value` is a Flamingo marker object (`$ts`, `$asset`, `$dbRef`, `$ref`, `$secret`). */
export function isFlamingoMarkerObject(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.$ts === "string" ||
    typeof obj.$asset === "string" ||
    typeof obj.$dbRef === "string" ||
    typeof obj.$ref === "string" ||
    obj.$secret === true
  );
}

/** Extract the parent collection path from a document `$ref` path (e.g. `users/u1/posts/p1` -> `users/u1/posts`). */
export function extractRefCollection(refPath: string): string | null {
  const parts = refPath.split("/").filter(Boolean);
  if (parts.length < 2 || parts.length % 2 !== 0) return null;
  return parts.slice(0, -1).join("/");
}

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
    if (typeof obj.$dbRef === "string") {
      return (
        <Link
          to="/databases/$databaseId"
          params={{ databaseId: obj.$dbRef }}
          className="inline-flex items-center gap-1 rounded-full border border-sky-500/40 bg-sky-500/12 px-2.5 py-0.5 font-mono text-[11px] text-sky-700 transition-colors hover:bg-sky-500/20 dark:text-sky-200"
        >
          <Link2 className="size-3 shrink-0" />
          <span>$dbRef · {typeof obj.name === "string" ? obj.name : obj.$dbRef}</span>
        </Link>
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
