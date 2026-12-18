import {
  ApiResourcesPutBodySchema,
  doNames,
  findProviderResourceType,
  FlamingoError,
  isWithinOrgResources,
  type GrantedResource,
} from "@flamingo/protocol";
import { auditActorFromAuth } from "../../auth.ts";
import {
  denied,
  type ConnectionConsumerInspection,
} from "../../dos/connections.ts";
import type { Env } from "../../env.ts";
import {
  buildAccessState,
  computePermissions,
  oauthAccountDescriptor,
  readOptionalJsonBody,
  rejectSharedView,
  resolveCaller,
} from "./access-state.ts";
import { NO_STORE_HEADERS, type DatabaseScope } from "./types.ts";
import {
  compileCustomIdPatterns,
  findCustomResourceType,
  resolveProviderForApi,
  validateApiGrantedResource,
} from "./validation.ts";

export async function handlePutResources(
  request: Request,
  env: Env,
  url: URL,
  scope: DatabaseScope,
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
