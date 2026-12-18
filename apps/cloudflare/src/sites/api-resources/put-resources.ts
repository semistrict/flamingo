import {
  ApiResourcesPutBodySchema,
  doNames,
  findProviderResourceType,
  FlamingoError,
  isWithinOrgResources,
  toFlamingoError,
  validateGrantedResource,
  type ApiResourcesPutBody,
  type GrantedResource,
  type PageApi,
  type Provider,
} from "@flamingo/protocol";
import { auditActorFromAuth } from "../../auth.ts";
import {
  denied,
  type ConnectionConsumerInspection,
} from "../../dos/connections.ts";
import { providerFor } from "../../dos/shared-api.ts";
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

type ValidatedResourceMutation =
  | { mode: "remove"; kind: string; removeId: string }
  | { mode: "set"; kind: string | undefined; validated: GrantedResource[] };

function validateResourceMutation(
  providerEntry: Provider | undefined,
  api: PageApi | null,
  body: ApiResourcesPutBody,
): ValidatedResourceMutation {
  if (!providerEntry && !api?.resourceTypes?.length) {
    throw new FlamingoError("INVALID_QUERY", "This API does not match a provider with selectable resources.");
  }

  const kind = body.kind;
  if (kind !== undefined) {
    const catalogType = providerEntry ? findProviderResourceType(providerEntry.id, kind) : null;
    const customType = api ? findCustomResourceType(api, kind) : null;
    if (!catalogType && !customType) {
      if (providerEntry) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Provider '${providerEntry.id}' does not support resource kind '${kind}'.`,
        );
      }
      throw new FlamingoError("INVALID_QUERY", `This API does not support resource kind '${kind}'.`);
    }
  }

  if ("removeId" in body) {
    return { mode: "remove", kind: body.kind, removeId: body.removeId };
  }

  if ("clear" in body) {
    return { mode: "set", kind: body.kind, validated: [] };
  }

  if (kind !== undefined) {
    for (const item of body.resources) {
      if (item.kind !== kind) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Every resource must match kind '${kind}' (got '${item.kind}').`,
        );
      }
    }
  }

  const customPatterns = api ? compileCustomIdPatterns(api) : undefined;
  const validated = body.resources.map((item) =>
    api
      ? validateApiGrantedResource(providerEntry, api, item, customPatterns)
      : validateGrantedResource(providerEntry!.id, item),
  );
  return { mode: "set", kind, validated };
}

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

  let inspectError: unknown = null;
  const [inspected, dbMeta] = await Promise.all([
    db.inspectPageApi(auth, apiId).catch((err) => {
      inspectError = err;
      return null;
    }),
    org.getDatabaseMeta(scope.databaseId),
  ]);

  if (!inspected) {
    const flErr = toFlamingoError(inspectError);
    if (flErr.code !== "RULE_DENIED" && flErr.code !== "FORBIDDEN_SCOPE") {
      throw inspectError;
    }
    const maintained = await org.findMaintainedGrantConsumer(auth, scope.databaseId, apiId);
    if (!maintained || maintained.isUserOAuth) {
      throw inspectError;
    }
    const providerEntry = providerFor(maintained.registration);
    const mutation = validateResourceMutation(providerEntry, maintained.api, parsed.data);
    const updatedOrgResources =
      mutation.mode === "remove"
        ? await org.removeGrantResource(
            auth,
            {
              connectionName: maintained.connectionName,
              databaseId: scope.databaseId,
              alias: apiId,
              kind: mutation.kind,
              resourceId: mutation.removeId,
            },
            auditActorFromAuth(auth, "api"),
          )
        : await org.setGrantResources(
            auth,
            maintained.connectionName,
            scope.databaseId,
            mutation.kind,
            mutation.validated,
            auditActorFromAuth(auth, "api"),
            apiId,
          );
    return Response.json(
      { ok: true, resources: updatedOrgResources },
      { headers: NO_STORE_HEADERS },
    );
  }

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
  const mutation = validateResourceMutation(providerEntry, inspected.api, parsed.data);

  let updatedInfo: ConnectionConsumerInspection;
  let oauthConnected: boolean | undefined;

  if (info.isUserOAuth) {
    if (!auth.uid) denied("Sign in to save personal resource selections.");
    if (mutation.mode === "set") {
      for (const item of mutation.validated) {
        if (!isWithinOrgResources(info.orgResources, item)) {
          denied(`Resource '${item.id}' (${item.kind}) is outside the organization grant ceiling for this database.`);
        }
      }
    }
    const account = oauthAccountDescriptor(info, connectionAuth);
    const [res, accountState] = await Promise.all([
      mutation.mode === "remove"
        ? org.removeViewerResource(auth, {
            connectionName: info.connectionName,
            databaseId: scope.databaseId,
            principalId: auth.uid,
            alias: apiId,
            kind: mutation.kind,
            resourceId: mutation.removeId,
          })
        : org.setViewerResources(
            auth,
            info.connectionName,
            scope.databaseId,
            auth.uid,
            mutation.kind,
            mutation.validated,
            apiId,
          ),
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
    const updatedOrgResources =
      mutation.mode === "remove"
        ? await org.removeGrantResource(
            auth,
            {
              connectionName: info.connectionName,
              databaseId: scope.databaseId,
              alias: apiId,
              kind: mutation.kind,
              resourceId: mutation.removeId,
            },
            auditActorFromAuth(auth, "api"),
          )
        : await org.setGrantResources(
            auth,
            info.connectionName,
            scope.databaseId,
            mutation.kind,
            mutation.validated,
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
