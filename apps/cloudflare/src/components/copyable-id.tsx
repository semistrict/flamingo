import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Check, Copy } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { toastManager } from "@/components/ui/toast";
import { cn } from "@/lib/utils";

export interface CopyableIdProps {
  value: string;
  /** Human-readable name used in tooltips, aria-label, and toasts (e.g. "database ID"). */
  label?: string;
  /** `"subtle"` for cards/tables/lists; `"pill"` for bordered header badges. */
  variant?: "subtle" | "pill";
  className?: string;
}

/**
 * Compact monospace identifier that copies to the clipboard on click/tap.
 * Desktop users see a subtle hover surface, copy icon, and tooltip; touch devices
 * keep a quiet copy icon visible so tap-to-copy remains discoverable without a bulky button.
 */
export function CopyableId({
  value,
  label,
  variant = "subtle",
  className,
}: CopyableIdProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  async function handleCopy(e: MouseEvent<HTMLButtonElement>) {
    e.stopPropagation();
    const copiedToClipboard = await navigator.clipboard.writeText(value).then(
      () => true,
      () => false,
    );
    if (!copiedToClipboard) {
      toastManager.add({ title: "Clipboard copy failed", type: "error" });
      return;
    }
    setCopied(true);
    toastManager.add({
      title: label ? `Copied ${label}` : "Copied to clipboard",
      type: "success",
    });
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1600);
  }

  const copyPrompt = label ? `Copy ${label}` : "Copy";

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            onClick={handleCopy}
            aria-label={`${copyPrompt}: ${value}`}
            className={cn(
              "group/copy inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md font-mono text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
              variant === "pill"
                ? "border border-border/80 bg-card/70 px-2 py-0.5 text-[11px] text-muted-foreground hover:border-primary/40 hover:bg-accent/70 hover:text-foreground"
                : "-mx-1.5 px-1.5 py-0.5 text-muted-foreground hover:bg-muted/75 hover:text-foreground",
              copied && "text-foreground",
              className,
            )}
          >
            <code className="truncate select-all">{value}</code>
            {copied ? (
              <Check className="size-3 shrink-0 text-emerald-400" aria-hidden="true" />
            ) : (
              <Copy
                className="size-3 shrink-0 opacity-60 transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/copy:opacity-80 [@media(hover:hover)]:group-focus-visible/copy:opacity-80"
                aria-hidden="true"
              />
            )}
          </button>
        }
      />
      <TooltipContent>{copied ? "Copied!" : copyPrompt}</TooltipContent>
    </Tooltip>
  );
}
