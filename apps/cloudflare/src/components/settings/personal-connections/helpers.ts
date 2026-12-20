import {
  PROVIDER_CATALOG,
  findProviderById,
  type PersonalConnectionCreateBody,
  type PersonalConnectionPlacement,
  type PersonalConnectionSummary,
  type ProviderId,
} from "@flamingo/protocol";
import { consoleApiError } from "@/lib/api-error";
import { buildSessionHeaders } from "@/lib/session-headers";

export interface TestResult {
  ok: boolean;
  status?: number;
  latencyMs?: number;
  identity?: string;
  error?: string;
}

export type PlacementKind = PersonalConnectionPlacement["kind"];

export interface PersonalConnectionFormState {
  preset: ProviderId;
  name: string;
  hostsText: string;
  placementKind: PlacementKind;
  field: string;
  valuePrefix: string;
  secret: string;
  label: string;
}

export const PERSONAL_PROVIDERS = PROVIDER_CATALOG.filter((p) => !p.awsOidc);

export function placementLabel(placement: PersonalConnectionPlacement): string {
  switch (placement.kind) {
    case "bearer":
      return "Bearer token";
    case "basic":
      return "HTTP Basic";
    case "header":
      return `Header: ${placement.field}`;
    case "query":
      return `Query: ${placement.field}`;
  }
}

export async function callPersonalApi<T>(
  sessionId: string | null | undefined,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const headers = new Headers(
    buildSessionHeaders(sessionId, {
      Accept: "application/json",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
    }),
  );
  const res = await fetch(path, { ...init, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(consoleApiError(data, res.status).message);
  return data as T;
}

export function createInitialFormState(
  rotatingTarget: PersonalConnectionSummary | null,
): PersonalConnectionFormState {
  if (!rotatingTarget) {
    return {
      preset: "github",
      name: "github",
      hostsText: "api.github.com",
      placementKind: "bearer",
      field: "X-API-Key",
      valuePrefix: "",
      secret: "",
      label: "",
    };
  }
  const { placement } = rotatingTarget;
  return {
    preset: rotatingTarget.preset ?? "custom",
    name: rotatingTarget.name,
    hostsText: rotatingTarget.hosts.join(", "),
    placementKind: placement.kind,
    field: placement.kind === "header" || placement.kind === "query" ? placement.field : "X-API-Key",
    valuePrefix:
      placement.kind === "header" || placement.kind === "query"
        ? (placement.valuePrefix ?? "")
        : "",
    secret: "",
    label: rotatingTarget.label ?? "",
  };
}

export function applyPresetToForm(
  providerId: ProviderId,
  current: PersonalConnectionFormState,
): PersonalConnectionFormState {
  const provider = findProviderById(providerId);
  if (provider && provider.id !== "custom") {
    if (provider.service) {
      if (
        provider.service.field.toLowerCase() === "authorization" &&
        provider.service.valuePrefix === "Bearer "
      ) {
        return {
          ...current,
          preset: providerId,
          name: provider.id,
          hostsText: provider.hosts.join(", "),
          placementKind: "bearer",
        };
      }
      return {
        ...current,
        preset: providerId,
        name: provider.id,
        hostsText: provider.hosts.join(", "),
        placementKind: "header",
        field: provider.service.field,
        valuePrefix: provider.service.valuePrefix ?? "",
      };
    }
    return {
      ...current,
      preset: providerId,
      name: provider.id,
      hostsText: provider.hosts.join(", "),
      placementKind: "bearer",
    };
  }
  return {
    ...current,
    preset: providerId,
    name: "",
    hostsText: "",
    placementKind: "bearer",
  };
}

export function validatePersonalConnectionForm(
  form: PersonalConnectionFormState,
): { body: PersonalConnectionCreateBody } | { error: string } {
  const trimmedName = form.name.trim().toLowerCase();
  const trimmedSecret = form.secret.trim();
  if (!trimmedName) {
    return { error: "Enter a connection name." };
  }
  if (!trimmedSecret) {
    return { error: "Enter a personal token or API key." };
  }
  const hosts = form.hostsText
    .split(/[\s,]+/)
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (!hosts.length) {
    return { error: "Enter at least one HTTPS hostname." };
  }

  let placement: PersonalConnectionPlacement;
  if (form.placementKind === "bearer") {
    placement = { kind: "bearer" };
  } else if (form.placementKind === "basic") {
    placement = { kind: "basic" };
  } else if (form.placementKind === "header") {
    if (!form.field.trim()) {
      return { error: "Enter a header name." };
    }
    placement = {
      kind: "header",
      field: form.field.trim(),
      ...(form.valuePrefix ? { valuePrefix: form.valuePrefix } : {}),
    };
  } else {
    if (!form.field.trim()) {
      return { error: "Enter a query parameter name." };
    }
    placement = {
      kind: "query",
      field: form.field.trim(),
      ...(form.valuePrefix ? { valuePrefix: form.valuePrefix } : {}),
    };
  }

  const isCustomPreset = form.preset === "custom";
  return {
    body: {
      name: trimmedName,
      ...(isCustomPreset ? {} : { preset: form.preset }),
      hosts,
      placement,
      secret: trimmedSecret,
      ...(form.label.trim() ? { label: form.label.trim() } : {}),
    },
  };
}
