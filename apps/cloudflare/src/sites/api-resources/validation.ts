import {
  findProviderResourceType,
  FlamingoError,
  matchProviderByHosts,
  validateGrantedResource,
  type CustomResourceType,
  type GrantedResource,
  type PageApi,
  type Provider,
  type ProviderResourceOption,
} from "@flamingo/protocol";
import type { ConnectionConsumerInspection } from "../../dos/connections.ts";
import { providerFor } from "../../dos/shared-api.ts";
import { MAX_GATEKEEPER_RESOURCES } from "./types.ts";

export function resolveProviderForApi(
  info: ConnectionConsumerInspection | null | undefined,
  hosts: readonly string[],
): Provider | undefined {
  return info?.registration ? providerFor(info.registration) : matchProviderByHosts(hosts);
}

export function findCustomResourceType(api: PageApi, kind: string): CustomResourceType | null {
  return api.resourceTypes?.find((rt) => rt.kind === kind) ?? null;
}

export function compileCustomIdPatterns(api: PageApi): Map<string, RegExp | null> {
  const compiled = new Map<string, RegExp | null>();
  for (const rt of api.resourceTypes ?? []) {
    if (!rt.idPattern || compiled.has(rt.kind)) continue;
    try {
      compiled.set(rt.kind, new RegExp(rt.idPattern));
    } catch {
      compiled.set(rt.kind, null);
    }
  }
  return compiled;
}

export function isSafeCustomResourceId(id: string): boolean {
  if (!id || id.length > 256) return false;
  if (id.includes("..")) return false;
  if (/[\x00-\x1f\x7f]/.test(id)) return false;
  return true;
}

export function validateCustomGrantedResource(
  customType: CustomResourceType,
  resource: GrantedResource,
  compiledPatterns?: ReadonlyMap<string, RegExp | null>,
): GrantedResource {
  const id = resource.id;
  if (!isSafeCustomResourceId(id)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid ${customType.label} ID '${id}'.`, {
      details: { kind: customType.kind, id },
      hint: `Select a valid ${customType.label} identifier (max 256 characters, without '..' or control characters).`,
    });
  }
  if (customType.idPattern) {
    let pattern: RegExp | null;
    if (compiledPatterns?.has(customType.kind)) {
      pattern = compiledPatterns.get(customType.kind) ?? null;
    } else {
      try {
        pattern = new RegExp(customType.idPattern);
      } catch {
        pattern = null;
      }
    }
    if (!pattern) {
      throw new FlamingoError("INVALID_QUERY", `Resource type '${customType.kind}' has an invalid idPattern.`, {
        details: { kind: customType.kind },
      });
    }
    if (!pattern.test(id)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid ${customType.label} ID '${id}': does not match required pattern.`,
        {
          details: { kind: customType.kind, id },
          hint: `Provide a ${customType.label} identifier matching ${customType.idPattern}.`,
        },
      );
    }
  }
  return resource;
}

export function validateApiGrantedResource(
  providerEntry: Provider | undefined,
  api: PageApi,
  item: GrantedResource,
  compiledPatterns?: ReadonlyMap<string, RegExp | null>,
): GrantedResource {
  const catalogType = providerEntry ? findProviderResourceType(providerEntry.id, item.kind) : null;
  if (catalogType && providerEntry) {
    return validateGrantedResource(providerEntry.id, item);
  }
  const customType = findCustomResourceType(api, item.kind);
  if (customType) {
    return validateCustomGrantedResource(customType, item, compiledPatterns);
  }
  if (providerEntry) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Provider '${providerEntry.id}' does not support resource kind '${item.kind}'.`,
    );
  }
  throw new FlamingoError("INVALID_QUERY", `This API does not support resource kind '${item.kind}'.`);
}

export function sanitizeDisplayText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 256) : undefined;
}

export function sanitizeGatekeeperResources(raw: unknown): ProviderResourceOption[] {
  if (!Array.isArray(raw)) return [];
  const items: ProviderResourceOption[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (items.length >= MAX_GATEKEEPER_RESOURCES) break;
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const rawId = typeof record.id === "string" ? record.id.trim() : "";
    if (!isSafeCustomResourceId(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);
    const label = sanitizeDisplayText(record.label) ?? rawId;
    const subtitle = sanitizeDisplayText(record.subtitle);
    items.push({ id: rawId, label, ...(subtitle ? { subtitle } : {}) });
  }
  return items;
}

export function sanitizeGatekeeperErrorMessage(bindingName: string, rawMessage: string): string {
  const firstLine = rawMessage.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const stripped = firstLine
    .replace(/^The code threw [A-Za-z0-9_$]+:\s*/, "")
    .replace(/^Starting env\.[A-Z0-9_]+ threw [A-Za-z0-9_$]+:\s*/, "")
    .trim();
  if (!stripped) {
    return `Gatekeeper binding '${bindingName}' failed to list resources.`;
  }
  return `Gatekeeper binding '${bindingName}' failed to list resources: ${stripped.slice(0, 200)}`;
}
