import {
  ApiApproveBodySchema,
  ApiRequestAdminBodySchema,
  doNames,
  FlamingoError,
  hasScope,
  matchProviderByHosts,
  mergeApiAvailableResourceTypes,
  type ApiAccessContext,
  type AuthContext,
  type DatabaseMeta,
  type GrantedResource,
  type PageApi,
  type PageApiGrantState,
  type PageApiStatus,
} from "@flamingo/protocol";
import { auditActorFromAuth } from "../../auth.ts";
import {
  denied,
  isManagementUserAuth,
  isPersonalUserAuth,
  type ConnectionConsumerInspection,
} from "../../dos/connections.ts";
import { oauthSettings } from "../../dos/shared-api.ts";
import type { Env } from "../../env.ts";
import { bearerTokenFrom } from "../../http.ts";
import { SITE_REQUEST_HEADER } from "../shell-config.ts";
import { resolveSiteViewer, resolveViewerName } from "../viewer.ts";
import {
  NO_STORE_HEADERS,
  SHARED_VIEW_HEADER,
  type DatabaseScope,
  type InspectedPageApi,
  type ResolvedCaller,
} from "./types.ts";
import {
  compileCustomIdPatterns,
  resolveProviderForApi,
  validateApiGrantedResource,
} from "./validation.ts";

export function rejectSharedView(request: Request, action: string): void {
  if (request.headers.has(SHARED_VIEW_HEADER)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `Shared view sessions cannot ${action}.`);
  }
}

export async function resolveCaller(
  request: Request,
  env: Env,
  scope: DatabaseScope,
  requiredScope: "data:read" | "data:write",
): Promise<ResolvedCaller> {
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

export async function readOptionalJsonBody(request: Request): Promise<unknown> {
  const text = (await request.text()).trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new FlamingoError("INVALID_QUERY", "Request body must be valid JSON.");
  }
}

export function oauthAccountDescriptor(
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

export function computePermissions(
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

export async function buildAccessState(
  env: Env,
  url: URL,
  scope: DatabaseScope,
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
  scope: DatabaseScope,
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

export async function handleGetAccess(
  request: Request,
  env: Env,
  url: URL,
  scope: DatabaseScope,
  apiId: string,
): Promise<Response> {
  const { auth, isSharedView, hasBearer } = await resolveCaller(request, env, scope, "data:read");
  const { access } = await loadAccessState(env, url, scope, auth, apiId, { isSharedView, hasBearer });
  return Response.json(access, { headers: NO_STORE_HEADERS });
}

export async function handleApprove(
  request: Request,
  env: Env,
  url: URL,
  scope: DatabaseScope,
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

export async function handleRequestAdmin(
  request: Request,
  env: Env,
  url: URL,
  scope: DatabaseScope,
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
