import {
  ApiApproveBodySchema,
  ApiRequestAdminBodySchema,
  ApiResourcesPutBodySchema,
  doNames,
  findProviderResourceType,
  FlamingoError,
  hasScope,
  isValidApiId,
  isValidAwsRegion,
  isWithinOrgResources,
  matchProviderByHosts,
  mergeApiAvailableResourceTypes,
  toFlamingoError,
  validateGrantedResource,
  type ApiAccessContext,
  type ApiResourcesDiscoveryResponse,
  type AuthContext,
  type AwsOidcServiceId,
  type CustomResourceType,
  type DatabaseMeta,
  type GrantedResource,
  type PageApi,
  type PageApiGrantState,
  type PageApiStatus,
  type Provider,
  type ProviderResourceOption,
  type ProviderResourceType,
} from "@flamingo/protocol";
import { getAtFieldPath, signAwsRequest, validateAwsServiceHost } from "@flamingo/core";
import { auditActorFromAuth } from "../auth.ts";
import { databaseCodeRunner } from "../code/service.ts";
import {
  denied,
  isAwsOidc,
  isManagementUserAuth,
  isPersonalUserAuth,
  type ConnectionConsumerInspection,
  type Consumer,
} from "../dos/connections.ts";
import { credentialFields, oauthSettings, providerFor, sharedApi } from "../dos/shared-api.ts";
import type { Env } from "../env.ts";
import { bearerTokenFrom } from "../http.ts";
import { SITE_REQUEST_HEADER } from "./shell-config.ts";
import { resolveSiteViewer, resolveViewerName } from "./viewer.ts";

const SHARED_VIEW_HEADER = "X-Flamingo-Shared-View";
const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const MAX_DISCOVERY_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_DISCOVERED_PARENTS = 5;
const MAX_GATEKEEPER_RESOURCES = 200;
const GATEKEEPER_DISCOVERY_TIMEOUT_MS = 15_000;
const MISSING_LIST_RESOURCES_RE =
  /does not implement.*listResources|listResources.*not a function|no method.*listResources/i;
const RESOURCE_KIND_RE = /^[a-z0-9][a-z0-9_-]*$/;

interface InspectedPageApi {
  id: string;
  api: PageApi;
  status: Omit<PageApiStatus, "connectUrl">;
  consumer: Consumer | null;
}

function rejectSharedView(request: Request, action: string): void {
  if (request.headers.has(SHARED_VIEW_HEADER)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Shared view sessions cannot ${action}.`);
  }
}

async function resolveCaller(
  request: Request,
  env: Env,
  scope: { orgId: string; databaseId: string },
  requiredScope: "data:read" | "data:write",
) {
  const hasBearer = Boolean(bearerTokenFrom(request));
  if (!hasBearer && !request.headers.has(SITE_REQUEST_HEADER)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Browser calls to this API must come from a hosted site (send the ${SITE_REQUEST_HEADER} header), or use a bearer token.`,
    );
  }
  const { auth, session } = await resolveSiteViewer(env, request, scope);
  if (!hasScope(auth, requiredScope)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `This token lacks the '${requiredScope}' scope.`, {
      details: { requiredScope },
    });
  }
  const isSharedView = request.headers.has(SHARED_VIEW_HEADER);
  return {
    auth: { ...auth, personalSession: Boolean(session) && !isSharedView } satisfies AuthContext,
    session,
    isSharedView,
    hasBearer,
  };
}

async function readOptionalJsonBody(request: Request): Promise<unknown> {
  const text = (await request.text()).trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new FlamingoError("INVALID_QUERY", "Request body must be valid JSON.");
  }
}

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

