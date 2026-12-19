import { Globe } from "lucide-react";
import type { Provider } from "@flamingo/protocol";
import { cn } from "@/lib/utils";
import { getProviderPresentation } from "./presentations";

export function ProviderIcon({
  provider,
  size = "md",
  className,
}: {
  provider?: Provider | null;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const presentation = getProviderPresentation(provider?.id);
  const isCustom = !provider || provider.id === "custom";
  const boxSize =
    size === "sm" ? "size-7 text-[11px]" : size === "lg" ? "size-10 text-sm" : "size-8.5 text-xs";
  const iconSize = size === "sm" ? "size-3.5" : size === "lg" ? "size-5" : "size-4";

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-lg border font-semibold tracking-tight select-none",
        boxSize,
        presentation.accent,
        className,
      )}
    >
      {isCustom ? <Globe className={iconSize} /> : presentation.monogram}
    </span>
  );
}
