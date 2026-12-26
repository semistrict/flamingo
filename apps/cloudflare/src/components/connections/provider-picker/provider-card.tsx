import { ArrowRight, KeyRound, ShieldCheck } from "lucide-react";
import type { Provider } from "@flamingo/protocol";
import { cn } from "@/lib/utils";
import { Badge } from "../../ui/badge";
import { getProviderPresentation } from "./presentations";
import { ProviderIcon } from "./provider-icon";

export function ProviderCard({
  provider,
  isSelected,
  onSelect,
}: {
  provider: Provider;
  isSelected: boolean;
  onSelect: (provider: Provider) => void;
}) {
  const meta = getProviderPresentation(provider.id);
  const isCustom = provider.id === "custom";
  const hostSummary = provider.aws
    ? "*.amazonaws.com (regional)"
    : provider.hosts.length > 1
      ? `${provider.hosts.length} hosts`
      : provider.hosts[0] ?? "Any HTTPS host";

  return (
    <button
      type="button"
      onClick={() => onSelect(provider)}
      className={cn(
        "group flex flex-col justify-between gap-3 rounded-xl border bg-card/85 p-3.5 text-left transition-all outline-none hover:border-primary/50 hover:bg-accent/45 hover:shadow-xs focus-visible:ring-2 focus-visible:ring-ring/60",
        isSelected
          ? "border-primary/65 bg-primary/5 ring-1 ring-primary/30"
          : "border-border/85",
      )}
    >
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <ProviderIcon provider={provider} size="md" />
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-foreground">
                {provider.name}
              </div>
              <div className="truncate font-mono text-[10px] text-muted-foreground">
                {hostSummary}
              </div>
            </div>
          </div>
          <ArrowRight className="mt-1 size-3.5 shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
        </div>
        <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
          {meta.tagline}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {provider.aws && (
          <Badge variant="default" className="px-2 py-0 text-[10px]">
            <ShieldCheck className="size-2.5" />
            Keyless OIDC
          </Badge>
        )}
        {(provider.oauth || isCustom) && (
          <Badge variant="default" className="px-2 py-0 text-[10px]">
            <ShieldCheck className="size-2.5" />
            OAuth
          </Badge>
        )}
        {(provider.service || provider.aws || isCustom) && (
          <Badge variant="secondary" className="px-2 py-0 text-[10px]">
            <KeyRound className="size-2.5" />
            {provider.aws ? "Access key" : "API Key"}
          </Badge>
        )}
      </div>
    </button>
  );
}
