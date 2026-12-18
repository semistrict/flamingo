import { z } from "zod";
import {
  doNames,
  findProviderResourceType,
  FlamingoError,
  GrantedResourceSchema,
  hasScope,
  isValidAwsRegion,
  matchProviderByHosts,
  toFlamingoError,
  validateGrantedResource,
  type AuthContext,
  type GrantedResource,
  type PageApi,
  type PageApiGrantState,
  type PageApiStatus,
  type ProviderId,
  type ProviderResourceOption,
} from "@flamingo/protocol";
import { getAtFieldPath, signAwsRequest, validateAwsServiceHost } from "@flamingo/core";
import { auditActorFromAuth } from "../auth.ts";
import { deriveUserId, listBouncerOrgMembers } from "../bouncer.ts";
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

export interface ApiAccessResourceTypeSummary {
  kind: string;
  label: string;
  pluralLabel: string;
  description: string;
}

export interface ApiAccessContext {
  apiId: string;
  apiName: string | null;
  provider: ProviderId | null;
  providerName: string | null;
  hosts: string[];
  auth: PageApi["auth"]["type"];
  tokens: "viewer" | "installer" | null;
  connectionName: string | null;
  grantState: PageApiGrantState;
  connected: boolean | null;
  connectUrl: string | null;
  canSetup: boolean;
  canApprove: boolean;
  canEditResources: boolean;
  setupUrl: string;
  databaseTitle: string;
  requestedScopes: string[];
  requestedAutomation: boolean;
  availableResourceTypes: ApiAccessResourceTypeSummary[];
  resources: GrantedResource[];
}

const ApproveBodySchema = z.object({
  automation: z.boolean().optional(),
  resources: z.array(GrantedResourceSchema).max(64).optional(),
}).strict();

const RequestAdminBodySchema = z.object({
  reason: z.string().max(500).optional(),
}).strict();

const PutResourcesBodySchema = z.object({
  kind: z.string().min(1).max(64).optional(),
  resources: z.array(GrantedResourceSchema).max(64),
}).strict();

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

function decodeXmlEntities(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"")
    .replaceAll("&apos;", "'");
}

function parseAwsS3BucketsXml(xml: string): ProviderResourceOption[] {
  const items: ProviderResourceOption[] = [];
  const seen = new Set<string>();
  const bucketRe = /<Bucket\b[^>]*>([\s\S]*?)<\/Bucket>/gi;
  let match: RegExpExecArray | null;
  while ((match = bucketRe.exec(xml)) !== null) {
    const nameMatch = /<Name\b[^>]*>([\s\S]*?)<\/Name>/i.exec(match[1]!);
    if (!nameMatch) continue;
    const name = decodeXmlEntities(nameMatch[1]!).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    items.push({ id: name, label: name });
  }
  return items;
}

