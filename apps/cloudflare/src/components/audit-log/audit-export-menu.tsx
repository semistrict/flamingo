import { Copy, Download, FileJson, FileSpreadsheet } from "lucide-react";
import type { AuditLogEntry } from "@flamingo/protocol";
import { Button } from "@/components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { toastManager } from "@/components/ui/toast";
import {
  buildAuditExportFilename,
  serializeAuditEntriesToCsv,
  serializeAuditEntriesToJson,
} from "@/lib/audit-export.ts";

function downloadExportFile(content: string, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface AuditExportMenuProps {
  scope: "org" | "database";
  databaseId?: string;
  entries: AuditLogEntry[];
  hasMoreEntries: boolean;
}

export function AuditExportMenu({ scope, databaseId, entries, hasMoreEntries }: AuditExportMenuProps) {
  function handleExportCsv() {
    if (entries.length === 0) return;
    const filename = buildAuditExportFilename(scope, "csv", databaseId);
    downloadExportFile(serializeAuditEntriesToCsv(entries), filename, "text/csv;charset=utf-8");
    const noun = entries.length === 1 ? "event" : "events";
    toastManager.add({
      title: hasMoreEntries
        ? `Exported ${entries.length} loaded ${noun} to ${filename} (more exist — click Load older events to include additional rows)`
        : `Exported ${entries.length} ${noun} to ${filename}`,
      type: "success",
    });
  }

  function handleExportJson() {
    if (entries.length === 0) return;
    const filename = buildAuditExportFilename(scope, "json", databaseId);
    downloadExportFile(
      serializeAuditEntriesToJson(entries),
      filename,
      "application/json;charset=utf-8",
    );
    const noun = entries.length === 1 ? "event" : "events";
    toastManager.add({
      title: hasMoreEntries
        ? `Exported ${entries.length} loaded ${noun} to ${filename} (more exist — click Load older events to include additional rows)`
        : `Exported ${entries.length} ${noun} to ${filename}`,
      type: "success",
    });
  }

  async function handleCopyJson() {
    if (entries.length === 0) return;
    try {
      await navigator.clipboard.writeText(serializeAuditEntriesToJson(entries));
      const noun = entries.length === 1 ? "event" : "events";
      toastManager.add({
        title: hasMoreEntries
          ? `Copied ${entries.length} loaded ${noun} as JSON (more exist — click Load older events to include additional rows)`
          : `Copied ${entries.length} ${noun} as JSON`,
        type: "success",
      });
    } catch (err) {
      toastManager.add({
        title: "Could not copy JSON",
        description: err instanceof Error ? err.message : "Clipboard access denied",
        type: "error",
      });
    }
  }

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={entries.length === 0}
          />
        }
      >
        <Download className="size-3.5" />
        <span>
          {entries.length > 0
            ? hasMoreEntries
              ? `Export loaded (${entries.length})`
              : `Export (${entries.length})`
            : "Export"}
        </span>
      </MenuTrigger>
      <MenuContent align="end">
        <MenuItem onClick={handleExportCsv}>
          <FileSpreadsheet className="size-3.5" />
          <span>Export CSV (.csv)</span>
        </MenuItem>
        <MenuItem onClick={handleExportJson}>
          <FileJson className="size-3.5" />
          <span>Export JSON (.json)</span>
        </MenuItem>
        <MenuItem onClick={() => void handleCopyJson()}>
          <Copy className="size-3.5" />
          <span>Copy JSON</span>
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