function mapStaticOptions(options: readonly ProviderResourceOption[]): ProviderResourceOption[] {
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

type DiscoveryResult =
  | { ok: true; items: ProviderResourceOption[] }
  | { ok: false; error: string };

interface DiscoveryContext {
  provider: Provider;
  effectiveResources: readonly GrantedResource[];
  awsRegion: string;
  authHeaders: Readonly<Record<string, string>>;
  authQuery: Readonly<Record<string, string>>;
  awsOidcCred: {
    registration: Parameters<typeof credentialFields>[0] & { services: readonly AwsOidcServiceId[] };
    credentials: Parameters<typeof signAwsRequest>[0]["credentials"];
  } | null;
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

async function discoverResources(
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
      const parentResult = await discoverResources(ctx, parentType, depth + 1);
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

function oauthAccountDescriptor(
  info: ConnectionConsumerInspection,
  connectionAuth: Extract<PageApi["auth"], { type: "connection" }>,
) {
  if (!info.isUserOAuth || !info.registration || !info.grantKey) return null;
  const settings = oauthSettings(info.registration);
  return {
    app: info.connectionName,
    grant: info.grantKey,
    ...(info.instance ? { instance: info.instance } : {}),
    scopes: connectionAuth.scopes,
    scopesHandledByProvider: settings.scopesHandledByProvider,
    scopeImplications: settings.scopeImplications,
  };
}

function computePermissions(
  auth: AuthContext,
  info: ConnectionConsumerInspection | null,
  opts: { isSharedView: boolean; hasBearer: boolean },
) {
  const canManage = !opts.isSharedView && isManagementUserAuth(auth);
  const isOrgAdmin = canManage && Boolean(auth.member?.roles.includes("admin"));
  const isMaintainer = Boolean(canManage && auth.uid && info?.maintainers.includes(auth.uid));
  const canSetup = isOrgAdmin || isMaintainer;
  const canApprove = Boolean(info && info.exists && !info.suspended && (isOrgAdmin || isMaintainer));
  const isEligiblePersonalUser =
    !opts.isSharedView && isPersonalUserAuth(auth) && (Boolean(auth.personalSession) || opts.hasBearer);
  return { canSetup, canApprove, isEligiblePersonalUser };
}

function resolveProviderForApi(
  info: ConnectionConsumerInspection | null | undefined,
  hosts: readonly string[],
): Provider | undefined {
  return info?.registration ? providerFor(info.registration) : matchProviderByHosts(hosts);
}

function findCustomResourceType(api: PageApi, kind: string): CustomResourceType | null {
  return api.resourceTypes?.find((rt) => rt.kind === kind) ?? null;
}

function compileCustomIdPatterns(api: PageApi): Map<string, RegExp | null> {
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

function isSafeCustomResourceId(id: string): boolean {
  if (!id || id.length > 256) return false;
  if (id.includes("..")) return false;
  if (/[\x00-\x1f\x7f]/.test(id)) return false;
  return true;
}

function validateCustomGrantedResource(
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

function validateApiGrantedResource(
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

function sanitizeDisplayText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 256) : undefined;
}

function sanitizeGatekeeperResources(raw: unknown): ProviderResourceOption[] {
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

function sanitizeGatekeeperErrorMessage(bindingName: string, rawMessage: string): string {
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

async function discoverGatekeeperResources(
  env: Env,
  origin: string,
  scope: { orgId: string; databaseId: string },
  auth: AuthContext,
  bindingName: string,
  kind: string,
): Promise<DiscoveryResult> {
  const missingMsg = `Gatekeeper binding '${bindingName}' does not expose listResources(kind).`;
  const timeoutMsg = `Gatekeeper binding '${bindingName}' timed out while listing resources.`;
  const runner = databaseCodeRunner(env, origin, scope);
  let conn: Awaited<ReturnType<typeof runner.connect>> | null = null;
  try {
    conn = await runner.connect(auth);
    if (!conn.bindings.includes(bindingName)) {
      return { ok: false, error: missingMsg };
    }
    const binding = (await conn.binding(bindingName)) as {
      listResources?: (kind: string) => Promise<unknown>;
    };
    if (typeof binding?.listResources !== "function") {
      return { ok: false, error: missingMsg };
    }

    let rawResult: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const rpcCall = Promise.resolve(binding.listResources(kind));
      rpcCall.then(
        (lateResult) => {
          if (timedOut && lateResult && (typeof lateResult === "object" || typeof lateResult === "function")) {
            (lateResult as Partial<Disposable>)[Symbol.dispose]?.();
          }
        },
        () => {},
      );
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new FlamingoError("CODE_TIMEOUT", timeoutMsg));
        }, GATEKEEPER_DISCOVERY_TIMEOUT_MS);
      });
      rawResult = await Promise.race([rpcCall, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    let cloned: unknown;
    try {
      cloned = structuredClone(rawResult);
    } catch {
      return { ok: false, error: `Gatekeeper binding '${bindingName}' returned an invalid resource list.` };
    } finally {
      if (rawResult && (typeof rawResult === "object" || typeof rawResult === "function")) {
        (rawResult as Partial<Disposable>)[Symbol.dispose]?.();
      }
    }

    if (!Array.isArray(cloned)) {
      return { ok: false, error: `Gatekeeper binding '${bindingName}' returned an invalid resource list.` };
    }
    return { ok: true, items: sanitizeGatekeeperResources(cloned) };
  } catch (err) {
    const flg = toFlamingoError(err);
    const msg = flg.message || "";
    if (
      (err instanceof TypeError || flg.code === "CODE_ERROR" || flg.code === "INTERNAL_ERROR") &&
      MISSING_LIST_RESOURCES_RE.test(msg)
    ) {
      return { ok: false, error: missingMsg };
    }
    if (flg.code === "CODE_TIMEOUT") {
      return { ok: false, error: timeoutMsg };
    }
    if (flg.code === "FORBIDDEN_SCOPE") {
      return { ok: false, error: flg.message };
    }
    return { ok: false, error: sanitizeGatekeeperErrorMessage(bindingName, msg) };
  } finally {
    await conn?.close().catch(() => undefined);
  }
}

async function buildAccessState(
  env: Env,
  url: URL,
  scope: { orgId: string; databaseId: string },
  auth: AuthContext,
  inspected: InspectedPageApi,
  dbMeta: DatabaseMeta | null,
  info: ConnectionConsumerInspection | null,
  opts: { isSharedView: boolean; hasBearer: boolean; oauthConnected?: boolean },
) {
  const providerEntry = resolveProviderForApi(info, inspected.api.hosts);
  const availableResourceTypes = mergeApiAvailableResourceTypes(providerEntry?.id, inspected.api.resourceTypes);

  const { canSetup, canApprove, isEligiblePersonalUser } = computePermissions(auth, info, opts);

  const base = `${url.origin}/v1/orgs/${encodeURIComponent(scope.orgId)}/dbs/${encodeURIComponent(scope.databaseId)}/apis`;
  const connectionAuth = inspected.api.auth.type === "connection" ? inspected.api.auth : null;
  const connectionName = connectionAuth ? connectionAuth.name : null;

  let authType: PageApi["auth"]["type"] = inspected.status.auth;
  let tokens: "viewer" | "installer" | null = inspected.status.tokens;
  let connected: boolean | null = inspected.status.connected;
  let grantState: PageApiGrantState = "ready";
  let resources: GrantedResource[] = [];
  let canEditResources = false;
  let needsGrant = false;

  if (connectionAuth) {
    if (!info || !info.exists || info.suspended) {
      grantState = "needs_setup";
      needsGrant = true;
    } else if (!info.hasGrant) {
      grantState = "needs_grant";
      needsGrant = true;
    } else if (info.isUserOAuth && info.registration && info.grantKey) {
      authType = "oauth2";
      tokens = "viewer";
      if (opts.oauthConnected !== undefined) {
        connected = opts.oauthConnected;
      } else if (isEligiblePersonalUser && auth.uid) {
        const account = oauthAccountDescriptor(info, connectionAuth)!;
        const accountState = await env.MEMBER_DO.getByName(doNames.member(scope.orgId, auth.uid)).accountStatus(account);
        connected = accountState.connected;
      } else {
        connected = false;
      }
      grantState = connected ? "ready" : "needs_connect";
      resources = info.resources;
      canEditResources = isEligiblePersonalUser;
    } else {
      authType = "headers";
      tokens = null;
      connected = null;
      grantState = "ready";
      resources = info.resources;
      canEditResources = canApprove;
    }
  } else {
    grantState = authType === "oauth2" && connected === false ? "needs_connect" : "ready";
  }

  const connectUrl = authType === "oauth2" ? `${base}/${encodeURIComponent(inspected.id)}/connect` : null;
  const setupUrl = providerEntry
    ? `/settings/connections?setup=${encodeURIComponent(providerEntry.id)}`
    : "/settings/connections";
  const requestedScopes =
    inspected.api.auth.type === "connection" || inspected.api.auth.type === "oauth2"
      ? inspected.api.auth.scopes
      : [];

  const access: ApiAccessContext = {
    apiId: inspected.id,
    apiName: inspected.api.name ?? null,
    provider: providerEntry?.id ?? null,
    providerName: providerEntry?.name ?? null,
    hosts: inspected.api.hosts,
    auth: authType,
    tokens,
    connectionName,
    grantState,
    connected,
    connectUrl,
    canSetup,
    canApprove,
    canEditResources,
    setupUrl,
    databaseTitle: dbMeta?.name ?? "Database",
    requestedScopes,
    requestedAutomation: Boolean(info?.automated),
    availableResourceTypes,
    resources,
  };

  const status: PageApiStatus = {
    id: inspected.id,
    ...(providerEntry ? { provider: providerEntry.id } : {}),
    name: inspected.api.name ?? null,
    hosts: inspected.api.hosts,
    auth: authType,
    tokens,
    connected,
    connectUrl,
    ...(needsGrant ? { needsGrant: true } : {}),
    connectionName,
    grantState,
    resources,
    availableResourceTypes: availableResourceTypes.map((r) => r.kind),
  };

  return { access, status, inspected, info, providerEntry };
}

async function loadAccessState(
  env: Env,
  url: URL,
  scope: { orgId: string; databaseId: string },
  auth: AuthContext,
  apiId: string,
  opts: { isSharedView: boolean; hasBearer: boolean },
) {
  const db = env.DATABASE_DO.getByName(doNames.database(scope.orgId, scope.databaseId));
  const org = env.ORG_DO.getByName(doNames.org(scope.orgId));

  const [inspected, dbMeta] = await Promise.all([
    db.inspectPageApi(auth, apiId),
    org.getDatabaseMeta(scope.databaseId),
  ]);

  let info: ConnectionConsumerInspection | null = null;
  if (inspected.consumer) {
    const [single] = await org.inspectConnectionsForConsumers([inspected.consumer], auth);
    info = single ?? null;
  }

  return buildAccessState(env, url, scope, auth, inspected, dbMeta, info, opts);
}

async function handleGetAccess(
  request: Request,
  env: Env,
  url: URL,
  scope: { orgId: string; databaseId: string },
  apiId: string,
): Promise<Response> {
  const { auth, isSharedView, hasBearer } = await resolveCaller(request, env, scope, "data:read");
  const { access } = await loadAccessState(env, url, scope, auth, apiId, { isSharedView, hasBearer });
  return Response.json(access, { headers: NO_STORE_HEADERS });
}

async function handleApprove(
  request: Request,
  env: Env,
  url: URL,
  scope: { orgId: string; databaseId: string },
  apiId: string,
): Promise<Response> {
  rejectSharedView(request, "approve API connections");
  const { auth, isSharedView, hasBearer } = await resolveCaller(request, env, scope, "data:write");
  const parsed = ApiApproveBodySchema.safeParse(await readOptionalJsonBody(request));
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", parsed.error.issues[0]?.message ?? "Invalid approve payload.", {
      details: { issues: parsed.error.issues },
    });
  }

  const db = env.DATABASE_DO.getByName(doNames.database(scope.orgId, scope.databaseId));
  const org = env.ORG_DO.getByName(doNames.org(scope.orgId));
  const [inspected, dbMeta] = await Promise.all([
    db.inspectPageApi(auth, apiId),
    org.getDatabaseMeta(scope.databaseId),
  ]);
  if (!inspected.consumer) {
    throw new FlamingoError("INVALID_QUERY", `Outside API '${apiId}' does not use an organization connection.`);
  }

  let validatedResources: GrantedResource[] | undefined;
  if (parsed.data.resources !== undefined) {
    if (parsed.data.resources.length > 0) {
      const [info] = await org.inspectConnectionsForConsumers([inspected.consumer], auth);
      const providerEntry = resolveProviderForApi(info, inspected.api.hosts);
      if (!providerEntry && !inspected.api.resourceTypes?.length) {
        throw new FlamingoError("INVALID_QUERY", "This connection's provider does not support sub-account resource grants.");
      }
      const customPatterns = compileCustomIdPatterns(inspected.api);
      validatedResources = parsed.data.resources.map((item) =>
        validateApiGrantedResource(providerEntry, inspected.api, item, customPatterns),
      );
    } else {
      validatedResources = [];
    }
  }

  const approved = await org.approveConnectionGrant(
    auth,
    {
      consumer: inspected.consumer,
      ...(parsed.data.automation !== undefined ? { automated: parsed.data.automation } : {}),
      ...(validatedResources !== undefined ? { resources: validatedResources } : {}),
    },
    auditActorFromAuth(auth, "api"),
  );

  const updated = await buildAccessState(env, url, scope, auth, inspected, dbMeta, approved.inspection, {
    isSharedView,
    hasBearer,
  });
  return Response.json({ ok: true, access: updated.access, status: updated.status }, { headers: NO_STORE_HEADERS });
}

