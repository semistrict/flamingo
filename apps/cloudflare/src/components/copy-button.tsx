import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button, type ButtonProps } from "@/components/ui/button";
import { toastManager } from "@/components/ui/toast";

interface CopyButtonProps extends Omit<ButtonProps, "onClick"> {
  value: string;
  label?: string;
  copiedLabel?: string;
}

export function CopyButton({
  value,
  label = "Copy",
  copiedLabel = "Copied!",
  size = "xs",
  variant = "outline",
  ...props
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toastManager.add({ title: "Copied to clipboard", type: "success" });
      setTimeout(() => setCopied(false), 1600);
    } catch {
      toastManager.add({ title: "Clipboard copy failed", type: "error" });
    }
  }

  return (
    <Button type="button" size={size} variant={variant} onClick={handleCopy} {...props}>
      {copied ? <Check className="size-3 text-emerald-400" /> : <Copy className="size-3" />}
      <span>{copied ? copiedLabel : label}</span>
    </Button>
  );
}
