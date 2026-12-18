import {
  findProviderResourceType,
  isValidAwsRegion,
  toFlamingoError,
  validateGrantedResource,
  type ProviderResourceOption,
  type ProviderResourceType,
} from "@flamingo/protocol";
import { getAtFieldPath, signAwsRequest, validateAwsServiceHost } from "@flamingo/core";
import { credentialFields } from "../../dos/shared-api.ts";
import {
  MAX_DISCOVERED_PARENTS,
  MAX_DISCOVERY_RESPONSE_BYTES,
  type DiscoveryContext,
  type DiscoveryResult,
} from "./types.ts";

export function decodeXmlEntities(value: string): string {
  return value.replace(/&(?:lt|gt|quot|apos|amp|#(?:x[0-9a-fA-F]+|[0-9]+));/g, (entity) => {
    switch (entity) {
      case "&lt;":
        return "<";
      case "&gt;":
        return ">";
      case "&quot;":
        return "\"";
      case "&apos;":
        return "'";
      case "&amp;":
        return "&";
      default: {
        const isHex = entity[2] === "x" || entity[2] === "X";
        const codePoint = Number.parseInt(entity.slice(isHex ? 3 : 2, -1), isHex ? 16 : 10);
        if (
          !Number.isInteger(codePoint) ||
          codePoint <= 0 ||
          codePoint > 0x10ffff ||
          (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return entity;
        }
        return String.fromCodePoint(codePoint);
      }
    }
  });
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string | null> {
  const contentLength = response.headers.get("content-length");
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
  }
  if (!response.body) {
    const text = await response.text();
    return new TextEncoder().encode(text).byteLength > maxBytes ? null : text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

function readXmlTag(block: string, tagName: string): string | undefined {
  const tag = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i").exec(block);
  return match ? decodeXmlEntities(match[1]!).trim() || undefined : undefined;
}

function parseXmlItems(
  xml: string,
  itemTag: string,
  idField: string,
  labelField: string,
  subtitleField?: string,
): ProviderResourceOption[] {
  if (!itemTag) return [];
  const items: ProviderResourceOption[] = [];
  const seen = new Set<string>();
  const tag = itemTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const itemRe = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi");
  for (let match = itemRe.exec(xml); match !== null; match = itemRe.exec(xml)) {
    const id = readXmlTag(match[1]!, idField);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = readXmlTag(match[1]!, labelField) ?? id;
    const subtitle = subtitleField ? readXmlTag(match[1]!, subtitleField)?.slice(0, 256) : undefined;
    items.push({ id, label, ...(subtitle ? { subtitle } : {}) });
  }
  return items;
}

export function mapStaticOptions(options: readonly ProviderResourceOption[]): ProviderResourceOption[] {
  return options.map((o) => ({ id: o.id, label: o.label, ...(o.subtitle ? { subtitle: o.subtitle } : {}) }));
}

function extractJsonResources(
  payload: unknown,
  discovery: {
    itemsPath?: string;
    idField: string;
    labelField: string;
    labelPath?: string;
    subtitleField?: string;
    subtitlePath?: string;
  },
): ProviderResourceOption[] {
  const rawList = discovery.itemsPath ? getAtFieldPath(payload, discovery.itemsPath) : payload;
  if (!Array.isArray(rawList)) return [];
  const labelSelector = discovery.labelPath ?? discovery.labelField;
  const subtitleSelector = discovery.subtitlePath ?? discovery.subtitleField;
  const items: ProviderResourceOption[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const rawId = getAtFieldPath(entry, discovery.idField);
    const id = typeof rawId === "string"
      ? rawId.trim()
      : typeof rawId === "number" && Number.isSafeInteger(rawId)
        ? String(rawId)
        : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawLabel = getAtFieldPath(entry, labelSelector);
    const label = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim() : id;
    const rawSubtitle = subtitleSelector ? getAtFieldPath(entry, subtitleSelector) : undefined;
    const subtitle = typeof rawSubtitle === "string" && rawSubtitle.trim()
      ? rawSubtitle.trim().slice(0, 256)
      : undefined;
    items.push({ id, label, ...(subtitle ? { subtitle } : {}) });
  }
  return items;
}

async function fetchDiscoveryUrl(
  ctx: DiscoveryContext,
  resourceType: ProviderResourceType,
  resolvedUrl: string,
  awsRegion: string,
): Promise<DiscoveryResult> {
  const { discovery } = resourceType;
  const pluralLower = resourceType.pluralLabel.toLowerCase();

  const targetUrl = new URL(resolvedUrl);
  let outgoingHeaders = new Headers();
  const method = discovery.method ?? "GET";
  const body = method === "POST" && discovery.body !== undefined ? discovery.body : undefined;

  if (ctx.awsOidcCred) {
    const { headers } = credentialFields(ctx.awsOidcCred.registration, "");
    for (const [k, v] of Object.entries(headers)) outgoingHeaders.set(k, v);
    for (const [k, v] of Object.entries(discovery.headers ?? {})) outgoingHeaders.set(k, v);
    try {
      const validated = validateAwsServiceHost(targetUrl.hostname, awsRegion, ctx.awsOidcCred.registration.services);
      const signed = await signAwsRequest({
        method,
        url: targetUrl,
        headers: outgoingHeaders,
        service: validated.signingName,
        region: validated.signingRegion,
        credentials: ctx.awsOidcCred.credentials,
      });
      outgoingHeaders = signed.headers;
    } catch (err) {
      return { ok: false, error: toFlamingoError(err).message };
    }
  } else {
    for (const [k, v] of Object.entries(ctx.authHeaders)) outgoingHeaders.set(k, v);
    for (const [k, v] of Object.entries(ctx.authQuery)) targetUrl.searchParams.set(k, v);
    for (const [k, v] of Object.entries(discovery.headers ?? {})) {
      if (!outgoingHeaders.has(k)) outgoingHeaders.set(k, v);
    }
    if (body !== undefined && !outgoingHeaders.has("Content-Type")) {
      outgoingHeaders.set("Content-Type", "application/json");
    }
  }

  let response: Response;
  try {
    response = await fetch(targetUrl, {
      method,
      headers: outgoingHeaders,
      ...(body !== undefined ? { body } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { ok: false, error: `Could not reach ${ctx.provider.name} to list ${pluralLower}.` };
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        error: `${ctx.provider.name} denied permission to list ${pluralLower} (HTTP ${response.status}). Check that the connection has read permissions.`,
      };
    }
    return { ok: false, error: `Could not load ${pluralLower} from ${ctx.provider.name} (HTTP ${response.status}).` };
  }

  const rawBody = await readBoundedResponseText(response, MAX_DISCOVERY_RESPONSE_BYTES);
  if (rawBody === null) {
    return {
      ok: false,
      error: `${ctx.provider.name} returned a response that was too large while listing ${pluralLower}.`,
    };
  }

  if (discovery.format === "xml") {
    return {
      ok: true,
      items: parseXmlItems(
        rawBody,
        discovery.xmlItemTag ?? "",
        discovery.idField,
        discovery.labelField,
        discovery.subtitleField,
      ),
    };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { ok: false, error: `${ctx.provider.name} returned an unexpected response while listing ${pluralLower}.` };
  }

  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    if (
      record.ok === false ||
      record.success === false ||
      (Array.isArray(record.errors) && record.errors.length > 0 && !record.data)
    ) {
      return {
        ok: false,
        error: `${ctx.provider.name} could not list ${pluralLower}. Check that the connection has the required read scopes.`,
      };
    }
  }

  return { ok: true, items: extractJsonResources(payload, discovery) };
}

export async function discoverUpstreamResources(
  ctx: DiscoveryContext,
  resourceType: ProviderResourceType,
  depth = 0,
): Promise<DiscoveryResult> {
  const { discovery } = resourceType;
  const pluralLower = resourceType.pluralLabel.toLowerCase();
  if (discovery.staticOptions) {
    return { ok: true, items: mapStaticOptions(discovery.staticOptions) };
  }

  let resolvedUrl = discovery.url;
  let awsRegion = ctx.awsRegion;
  if (resolvedUrl.includes("{region}")) {
    const candidate = ctx.effectiveResources.find((r) => r.kind === "region")?.id ?? awsRegion;
    if (!isValidAwsRegion(candidate)) {
      return { ok: false, error: `Select a valid region before browsing ${pluralLower}.` };
    }
    awsRegion = candidate;
    resolvedUrl = resolvedUrl.replaceAll("{region}", awsRegion);
  }

  if (resolvedUrl.includes("{parent}")) {
    const parentType = discovery.parentKind
      ? findProviderResourceType(ctx.provider.id, discovery.parentKind)
      : null;
    if (!parentType) {
      return { ok: false, error: `Cannot resolve parent resource for ${ctx.provider.name} ${pluralLower}.` };
    }

    const parents: Array<{ id: string; label: string }> = [];
    const seenParents = new Set<string>();
    for (const granted of ctx.effectiveResources) {
      if (granted.kind !== parentType.kind || seenParents.has(granted.id)) continue;
      seenParents.add(granted.id);
      parents.push({ id: granted.id, label: granted.label.trim() || granted.id });
    }

    if (parents.length === 0) {
      if (depth >= 1) {
        return { ok: false, error: `Select a ${parentType.label} first to browse ${pluralLower}.` };
      }
      const parentResult = await discoverUpstreamResources(ctx, parentType, depth + 1);
      if (!parentResult.ok) return parentResult;
      for (const item of parentResult.items) {
        if (seenParents.has(item.id)) continue;
        seenParents.add(item.id);
        parents.push({ id: item.id, label: item.label.trim() || item.id });
        if (parents.length >= MAX_DISCOVERED_PARENTS) break;
      }
      if (parents.length === 0) {
        return {
          ok: false,
          error: `No ${ctx.provider.name} ${parentType.label.toLowerCase()} was found for this connection. Select a ${parentType.label} first.`,
        };
      }
    }

    for (const parent of parents) {
      try {
        validateGrantedResource(ctx.provider.id, { kind: parentType.kind, id: parent.id, label: parent.label });
      } catch {
        return {
          ok: false,
          error: `Invalid ${ctx.provider.name} ${parentType.label.toLowerCase()} ID. Select a valid ${parentType.label} first.`,
        };
      }
    }

    const perParentResults = await Promise.all(
      parents.map(async (parent) => ({
        parent,
        res: await fetchDiscoveryUrl(
          ctx,
          resourceType,
          resolvedUrl.replaceAll("{parent}", encodeURIComponent(parent.id)),
          awsRegion,
        ),
      })),
    );

    const anySucceeded = perParentResults.some((entry) => entry.res.ok);
    if (!anySucceeded) {
      const firstFailure = perParentResults.find((entry) => !entry.res.ok);
      if (firstFailure && !firstFailure.res.ok) return firstFailure.res;
      return { ok: true, items: [] };
    }

    const scopeToParent = discovery.scopeIdToParent === true;
    const includeParentContext = scopeToParent || parents.length > 1;
    const merged: ProviderResourceOption[] = [];
    const seen = new Set<string>();
    for (const { parent, res } of perParentResults) {
      if (!res.ok) continue;
      for (const item of res.items) {
        const id = scopeToParent ? `${parent.id}/${item.id}` : item.id;
        if (seen.has(id)) continue;
        seen.add(id);
        const subtitle = includeParentContext
          ? item.subtitle
            ? `${parent.label} · ${item.subtitle}`.slice(0, 256)
            : parent.label.slice(0, 256)
          : item.subtitle;
        merged.push({
          id,
          label: item.label,
          ...(subtitle ? { subtitle } : {}),
        });
      }
    }
    return { ok: true, items: merged };
  }

  return fetchDiscoveryUrl(ctx, resourceType, resolvedUrl, awsRegion);
}
