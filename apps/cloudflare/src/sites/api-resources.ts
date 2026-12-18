import {
  doNames,
  findProviderResourceType,
  FlamingoError,
  isValidApiId,
  toFlamingoError,
  type ApiResourcesDiscoveryResponse,
  type AuthContext,
  type ProviderResourceOption,
} from "@flamingo/protocol";
import {
  denied,
  isAwsOidc,
  isManagementUserAuth,
  isPersonalUserAuth,
  type ConnectionConsumerInspection,
  type Consumer,
} from "../dos/connections.ts";
import { credentialFields, sharedApi } from "../dos/shared-api.ts";
import type { Env } from "../env.ts";
import {
  computePermissions,
  handleApprove,
  handleGetAccess,
  handleRequestAdmin,
  rejectSharedView,
  resolveCaller,
} from "./api-resources/access-state.ts";
import {
  decodeXmlEntities,
  discoverUpstreamResources,
  mapStaticOptions,
} from "./api-resources/discovery.ts";
import { discoverGatekeeperResources } from "./api-resources/gatekeeper.ts";
import { handlePutResources } from "./api-resources/put-resources.ts";
import {
  NO_STORE_HEADERS,
  RESOURCE_KIND_RE,
  type DatabaseScope,
  type DiscoveryContext,
} from "./api-resources/types.ts";
import {
  findCustomResourceType,
  resolveProviderForApi,
} from "./api-resources/validation.ts";

export { decodeXmlEntities };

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
  scope: DatabaseScope,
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

  const result = await discoverUpstreamResources(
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

/** Route `/v1/orgs/:t/dbs/:d/apis/:apiId/{access,approve,request-admin,resources}`. */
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
