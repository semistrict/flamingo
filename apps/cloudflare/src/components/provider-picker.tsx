import { useState } from "react";
import { Search, X } from "lucide-react";
import { PROVIDER_CATALOG, type Provider, type ProviderId } from "@flamingo/protocol";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import {
  PROVIDER_CATEGORIES,
  type ProviderCategory,
  type ProviderPresentation,
} from "./connections/provider-picker/types";
import { getProviderPresentation } from "./connections/provider-picker/presentations";
import { ProviderIcon } from "./connections/provider-picker/provider-icon";
import { ProviderCard } from "./connections/provider-picker/provider-card";

export { PROVIDER_CATEGORIES, getProviderPresentation, ProviderIcon };
export type { ProviderCategory, ProviderPresentation };

export interface ProviderPickerProps {
  onSelect: (provider: Provider) => void;
  selectedId?: ProviderId;
}

function findProviders(search: string, category: ProviderCategory): Provider[] {
  const q = search.trim().toLowerCase();
  return PROVIDER_CATALOG.filter((provider) => {
    const meta = getProviderPresentation(provider.id);
    if (category !== "All" && meta.category !== category) return false;
    if (!q) return true;
    const haystack = [
      provider.name,
      provider.id,
      meta.category,
      meta.tagline,
      ...provider.hosts,
      provider.oauth ? "oauth oauth2" : "",
      provider.service ? `api key token ${provider.service.label}` : "",
      provider.aws ? "oidc keyless sigv4 iam sts role access key id secret aws_oidc aws_access_key" : "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function ProviderPicker({ onSelect, selectedId }: ProviderPickerProps) {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<ProviderCategory>("All");

  const filteredProviders = findProviders(search, category);

  const customProvider = PROVIDER_CATALOG.find((p) => p.id === "custom");

  return (
    <div className="space-y-4">
      <div className="space-y-3">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search providers, hosts, or auth modes (e.g. GitHub, OAuth, Stripe)…"
            aria-label="Search providers"
            className="pr-9 pl-9"
            autoFocus
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              aria-label="Clear provider search"
              className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>

        <Tabs
          value={category}
          onValueChange={(next) => setCategory(next as ProviderCategory)}
          className="gap-0"
        >
          <TabsList className="w-full justify-start overflow-x-auto">
            {PROVIDER_CATEGORIES.map((cat) => (
              <TabsTrigger key={cat} value={cat} className="px-2.5 py-1 text-xs">
                {cat}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>

      {filteredProviders.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-muted/25 px-5 py-10 text-center">
          <p className="text-sm font-medium text-foreground">
            No providers match &ldquo;{search.trim()}&rdquo;
          </p>
          <p className="max-w-sm text-xs text-muted-foreground">
            Try another keyword or connect any HTTPS service using Custom API.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setSearch("");
                setCategory("All");
              }}
            >
              Clear filters
            </Button>
            {customProvider && (
              <Button type="button" size="sm" onClick={() => onSelect(customProvider)}>
                Use Custom API
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 md:grid-cols-3">
          {filteredProviders.map((provider) => (
            <ProviderCard
              key={provider.id}
              provider={provider}
              isSelected={selectedId === provider.id}
              onSelect={onSelect}
            />
          ))}
        </div>
      )}
    </div>
  );
}
