import {
  ApiApproveBodySchema,
  ApiPersonalConnectBodySchema,
  ApiRequestAdminBodySchema,
  defaultPersonalPlacementForProvider,
  doNames,
  findProviderById,
  FlamingoError,
  hasScope,
  isPublicHostname,
  isValidApiId,
  matchProviderByHosts,
  type ApiAccessContext,
  type AuthContext,
  type SiteMeta,
  type SiteApi,
  type SiteApiGrantState,
  type SiteApiStatus,
  type PersonalConnectionAccessState,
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
import type { InspectedPageApi } from "../dos/apis/types.ts";
import { hostsCover, normalizePersonalHosts } from "../dos/personal-connections.ts";
import {
  canUsePersonalConnection,
  isAwsConnection,
  oauthSettings,
  probePersonalConnection,
  providerFor,
} from "../dos/shared-api.ts";
import type { Env } from "../env.ts";
import { bearerTokenFrom } from "../http.ts";
import { connectionSetupPath } from "../lib/connection-setup-frame.ts";
import { consoleOriginFor } from "../lib/site-url.ts";
import { SITE_REQUEST_HEADER } from "./shell-config.ts";
import { resolveSiteViewer, resolveViewerName } from "./viewer.ts";

const SHARED_VIEW_HEADER = "X-Flamingo-Shared-View";
const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

interface DatabaseScope {
  orgId: string;
  databaseId: string;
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
  dbMeta: SiteMeta | null,
  infoArg: ConnectionConsumerInspection | null | undefined,
  opts: { isSharedView: boolean; hasBearer: boolean },
) {
  const connectionAuth = inspected.api.auth.type === "connection" ? inspected.api.auth : null;
  const connectionName = connectionAuth ? connectionAuth.name : null;
  const isEligiblePersonalUser = !opts.isSharedView && Boolean(auth.personalSession) && canUsePersonalConnection(auth);
  const isEligibleOAuthUser = !opts.isSharedView && Boolean(auth.personalSession) && isPersonalUserAuth(auth);

  const personalLookup =
    connectionAuth && isEligiblePersonalUser && auth.uid && inspected.consumer
      ? {
          name: connectionAuth.name,
          databaseId: scope.databaseId,
          apiAlias: inspected.id,
          hosts: inspected.api.hosts,
        }
      : null;

  const [info, prefetchedPersonalStatus] =
    infoArg === undefined && inspected.consumer
      ? await Promise.all([
          env.ORG_DO.getByName(doNames.org(scope.orgId))
            .inspectConnectionsForConsumers([inspected.consumer], auth)
            .then((items) => items[0] ?? null),
          personalLookup
            ? env.MEMBER_DO.getByName(doNames.member(scope.orgId, auth.uid!))
                .getPersonalConnectionStatus(personalLookup)
                .catch(() => null)
            : Promise.resolve(null),
        ])
      : [infoArg ?? null, undefined];

  const providerEntry = resolveProviderForApi(info, inspected.api.hosts);
  const canManage = !opts.isSharedView && isManagementUserAuth(auth);
  const isOrgAdmin = canManage && Boolean(auth.member?.roles.includes("admin"));
  const isMaintainer = Boolean(canManage && auth.uid && info?.maintainers.includes(auth.uid));
  const canSetup = isOrgAdmin || isMaintainer;
  const canApprove = Boolean(info && info.exists && !info.suspended && (isOrgAdmin || isMaintainer));

  const base = `${url.origin}/v1/orgs/${encodeURIComponent(scope.orgId)}/sites/${encodeURIComponent(scope.databaseId)}/apis`;

  let authType: SiteApi["auth"]["type"] = inspected.status.auth;
  let tokens: "viewer" | "installer" | null = inspected.status.tokens;
  let connected: boolean | null = inspected.status.connected;
  let grantState: SiteApiGrantState = "ready";
  let needsGrant = false;
  let personalConnection: PersonalConnectionAccessState | null = null;

  if (connectionAuth) {
    const orgSuspended = Boolean(info?.suspended);
    const orgUnavailable = !info || !info.exists || orgSuspended || !info.hasGrant;
    const namedProvider = findProviderById(connectionAuth.name.toLowerCase());
    const isAws = isAwsConnection(connectionAuth.name, providerEntry);
    const hostsValid = inspected.api.hosts.length > 0 && inspected.api.hosts.every(isPublicHostname);
    const providerHostsValid =
      !namedProvider || namedProvider.id === "custom" || hostsCover(namedProvider.hosts, inspected.api.hosts);
    const basePersonalSupported = !isAws && hostsValid && providerHostsValid;

    if (orgSuspended) {
      // A suspended org connection is an incident kill switch: never fall back to personal tokens.
      grantState = "needs_setup";
      needsGrant = true;
      personalConnection = null;
    } else {
      const needsOAuthStatus = Boolean(
        !orgUnavailable && info?.isUserOAuth && info.registration && info.grantKey && isEligibleOAuthUser && auth.uid,
      );
      const oauthAccount =
        needsOAuthStatus && info?.registration && info.grantKey
          ? (() => {
              const settings = oauthSettings(info.registration);
              return {
                app: info.connectionName,
                grant: info.grantKey,
                ...(info.instance ? { instance: info.instance } : {}),
                scopes: connectionAuth.scopes,
                scopesHandledByProvider: settings.scopesHandledByProvider,
                scopeImplications: settings.scopeImplications,
              };
            })()
          : null;

      const memberStub = auth.uid ? env.MEMBER_DO.getByName(doNames.member(scope.orgId, auth.uid)) : null;
      const [personalStatus, oauthAccountState] = await Promise.all([
        personalLookup && memberStub
          ? prefetchedPersonalStatus !== undefined
            ? Promise.resolve(prefetchedPersonalStatus)
            : memberStub.getPersonalConnectionStatus(personalLookup).catch(() => null)
          : Promise.resolve(null),
        oauthAccount && memberStub ? memberStub.accountStatus(oauthAccount) : Promise.resolve(null),
      ]);

      let personalActive = false;
      if (personalStatus) {
        const placement = personalStatus.placement ?? defaultPersonalPlacementForProvider(providerEntry);
        const hostsMatch = personalStatus.hasSaved ? personalStatus.hostsMatch : providerHostsValid;
        personalActive = basePersonalSupported && personalStatus.granted && personalStatus.hostsMatch;
        personalConnection = {
          supported: basePersonalSupported && (!personalStatus.hasSaved || personalStatus.hostsMatch),
          hasSaved: personalStatus.hasSaved,
          savedLabel: personalStatus.savedLabel,
          granted: personalStatus.granted,
          active: personalActive,
          hostsMatch,
          tokenHint: providerEntry?.service?.secretPlaceholder ?? providerEntry?.service?.label ?? null,
          docsUrl: providerEntry?.setup.service ?? null,
          authKind: placement.kind,
          headerField: placement.kind === "header" || placement.kind === "query" ? placement.field : null,
        };
      }

      if (personalActive) {
        grantState = "ready";
        needsGrant = false;
        authType = "headers";
        tokens = "viewer";
        connected = true;
      } else if (orgUnavailable) {
        grantState = !info || !info.exists ? "needs_setup" : "needs_grant";
        needsGrant = true;
      } else if (info.isUserOAuth && info.registration && info.grantKey) {
        authType = "oauth2";
        tokens = "viewer";
        connected = oauthAccountState ? oauthAccountState.connected : false;
        grantState = connected ? "ready" : "needs_connect";
      } else {
        authType = "headers";
        tokens = null;
        connected = null;
        grantState = "ready";
      }
    }
  } else {
    grantState = authType === "oauth2" && connected === false ? "needs_connect" : "ready";
  }

  const connectUrl = authType === "oauth2" ? `${base}/${encodeURIComponent(inspected.id)}/connect` : null;
  const setupUrl = providerEntry
    ? `/console/settings/connections?setup=${encodeURIComponent(providerEntry.id)}`
    : "/console/settings/connections";
  const requestedScopes =
    inspected.api.auth.type === "connection" || inspected.api.auth.type === "oauth2"
      ? inspected.api.auth.scopes
      : [];

  const access: ApiAccessContext = {
    apiId: inspected.id,
    apiName: inspected.api.name ?? null,
    provider: providerEntry?.id ?? null,
    providerName: providerEntry?.name ?? null,
    generation: inspected.consumer?.generation ?? null,
    hosts: inspected.api.hosts,
    paths: inspected.api.paths,
    methods: inspected.api.methods,
    auth: authType,
    tokens,
    connectionName,
    grantState,
    connected,
    connectUrl,
    canSetup,
    canApprove,
    setupUrl,
    // The form goes by the viewer's own Flamingo session, which a preview link does not come with.
    setupFormUrl:
      connectionAuth && canSetup && auth.personalSession && !info?.exists && !env.EMULATOR
        ? new URL(connectionSetupPath(scope.databaseId, inspected.id), consoleOriginFor(env, url)).href
        : null,
    siteTitle: dbMeta?.name ?? "Site",
    requestedScopes,
    // Its stored bindings run without a person's session, so without automation they could not use the connection.
    requestedAutomation: Boolean(info && !info.isUserOAuth && (info.automated || inspected.siteHasBindings)),
    ...(personalConnection ? { personalConnection } : {}),
  };

  const status: SiteApiStatus = {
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
  const db = env.DATABASE_DO.getByName(doNames.site(scope.orgId, scope.databaseId));
  const org = env.ORG_DO.getByName(doNames.org(scope.orgId));
  const [inspected, dbMeta] = await Promise.all([
    db.inspectPageApi(auth, apiId),
    org.getDatabaseMeta(scope.databaseId),
  ]);
  const { access } = await buildAccessState(env, url, scope, auth, inspected, dbMeta, undefined, {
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
  const db = env.DATABASE_DO.getByName(doNames.site(scope.orgId, scope.databaseId));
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
  const db = env.DATABASE_DO.getByName(doNames.site(scope.orgId, scope.databaseId));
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

async function handlePersonalConnect(
  request: Request,
  env: Env,
  url: URL,
  scope: DatabaseScope,
  apiId: string,
): Promise<Response> {
  rejectSharedView(request, "connect personal API tokens");
  const { auth, isSharedView, hasBearer } = await resolveCaller(request, env, scope, "data:write");
  if (!canUsePersonalConnection(auth) || !auth.uid) {
    denied("Sign in with a personal user account to connect a personal token.");
  }
  const parsed = ApiPersonalConnectBodySchema.safeParse(await readOptionalJsonBody(request));
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", parsed.error.issues[0]?.message ?? "Invalid personal connection payload.", {
      details: { issues: parsed.error.issues },
    });
  }
  const db = env.DATABASE_DO.getByName(doNames.site(scope.orgId, scope.databaseId));
  const org = env.ORG_DO.getByName(doNames.org(scope.orgId));
  const [inspected, dbMeta] = await Promise.all([
    db.inspectPageApi(auth, apiId),
    org.getDatabaseMeta(scope.databaseId),
  ]);
  if (!inspected.consumer || inspected.api.auth.type !== "connection") {
    throw new FlamingoError("INVALID_QUERY", `Outside API '${apiId}' does not use a named connection.`);
  }
  const connectionName = inspected.api.auth.name.toLowerCase();
  const requestedHosts = normalizePersonalHosts(inspected.api.hosts);
  const member = env.MEMBER_DO.getByName(doNames.member(scope.orgId, auth.uid));
  const grantTarget = {
    databaseId: scope.databaseId,
    apiAlias: inspected.id,
    hosts: requestedHosts,
  };
  const [info, existingStatus] = await Promise.all([
    org.inspectConnectionsForConsumers([inspected.consumer], auth).then((items) => items[0] ?? null),
    parsed.data.useExisting
      ? Promise.resolve(null)
      : member.getPersonalConnectionStatus({ name: connectionName, ...grantTarget }),
  ]);
  if (info?.suspended) {
    denied("This connection is suspended by your organization.");
  }
  const providerEntry = resolveProviderForApi(info, requestedHosts);
  const namedProvider = findProviderById(connectionName);
  if (isAwsConnection(connectionName, providerEntry)) {
    throw new FlamingoError("INVALID_QUERY", "AWS connections belong to the organization and do not support personal tokens.");
  }
  if (namedProvider && namedProvider.id !== "custom" && !hostsCover(namedProvider.hosts, requestedHosts)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Connection '${connectionName}' is reserved for ${namedProvider.name} (${namedProvider.hosts.join(", ")}) and cannot target ${requestedHosts.join(", ")}.`,
    );
  }

  let finalInspected = inspected;
  if (parsed.data.useExisting) {
    await member.grantPersonalConnection({ name: connectionName, ...grantTarget });
  } else {
    if (existingStatus?.hasSaved && !existingStatus.hostsMatch) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Your saved personal '${connectionName}' connection is pinned to ${existingStatus.hosts.join(", ")} and cannot be granted to ${requestedHosts.join(", ")}.`,
      );
    }
    const preset = providerEntry && providerEntry.id !== "custom" ? providerEntry.id : null;
    const hosts = existingStatus?.hasSaved
      ? existingStatus.hosts
      : providerEntry && providerEntry.id !== "custom"
        ? providerEntry.hosts
        : requestedHosts;
    const placement = providerEntry?.service
      ? defaultPersonalPlacementForProvider(providerEntry)
      : (parsed.data.placement ?? existingStatus?.placement ?? { kind: "bearer" as const });

    const probe = await probePersonalConnection({
      preset,
      hosts,
      placement,
      secret: parsed.data.secret,
    });
    if (probe.probed && !probe.ok) {
      if (probe.status === 0) {
        throw new FlamingoError("UPSTREAM_UNAVAILABLE", "Could not reach the provider to verify this token.");
      }
      if (probe.status === 401 || probe.status === 403) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `The provider rejected this token (HTTP ${probe.status}). Verify that the token is active and has the required permissions.`,
        );
      }
      throw new FlamingoError("INVALID_QUERY", `Provider verification failed (HTTP ${probe.status}).`);
    }

    // Re-check connection target and host pinning after the external probe so a concurrent edit cannot redirect the token to another host.
    const latest = await db.inspectPageApi(auth, apiId);
    if (!latest.consumer || latest.api.auth.type !== "connection") {
      throw new FlamingoError("INVALID_QUERY", `Outside API '${apiId}' does not use a named connection.`);
    }
    const latestConnectionName = latest.api.auth.name.toLowerCase();
    const latestHosts = normalizePersonalHosts(latest.api.hosts);
    if (
      latestConnectionName !== connectionName ||
      !hostsCover(hosts, latestHosts) ||
      !hostsCover(requestedHosts, latestHosts)
    ) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `This app's target host(s) changed while verifying your token. Review the updated hosts (${latestHosts.join(", ")}) and try again.`,
      );
    }
    finalInspected = latest;

    const label = parsed.data.label?.trim() || probe.label || null;
    await member.savePersonalConnection({
      name: connectionName,
      preset,
      hosts,
      placement,
      label,
      secret: parsed.data.secret,
      grant: grantTarget,
    });
  }

  const updated = await buildAccessState(env, url, scope, auth, finalInspected, dbMeta, info, {
    isSharedView,
    hasBearer,
  });
  return Response.json(updated.access, { headers: NO_STORE_HEADERS });
}

/** Route `/v1/orgs/:org/sites/:site/apis/:apiId/{access,approve,request-admin,personal-connect}`. */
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
    (action === "request-admin" && request.method === "POST") ||
    (action === "personal-connect" && request.method === "POST");
  if (!isKnownRoute) return null;
  if (!isValidApiId(apiId)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid API ID '${apiId}'.`);
  }
  if (action === "access") return handleGetAccess(request, env, url, scope, apiId);
  if (action === "approve") return handleApprove(request, env, url, scope, apiId);
  if (action === "personal-connect") return handlePersonalConnect(request, env, url, scope, apiId);
  return handleRequestAdmin(request, env, url, scope, apiId);
}