async function handleRequestAdmin(
  request: Request,
  env: Env,
  url: URL,
  scope: { orgId: string; databaseId: string },
  apiId: string,
): Promise<Response> {
  rejectSharedView(request, "request organization admin access");
  const { auth } = await resolveCaller(request, env, scope, "data:read");
  if (auth.isGuest || !auth.uid || auth.principalType !== "user") {
    denied("Sign in as an organization member to request connection access.");
  }
  const parsed = ApiRequestAdminBodySchema.safeParse(await readOptionalJsonBody(request));
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", parsed.error.issues[0]?.message ?? "Invalid request payload.", {
      details: { issues: parsed.error.issues },
    });
  }

  const db = env.DATABASE_DO.getByName(doNames.database(scope.orgId, scope.databaseId));
  const org = env.ORG_DO.getByName(doNames.org(scope.orgId));

  const [inspected, dbMeta, viewerName] = await Promise.all([
    db.inspectPageApi(auth, apiId),
    org.getDatabaseMeta(scope.databaseId),
    resolveViewerName(env, auth),
  ]);

  const connectionName = inspected.api.auth.type === "connection" ? inspected.api.auth.name : apiId;
  const provider = matchProviderByHosts(inspected.api.hosts);
  const result = await org.requestConnectionAccess(auth, {
    databaseId: scope.databaseId,
    databaseTitle: dbMeta?.name ?? "Database",
    apiId,
    connectionName,
    providerId: provider?.id ?? null,
    requesterLabel: viewerName ?? "Team member",
    reason: parsed.data.reason?.trim() || null,
    origin: url.origin,
  });

  return Response.json(
    {
      ok: true,
      notifiedCount: result.notifiedCount,
      ...(result.rateLimited ? { rateLimited: true } : {}),
    },
    { headers: NO_STORE_HEADERS },
  );
}

