import type { ProviderId } from "@flamingo/protocol";
import { CORE_PROVIDER_PRESENTATIONS } from "./presentations-core";
import { EXTENDED_PROVIDER_PRESENTATIONS } from "./presentations-extended";
import { DEFAULT_PRESENTATION, type ProviderPresentation } from "./types";

const PROVIDER_PRESENTATIONS: Record<ProviderId, ProviderPresentation> = {
  ...CORE_PROVIDER_PRESENTATIONS,
  ...EXTENDED_PROVIDER_PRESENTATIONS,
};

export function getProviderPresentation(providerId?: ProviderId | null): ProviderPresentation {
  if (!providerId) return DEFAULT_PRESENTATION;
  return PROVIDER_PRESENTATIONS[providerId] ?? DEFAULT_PRESENTATION;
}
