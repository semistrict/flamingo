import {
  ApiApproveBodySchema,
  ApiRequestAdminBodySchema,
  doNames,
  FlamingoError,
  hasScope,
  isValidApiId,
  matchProviderByHosts,
  type ApiAccessContext,
  type AuthContext,
  type DatabaseMeta,
  type PageApi,
  type PageApiGrantState,
  type PageApiStatus,
  type Provider,
} from "@flamingo/protocol";
import { auditActorFromAuth } from "../auth.ts";
import {
  denied,
  isManagementUserAuth,
  isPersonalUserAuth,
  type ConnectionConsumerInspection,
  type Consumer,
} from "../dos/connections.ts";
import { oauthSettings, providerFor } from "../dos/shared-api.ts";
import type { Env } from "../env.ts";
import { bearerTokenFrom } from "../http.ts";
import { SITE_REQUEST_HEADER } from "./shell-config.ts";
import { resolveSiteViewer, resolveViewerName } from "./viewer.ts";

const SHARED_VIEW_HEADER = "X-Flamingo-Shared-View";
const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

interface DatabaseScope {
  orgId: string;
  databaseId: string;
}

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
  scope: DatabaseScope,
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

function resolveProviderForApi(
  info: ConnectionConsumerInspection | null | undefined,
  hosts: readonly string[],
): Provider | undefined {
  return info?.registration ? providerFor(info.registration) : matchProviderByHosts(hosts);
}

async function buildAccessState(
  env: Env,
  url: URL,
  scope: DatabaseScope,
  auth: AuthContext,
  inspected: InspectedPageApi,
  dbMeta: DatabaseMeta | null,
  info: ConnectionConsumerInspection | null,
  opts: { isSharedView: boolean; hasBearer: boolean },
) {
  const providerEntry = resolveProviderForApi(info, inspected.api.hosts);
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
    } else {
      authType = "headers";
      tokens = null;
      connected = null;
      grantState = "ready";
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
    setupUrl,
    databaseTitle: dbMeta?.name ?? "Database",
    requestedScopes,
    requestedAutomation: Boolean(info?.automated),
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
  };

  return { access, status };
}

async function handleGetAccess(
  request: Request,
  env: Env,
  url: URL,
  scope: DatabaseScope,
  apiId: string,
): Promise<Response> {
  const { auth, isSharedView, hasBearer } = await resolveCaller(request, env, scope, "data:read");
  const db = env.DATABASE_DO.getByName(doNames.database(scope.orgId, scope.databaseId));
  const org = env.ORG_DO.getByName(doNames.org(scope.orgId));
  const [inspected, dbMeta] = await Promise.all([
    db.inspectPageApi(auth, apiId),
    org.getDatabaseMeta(scope.databaseId),
  ]);
  const info = inspected.consumer
    ? ((await org.inspectConnectionsForConsumers([inspected.consumer], auth))[0] ?? null)
    : null;
  const { access } = await buildAccessState(env, url, scope, auth, inspected, dbMeta, info, {
    isSharedView,
    hasBearer,
  });
  return Response.json(access, { headers: NO_STORE_HEADERS });
}

async function handleApprove(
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
  const approved = await org.approveConnectionGrant(
    auth,
    {
      consumer: inspected.consumer,
      ...(parsed.data.automation !== undefined ? { automated: parsed.data.automation } : {}),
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

/** Route `/v1/orgs/:t/dbs/:d/apis/:apiId/{access,approve,request-admin}`. */
export async function handleApiResourceRoute(
  request: Request,
  env: Env,
  url: URL,
  scope: DatabaseScope,
  apiId: string,
  action: string | undefined,
): Promise<Response | null> {
  const isKnownRoute =
    (action === "access" && request.method === "GET") ||
    (action === "approve" && request.method === "POST") ||
    (action === "request-admin" && request.method === "POST");
  if (!isKnownRoute) return null;
  if (!isValidApiId(apiId)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid API ID '${apiId}'.`);
  }
  if (action === "access") return handleGetAccess(request, env, url, scope, apiId);
  if (action === "approve") return handleApprove(request, env, url, scope, apiId);
  return handleRequestAdmin(request, env, url, scope, apiId);
}