async function resolveViewerOAuthDiscoveryToken(
  env: Env,
  auth: AuthContext,
  consumer: Consumer,
): Promise<string> {
  const api = await sharedApi(env, { ...auth, personalSession: true }, consumer);
  return env.MEMBER_DO.getByName(doNames.member(auth.orgId, auth.uid!)).accountAccess(
    api.account,
    await api.client(),
  );
}

async function handleDiscoverResources(
  request: Request,
  env: Env,
  url: URL,
  scope: { orgId: string; databaseId: string },
  apiId: string,
): Promise<Response> {
  rejectSharedView(request, "browse connection resources");
  const { auth, isSharedView, hasBearer } = await resolveCaller(request, env, scope, "data:read");
  if ((!auth.personalSession && !hasBearer) || (!isPersonalUserAuth(auth) && !isManagementUserAuth(auth))) {
    denied("Sign in with a personal session or user token to browse resources.");
  }

  const kind = url.searchParams.get("kind")?.trim() ?? "";
  if (!kind) {
    throw new FlamingoError("INVALID_QUERY", "Specify a 'kind' query parameter.");
  }
  if (kind.length > 64 || !RESOURCE_KIND_RE.test(kind)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid resource kind '${kind}'.`);
  }

  const db = env.DATABASE_DO.getByName(doNames.database(scope.orgId, scope.databaseId));
  const org = env.ORG_DO.getByName(doNames.org(scope.orgId));
  const inspected = await db.inspectPageApi(auth, apiId);
  const info: ConnectionConsumerInspection | null = inspected.consumer
    ? (await org.inspectConnectionsForConsumers([inspected.consumer], auth))[0] ?? null
    : null;

  const providerEntry = resolveProviderForApi(info, inspected.api.hosts);
  const catalogResourceType = providerEntry ? findProviderResourceType(providerEntry.id, kind) : null;
  const customResourceType = findCustomResourceType(inspected.api, kind);
  const gatekeeperBinding = inspected.api.gatekeeperBinding;

  const effectiveResources = info?.hasGrant ? info.resources : [];
  const selected = effectiveResources.filter((r) => r.kind === kind);

  if (!catalogResourceType) {
    if (!customResourceType) {
      if (providerEntry) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Provider '${providerEntry.id}' does not support resource kind '${kind}'.`,
        );
      }
      throw new FlamingoError("INVALID_QUERY", `This API does not support resource kind '${kind}'.`);
    }
    const label = customResourceType.label;
    const pluralLabel = customResourceType.pluralLabel ?? `${customResourceType.label}s`;
    if (!gatekeeperBinding) {
      const body: ApiResourcesDiscoveryResponse = {
        kind: customResourceType.kind,
        label,
        pluralLabel,
        enforced: false,
        items: [],
        selected,
        error: "Configure a gatekeeperBinding on this API to browse custom resources.",
      };
      return Response.json(body, { headers: NO_STORE_HEADERS });
    }
    const result = await discoverGatekeeperResources(env, url.origin, scope, auth, gatekeeperBinding, kind);
    const body: ApiResourcesDiscoveryResponse = {
      kind: customResourceType.kind,
      label,
      pluralLabel,
      enforced: false,
      items: result.ok ? result.items : [],
      selected,
      ...(result.ok ? {} : { error: result.error }),
    };
    return Response.json(body, { headers: NO_STORE_HEADERS });
  }

  const provider = providerEntry!;
  const resourceType = catalogResourceType;
  const enforced = resourceType.enforced !== false;
  const discoveryResponse = (items: ProviderResourceOption[], error?: string): Response => {
    const body: ApiResourcesDiscoveryResponse = {
      kind: resourceType.kind,
      label: resourceType.label,
      pluralLabel: resourceType.pluralLabel,
      enforced,
      items,
      selected,
      ...(error !== undefined ? { error } : {}),
    };
    return Response.json(body, { headers: NO_STORE_HEADERS });
  };

  const { discovery } = resourceType;
  if (discovery.staticOptions) {
    return discoveryResponse(mapStaticOptions(discovery.staticOptions));
  }

  if (!inspected.consumer || !info || !info.exists || info.suspended || !info.registration) {
    return discoveryResponse([], "Set up this organization connection first to browse available resources.");
  }

  const { canApprove } = computePermissions(auth, info, { isSharedView, hasBearer });
  const registration = info.registration;
  const awsRegion = isAwsOidc(registration) ? registration.region : "us-east-1";

  let authHeaders: Record<string, string> = {};
  let authQuery: Record<string, string> = {};
  let awsOidcCred: DiscoveryContext["awsOidcCred"] = null;

  if (info.isUserOAuth) {
    if (!info.hasGrant) {
      return discoveryResponse([], "Approve this connection for this database before browsing resources.");
    }
    let token: string;
    try {
      token = await resolveViewerOAuthDiscoveryToken(env, auth, inspected.consumer);
    } catch (err) {
      const code = toFlamingoError(err).code;
      if (code === "API_NOT_CONNECTED" || code === "UNAUTHENTICATED") {
        return discoveryResponse([], "Connect your account first to browse available resources.");
      }
      return discoveryResponse([], "Could not obtain your account credentials to browse resources.");
    }
    const fields = credentialFields(registration, token);
    authHeaders = fields.headers;
    authQuery = fields.query;
  } else {
    if (!canApprove) {
      denied("Only an organization admin or connection maintainer can browse resources for a shared connection.");
    }
    let cred;
    try {
      cred = await org.connectionDiscoveryCredential(auth, info.connectionName, url.origin);
    } catch (err) {
      const flg = toFlamingoError(err);
      if (flg.code === "FORBIDDEN_SCOPE") throw flg;
      return discoveryResponse(
        [],
        `Could not obtain ${provider.name} credentials to browse ${resourceType.pluralLabel.toLowerCase()}.`,
      );
    }
    if (cred.kind === "aws_oidc") {
      awsOidcCred = cred;
    } else {
      const secret = cred.kind === "bearer" ? cred.token : cred.secret;
      const fields = credentialFields(cred.registration, secret);
      authHeaders = fields.headers;
      authQuery = fields.query;
    }
  }

  const result = await discoverResources(
    {
      provider,
      effectiveResources,
      awsRegion,
      authHeaders,
      authQuery,
      awsOidcCred,
    },
    resourceType,
  );
  return result.ok ? discoveryResponse(result.items) : discoveryResponse([], result.error);
}