function extractJsonResources(
  payload: unknown,
  discovery: { itemsPath?: string; idField: string; labelField: string; subtitleField?: string },
): ProviderResourceOption[] {
  const rawList = discovery.itemsPath ? getAtFieldPath(payload, discovery.itemsPath) : payload;
  if (!Array.isArray(rawList)) return [];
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
    const rawLabel = getAtFieldPath(entry, discovery.labelField);
    const label = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim() : id;
    const rawSubtitle = discovery.subtitleField ? getAtFieldPath(entry, discovery.subtitleField) : undefined;
    const subtitle = typeof rawSubtitle === "string" && rawSubtitle.trim()
      ? rawSubtitle.trim().slice(0, 256)
      : undefined;
    items.push({ id, label, ...(subtitle ? { subtitle } : {}) });
  }
  return items;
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

  const providerEntry =
    (info?.registration ? providerFor(info.registration) : undefined) ?? matchProviderByHosts(inspected.api.hosts);
  const availableResourceTypes: ApiAccessResourceTypeSummary[] =
    providerEntry?.resourceTypes?.map(({ kind, label, pluralLabel, description }) => ({
      kind,
      label,
      pluralLabel,
      description,
    })) ?? [];

  const canManage = !opts.isSharedView && isManagementUserAuth(auth);
  const isOrgAdmin = canManage && Boolean(auth.member?.roles.includes("admin"));
  const isMaintainer = Boolean(canManage && auth.uid && info?.maintainers.includes(auth.uid));
  const canSetup = isOrgAdmin || isMaintainer;
  const canApprove = Boolean(info && info.exists && !info.suspended && (isOrgAdmin || isMaintainer));
  const isEligiblePersonalUser =
    !opts.isSharedView && isPersonalUserAuth(auth) && (Boolean(auth.personalSession) || opts.hasBearer);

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
      if (isEligiblePersonalUser && auth.uid) {
        const settings = oauthSettings(info.registration);
        const account = {
          app: info.connectionName,
          grant: info.grantKey,
          ...(info.instance ? { instance: info.instance } : {}),
          scopes: connectionAuth.scopes,
          scopesHandledByProvider: settings.scopesHandledByProvider,
          scopeImplications: settings.scopeImplications,
        };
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

  const connectUrl = authType === "oauth2" ? `${base}/${encodeURIComponent(apiId)}/connect` : null;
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
  const parsed = ApproveBodySchema.safeParse(await readOptionalJsonBody(request));
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", parsed.error.issues[0]?.message ?? "Invalid approve payload.", {
      details: { issues: parsed.error.issues },
    });
  }

  const { inspected, info, providerEntry } = await loadAccessState(env, url, scope, auth, apiId, {
    isSharedView,
    hasBearer,
  });
  if (!inspected.consumer) {
    throw new FlamingoError("INVALID_QUERY", `Outside API '${apiId}' does not use an organization connection.`);
  }
  if (!info || !info.exists || info.suspended) {
    denied("Set up and resume this organization connection in Settings before approving access.");
  }

  let validatedResources: GrantedResource[] | undefined;
  if (parsed.data.resources !== undefined) {
    if (parsed.data.resources.length > 0 && !providerEntry) {
      throw new FlamingoError("INVALID_QUERY", "This connection's provider does not support sub-account resource grants.");
    }
    validatedResources = parsed.data.resources.map((item) => validateGrantedResource(providerEntry!.id, item));
  }

  const org = env.ORG_DO.getByName(doNames.org(scope.orgId));
  await org.approveConnectionGrant(
    auth,
    {
      consumer: inspected.consumer,
      automated: Boolean(parsed.data.automation),
      ...(validatedResources !== undefined ? { resources: validatedResources } : {}),
    },
    auditActorFromAuth(auth, "api"),
  );

  const updated = await loadAccessState(env, url, scope, auth, apiId, { isSharedView, hasBearer });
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
  const { auth, session } = await resolveCaller(request, env, scope, "data:read");
  if (auth.isGuest || !auth.uid || auth.principalType !== "user") {
    denied("Sign in as an organization member to request connection access.");
  }
  const parsed = RequestAdminBodySchema.safeParse(await readOptionalJsonBody(request));
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", parsed.error.issues[0]?.message ?? "Invalid request payload.", {
      details: { issues: parsed.error.issues },
    });
  }

  const db = env.DATABASE_DO.getByName(doNames.database(scope.orgId, scope.databaseId));
  const org = env.ORG_DO.getByName(doNames.org(scope.orgId));

  const [inspected, dbMeta, viewerName, bouncerAdminIds] = await Promise.all([
    db.inspectPageApi(auth, apiId),
    org.getDatabaseMeta(scope.databaseId),
    resolveViewerName(env, auth),
    session?.bouncerOrgId
      ? listBouncerOrgMembers(env, url.origin, session)
          .then(async ({ members }) => {
            const admins = members.filter((m) => m.status === "active" && m.roles.includes("admin") && m.user_sub);
            return Promise.all(admins.map((m) => deriveUserId(session.issuer, m.user_sub!)));
          })
          .catch(() => [] as string[])
      : Promise.resolve([] as string[]),
  ]);

  const connectionName = inspected.api.auth.type === "connection" ? inspected.api.auth.name : apiId;
  const provider = matchProviderByHosts(inspected.api.hosts);
  const result = await org.requestConnectionAccess({
    databaseId: scope.databaseId,
    databaseTitle: dbMeta?.name ?? "Database",
    apiId,
    connectionName,
    providerId: provider?.id ?? null,
    requesterUid: auth.uid,
    requesterLabel: viewerName ?? "Team member",
    reason: parsed.data.reason?.trim() || null,
    ...(bouncerAdminIds.length ? { extraAdminUserIds: bouncerAdminIds } : {}),
    origin: url.origin,
  });

  return Response.json({ ok: true, notifiedCount: result.notifiedCount }, { headers: NO_STORE_HEADERS });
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

  const { access, inspected, info, providerEntry } = await loadAccessState(env, url, scope, auth, apiId, {
    isSharedView,
    hasBearer,
  });
  if (!providerEntry) {
    throw new FlamingoError("INVALID_QUERY", "This API does not match a provider with selectable resources.");
  }
  const resourceType = findProviderResourceType(providerEntry.id, kind);
  if (!resourceType) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Provider '${providerEntry.id}' does not support resource kind '${kind}'.`,
    );
  }

  const selected = access.resources.filter((r) => r.kind === kind);
  const { discovery } = resourceType;

  if (discovery.staticOptions) {
    const items: ProviderResourceOption[] = discovery.staticOptions.map((o) => ({
      id: o.id,
      label: o.label,
      ...(o.subtitle ? { subtitle: o.subtitle } : {}),
    }));
    return Response.json(
      {
        kind: resourceType.kind,
        label: resourceType.label,
        pluralLabel: resourceType.pluralLabel,
        items,
        selected,
      },
      { headers: NO_STORE_HEADERS },
    );
  }

  const errorResult = (message: string) =>
    Response.json(
      {
        kind: resourceType.kind,
        label: resourceType.label,
        pluralLabel: resourceType.pluralLabel,
        items: [],
        selected,
        error: message,
      },
      { headers: NO_STORE_HEADERS },
    );

  if (!inspected.consumer || !info || !info.exists || info.suspended || !info.registration) {
    return errorResult("Set up this organization connection first to browse available resources.");
  }

  const registration = info.registration;
  let resolvedUrl = discovery.url;
  let awsRegion = isAwsOidc(registration) ? registration.region : "us-east-1";
  if (resolvedUrl.includes("{region}")) {
    const grantedRegion = access.resources.find((r) => r.kind === "region")?.id;
    const candidate = grantedRegion ?? awsRegion;
    if (!isValidAwsRegion(candidate)) {
      return errorResult("Select a valid AWS region before browsing S3 buckets.");
    }
    awsRegion = candidate;
    resolvedUrl = resolvedUrl.replaceAll("{region}", awsRegion);
  }

  const targetUrl = new URL(resolvedUrl);
  let outgoingHeaders = new Headers();

  if (info.isUserOAuth) {
    if (!info.hasGrant) {
      return errorResult("Approve this connection for this database before browsing resources.");
    }
    let token: string;
    try {
      token = await resolveViewerOAuthDiscoveryToken(env, auth, inspected.consumer);
    } catch (err) {
      const code = toFlamingoError(err).code;
      if (code === "API_NOT_CONNECTED" || code === "UNAUTHENTICATED") {
        return errorResult("Connect your account first to browse available resources.");
      }
      return errorResult("Could not obtain your account credentials to browse resources.");
    }
    const { headers, query } = credentialFields(registration, token);
    for (const [k, v] of Object.entries(headers)) outgoingHeaders.set(k, v);
    for (const [k, v] of Object.entries(query)) targetUrl.searchParams.set(k, v);
  } else {
    if (!access.canApprove) {
      denied("Only an organization admin or connection maintainer can browse resources for a shared connection.");
    }
    const org = env.ORG_DO.getByName(doNames.org(scope.orgId));
    let cred;
    try {
      cred = await org.connectionDiscoveryCredential(auth, info.connectionName, url.origin);
    } catch (err) {
      const flg = toFlamingoError(err);
      if (flg.code === "FORBIDDEN_SCOPE") throw flg;
      return errorResult(`Could not obtain ${providerEntry.name} credentials to browse ${resourceType.pluralLabel.toLowerCase()}.`);
    }
    if (cred.kind === "aws_oidc") {
      const { headers } = credentialFields(cred.registration, "");
      for (const [k, v] of Object.entries(headers)) outgoingHeaders.set(k, v);
      for (const [k, v] of Object.entries(discovery.headers ?? {})) outgoingHeaders.set(k, v);
      try {
        const validated = validateAwsServiceHost(targetUrl.hostname, awsRegion, cred.registration.services);
        const signed = await signAwsRequest({
          method: discovery.method ?? "GET",
          url: targetUrl,
          headers: outgoingHeaders,
          service: validated.signingName,
          region: validated.signingRegion,
          credentials: cred.credentials,
        });
        outgoingHeaders = signed.headers;
      } catch (err) {
        return errorResult(toFlamingoError(err).message);
      }
    } else {
      const secret = cred.kind === "bearer" ? cred.token : cred.secret;
      const { headers, query } = credentialFields(cred.registration, secret);
      for (const [k, v] of Object.entries(headers)) outgoingHeaders.set(k, v);
      for (const [k, v] of Object.entries(query)) targetUrl.searchParams.set(k, v);
    }
  }

  if (!isAwsOidc(registration)) {
    for (const [k, v] of Object.entries(discovery.headers ?? {})) {
      if (!outgoingHeaders.has(k)) outgoingHeaders.set(k, v);
    }
  }

  let response: Response;
  try {
    response = await fetch(targetUrl, {
      method: discovery.method ?? "GET",
      headers: outgoingHeaders,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return errorResult(`Could not reach ${providerEntry.name} to list ${resourceType.pluralLabel.toLowerCase()}.`);
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      return errorResult(
        `${providerEntry.name} denied permission to list ${resourceType.pluralLabel.toLowerCase()} (HTTP ${response.status}). Check that the connection has read permissions.`,
      );
    }
    return errorResult(
      `Could not load ${resourceType.pluralLabel.toLowerCase()} from ${providerEntry.name} (HTTP ${response.status}).`,
    );
  }

  if (discovery.format === "aws_s3_buckets_xml") {
    const xml = await response.text();
    const items = parseAwsS3BucketsXml(xml);
    return Response.json(
      {
        kind: resourceType.kind,
        label: resourceType.label,
        pluralLabel: resourceType.pluralLabel,
        items,
        selected,
      },
      { headers: NO_STORE_HEADERS },
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return errorResult(`${providerEntry.name} returned an unexpected response while listing ${resourceType.pluralLabel.toLowerCase()}.`);
  }

  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    if (record.ok === false || record.success === false) {
      return errorResult(
        `${providerEntry.name} could not list ${resourceType.pluralLabel.toLowerCase()}. Check that the connection has the required read scopes.`,
      );
    }
  }

  const items = extractJsonResources(payload, discovery);
  return Response.json(
    {
      kind: resourceType.kind,
      label: resourceType.label,
      pluralLabel: resourceType.pluralLabel,
      items,
      selected,
    },
    { headers: NO_STORE_HEADERS },
  );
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
  const parsed = PutResourcesBodySchema.safeParse(await readOptionalJsonBody(request));
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", parsed.error.issues[0]?.message ?? "Invalid resources payload.", {
      details: { issues: parsed.error.issues },
    });
  }

  const { access, info, providerEntry } = await loadAccessState(env, url, scope, auth, apiId, {
    isSharedView,
    hasBearer,
  });
  if (!access.canEditResources || !info) {
    denied("You do not have permission to update granted resources for this API.");
  }
  if (!providerEntry) {
    throw new FlamingoError("INVALID_QUERY", "This API does not match a provider with selectable resources.");
  }

  const { kind, resources } = parsed.data;
  if (kind !== undefined) {
    if (!findProviderResourceType(providerEntry.id, kind)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Provider '${providerEntry.id}' does not support resource kind '${kind}'.`,
      );
    }
    for (const item of resources) {
      if (item.kind !== kind) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Every resource must match kind '${kind}' (got '${item.kind}').`,
        );
      }
    }
  }

  const validated = resources.map((item) => validateGrantedResource(providerEntry.id, item));
  const org = env.ORG_DO.getByName(doNames.org(scope.orgId));

  if (info.isUserOAuth) {
    if (!auth.uid) denied("Sign in to save personal resource selections.");
    await org.setViewerResources(info.connectionName, scope.databaseId, auth.uid, kind, validated);
  } else {
    await org.setGrantResources(
      info.connectionName,
      scope.databaseId,
      kind,
      validated,
      auditActorFromAuth(auth, "api"),
      apiId,
    );
  }

  const updated = await loadAccessState(env, url, scope, auth, apiId, { isSharedView, hasBearer });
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
  if (action === "resources" && request.method === "PUT") {
    return handlePutResources(request, env, url, scope, apiId);
  }
  return null;
}
