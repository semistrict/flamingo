import { Copy, Download, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { toastManager } from "@/components/ui/toast";
import { downloadTextFile } from "@/lib/download-file.ts";

export interface ExportFormat {
  label: string;
  icon: LucideIcon;
  filename: string;
  mimeType: string;
  serialize: () => string;
}

interface ExportMenuProps {
  count: number;
  /** What is counted, for one and for several. */
  noun: [one: string, many: string];
  /** Set when there is more than what is loaded: how to load it. */
  moreHint?: string;
  formats: readonly ExportFormat[];
  toJson: () => string;
}

/** Save what a list has loaded as a file, or copy it as JSON. */
export function ExportMenu({ count, noun, moreHint, formats, toJson }: ExportMenuProps) {
  const what = `${count} ${moreHint ? "loaded " : ""}${noun[count === 1 ? 0 : 1]}`;

  function download(format: ExportFormat) {
    downloadTextFile(format.serialize(), format.filename, format.mimeType);
    toastManager.add({ title: `Exported ${what} to ${format.filename}`, description: moreHint, type: "success" });
  }

  async function copyJson() {
    try {
      await navigator.clipboard.writeText(toJson());
      toastManager.add({ title: `Copied ${what} as JSON`, description: moreHint, type: "success" });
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
      <MenuTrigger render={<Button type="button" size="sm" variant="outline" disabled={count === 0} />}>
        <Download className="size-3.5" />
        <span>{count === 0 ? "Export" : moreHint ? `Export loaded (${count})` : `Export (${count})`}</span>
      </MenuTrigger>
      <MenuContent align="end">
        {formats.map((format) => (
          <MenuItem key={format.filename} onClick={() => download(format)}>
            <format.icon className="size-3.5" />
            <span>{format.label}</span>
          </MenuItem>
        ))}
        <MenuItem onClick={() => void copyJson()}>
          <Copy className="size-3.5" />
          <span>Copy JSON</span>
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