async function handlePutResources(
  request: Request,
  env: Env,
  url: URL,
  scope: { orgId: string; databaseId: string },
  apiId: string,
): Promise<Response> {
  rejectSharedView(request, "update resource grants");
  const { auth, isSharedView, hasBearer } = await resolveCaller(request, env, scope, "data:write");
  const parsed = ApiResourcesPutBodySchema.safeParse(await readOptionalJsonBody(request));
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", parsed.error.issues[0]?.message ?? "Invalid resources payload.", {
      details: { issues: parsed.error.issues },
    });
  }

  const db = env.DATABASE_DO.getByName(doNames.database(scope.orgId, scope.databaseId));
  const org = env.ORG_DO.getByName(doNames.org(scope.orgId));
  const [inspected, dbMeta] = await Promise.all([
    db.inspectPageApi(auth, apiId),
    org.getDatabaseMeta(scope.databaseId),
  ]);
  const connectionAuth = inspected.api.auth.type === "connection" ? inspected.api.auth : null;
  if (!inspected.consumer || !connectionAuth) {
    denied("You do not have permission to update granted resources for this API.");
  }

  const [info] = await org.inspectConnectionsForConsumers([inspected.consumer], auth);
  if (!info || !info.exists || info.suspended || !info.hasGrant) {
    denied("You do not have permission to update granted resources for this API.");
  }

  const { canApprove, isEligiblePersonalUser } = computePermissions(auth, info, { isSharedView, hasBearer });
  const canEditResources = info.isUserOAuth ? isEligiblePersonalUser : canApprove;
  if (!canEditResources) {
    denied("You do not have permission to update granted resources for this API.");
  }

  const providerEntry = resolveProviderForApi(info, inspected.api.hosts);
  if (!providerEntry && !inspected.api.resourceTypes?.length) {
    throw new FlamingoError("INVALID_QUERY", "This API does not match a provider with selectable resources.");
  }

  const kind = parsed.data.kind;
  const rawResources: GrantedResource[] = "clear" in parsed.data ? [] : parsed.data.resources;

  if (kind !== undefined) {
    const catalogType = providerEntry ? findProviderResourceType(providerEntry.id, kind) : null;
    const customType = findCustomResourceType(inspected.api, kind);
    if (!catalogType && !customType) {
      if (providerEntry) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Provider '${providerEntry.id}' does not support resource kind '${kind}'.`,
        );
      }
      throw new FlamingoError("INVALID_QUERY", `This API does not support resource kind '${kind}'.`);
    }
    for (const item of rawResources) {
      if (item.kind !== kind) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Every resource must match kind '${kind}' (got '${item.kind}').`,
        );
      }
    }
  }

  const customPatterns = compileCustomIdPatterns(inspected.api);
  const validated = rawResources.map((item) =>
    validateApiGrantedResource(providerEntry, inspected.api, item, customPatterns),
  );

  let updatedInfo: ConnectionConsumerInspection;
  let oauthConnected: boolean | undefined;

  if (info.isUserOAuth) {
    if (!auth.uid) denied("Sign in to save personal resource selections.");
    for (const item of validated) {
      if (!isWithinOrgResources(info.orgResources, item)) {
        denied(`Resource '${item.id}' (${item.kind}) is outside the organization grant ceiling for this database.`);
      }
    }
    const account = oauthAccountDescriptor(info, connectionAuth);
    const [res, accountState] = await Promise.all([
      org.setViewerResources(auth, info.connectionName, scope.databaseId, auth.uid, kind, validated, apiId),
      account && isEligiblePersonalUser
        ? env.MEMBER_DO.getByName(doNames.member(scope.orgId, auth.uid)).accountStatus(account)
        : Promise.resolve({ connected: false }),
    ]);
    updatedInfo = {
      ...info,
      viewerResources: res.viewerResources,
      resources: res.resources,
    };
    oauthConnected = accountState.connected;
  } else {
    const updatedOrgResources = await org.setGrantResources(
      auth,
      info.connectionName,
      scope.databaseId,
      kind,
      validated,
      auditActorFromAuth(auth, "api"),
      apiId,
    );
    updatedInfo = {
      ...info,
      orgResources: updatedOrgResources,
      resources: updatedOrgResources,
    };
  }

  const updated = await buildAccessState(env, url, scope, auth, inspected, dbMeta, updatedInfo, {
    isSharedView,
    hasBearer,
    ...(oauthConnected !== undefined ? { oauthConnected } : {}),
  });
  return Response.json(
    { ok: true, resources: updated.access.resources, status: updated.status },
    { headers: NO_STORE_HEADERS },
  );
}

/** Route `/v1/orgs/:t/dbs/:d/apis/:apiId/{access,approve,request-admin,resources}`. */
export async function handleApiResourceRoute(
  request: Request,
  env: Env,
  url: URL,
  scope: { orgId: string; databaseId: string },
  apiId: string,
  action: string | undefined,
): Promise<Response | null> {
  const isKnownRoute =
    (action === "access" && request.method === "GET") ||
    (action === "approve" && request.method === "POST") ||
    (action === "request-admin" && request.method === "POST") ||
    (action === "resources" && (request.method === "GET" || request.method === "PUT"));
  if (!isKnownRoute) return null;
  if (!isValidApiId(apiId)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid API ID '${apiId}'.`);
  }
  if (action === "access" && request.method === "GET") {
    return handleGetAccess(request, env, url, scope, apiId);
  }
  if (action === "approve" && request.method === "POST") {
    return handleApprove(request, env, url, scope, apiId);
  }
  if (action === "request-admin" && request.method === "POST") {
    return handleRequestAdmin(request, env, url, scope, apiId);
  }
  if (action === "resources" && request.method === "GET") {
    return handleDiscoverResources(request, env, url, scope, apiId);
  }
  return handlePutResources(request, env, url, scope, apiId);
}
