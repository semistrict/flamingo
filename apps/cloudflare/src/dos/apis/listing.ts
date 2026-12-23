import {
  doNames,
  findProviderById,
  isPublicHostname,
  matchProviderByHosts,
  type AuthContext,
  type PageApi,
  type PageApiGrantState,
  type PageApiStatus,
} from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";
import { hostsCover, type PersonalConnectionLookupInput } from "../personal-connections.ts";
import { accountOwner, canUsePersonalConnection, oauthSettings, providerFor } from "../shared-api.ts";
import { canInspectPageApi, consumerFor } from "./auth-resolution.ts";
import type { DatabaseApisRuntimeDependencies } from "./types.ts";

/** Installed API declarations visible to this caller, with masked secret hints. */
export async function listInstalledApis(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
): Promise<Array<{ id: string; path: string; data: Record<string, unknown>; updatedAt: string }>> {
  deps.assertOrg(auth);
  const hydrated = deps.hydrateAuth(auth);
  const owner = isDatabaseOwner(hydrated);
  const rules = deps.rulesStore.rules();
  return deps.pageApis
    .listSync()
    .filter(
      (a) =>
        owner ||
        canInspectPageApi(deps, hydrated, a) ||
        rules.authorize({ method: "list", path: a.path, auth: hydrated, resource: a.record }).allowed,
    )
    .map((a) => ({
      id: a.id,
      path: a.path,
      data: a.record.data,
      updatedAt: a.updatedAt,
    }));
}

/** APIs this caller may invoke, with OAuth connection status. */
export async function listPageApis(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
): Promise<Array<Omit<PageApiStatus, "connectUrl">>> {
  deps.assertOrg(auth);
  const hydrated = deps.hydrateAuth(auth);
  const allowed = deps.pageApis.listSync().filter((a) => canInspectPageApi(deps, hydrated, a));
  const consumers = allowed.filter((a) => a.api.auth.type === "connection").map((a) => consumerFor(deps, a));
  const canUsePersonal = canUsePersonalConnection(hydrated) && Boolean(hydrated.uid);
  const personalLookups: PersonalConnectionLookupInput[] =
    consumers.length && canUsePersonal
      ? consumers.map((c) => ({
          name: (c.api.auth as Extract<PageApi["auth"], { type: "connection" }>).name,
          databaseId: c.db,
          apiAlias: c.alias,
          generation: c.generation,
          hosts: c.api.hosts,
          paths: c.api.paths,
          methods: c.api.methods,
        }))
      : [];
  const [inspected, personalStatuses] = consumers.length
    ? await Promise.all([
        deps.env.ORG_DO.getByName(doNames.org(hydrated.orgId)).inspectConnectionsForConsumers(consumers, hydrated),
        personalLookups.length
          ? accountOwner(deps.env, hydrated)
              .getPersonalConnectionStatuses(personalLookups)
              .catch(() => null)
          : Promise.resolve(null),
      ])
    : [[], null];
  const inspectedByAlias = new Map(inspected.map((item) => [item.alias, item]));
  const personalByAlias = new Map(
    personalStatuses ? personalLookups.map((req, idx) => [req.apiAlias, personalStatuses[idx] ?? null]) : [],
  );

  return Promise.all(
    allowed.map(async (a) => {
      const baseStatus = deps.pageApis.status(a, hydrated);
      if (a.api.auth.type !== "connection") {
        const providerEntry = matchProviderByHosts(a.api.hosts);
        const grantState: PageApiGrantState =
          baseStatus.auth === "oauth2" && baseStatus.connected === false ? "needs_connect" : "ready";
        return {
          ...baseStatus,
          ...(providerEntry ? { provider: providerEntry.id } : {}),
          connectionName: null,
          grantState,
          credentialSource: a.api.auth.type === "none" ? ("none" as const) : ("database" as const),
          personalSupported: false,
        };
      }
      const info = inspectedByAlias.get(a.id);
      const providerEntry =
        (info?.registration ? providerFor(info.registration) : undefined) ?? matchProviderByHosts(a.api.hosts);
      const common = {
        ...baseStatus,
        ...(providerEntry ? { provider: providerEntry.id } : {}),
        connectionName: a.api.auth.name,
      };
      if (info?.suspended) {
        return {
          ...common,
          needsGrant: true,
          grantState: "needs_setup" as const,
          credentialSource: "none" as const,
          personalSupported: false,
        };
      }
      const namedProvider = findProviderById(a.api.auth.name.toLowerCase());
      const isAws = Boolean(
        providerEntry?.awsOidc || info?.registration?.kind === "aws_oidc" || namedProvider?.awsOidc,
      );
      const hostsValid = a.api.hosts.length > 0 && a.api.hosts.every(isPublicHostname);
      const providerHostsValid =
        !namedProvider || namedProvider.id === "custom" || hostsCover(namedProvider.hosts, a.api.hosts);
      const personal = canUsePersonal && !isAws ? personalByAlias.get(a.id) ?? null : null;
      const personalSupported = Boolean(
        canUsePersonal &&
          !isAws &&
          hostsValid &&
          providerHostsValid &&
          (!personal?.hasSaved || personal.hostsMatch),
      );
      if (personalSupported && personal?.granted && personal.hostsMatch) {
        return {
          ...common,
          auth: "headers" as const,
          tokens: "viewer" as const,
          connected: true,
          grantState: "ready" as const,
          credentialSource: "personal" as const,
          personalSupported: true,
        };
      }
      if (!info || !info.exists) {
        return {
          ...common,
          needsGrant: true,
          grantState: "needs_setup" as const,
          credentialSource: "none" as const,
          personalSupported,
        };
      }
      if (!info.hasGrant) {
        return {
          ...common,
          needsGrant: true,
          grantState: "needs_grant" as const,
          credentialSource: "none" as const,
          personalSupported,
        };
      }
      if (!info.canResolve) {
        return {
          ...common,
          needsGrant: true,
          grantState: info.isUserOAuth ? ("needs_connect" as const) : ("needs_grant" as const),
          credentialSource: "none" as const,
          personalSupported,
        };
      }
      if (info.isUserOAuth && info.registration && info.grantKey) {
        const settings = oauthSettings(info.registration);
        const account = {
          app: info.connectionName,
          grant: info.grantKey,
          ...(info.instance ? { instance: info.instance } : {}),
          scopes: a.api.auth.scopes,
          scopesHandledByProvider: settings.scopesHandledByProvider,
          scopeImplications: settings.scopeImplications,
        };
        const { connected } = await accountOwner(deps.env, hydrated).accountStatus(account);
        return {
          ...common,
          auth: "oauth2" as const,
          tokens: "viewer" as const,
          connected,
          grantState: connected ? ("ready" as const) : ("needs_connect" as const),
          credentialSource: connected ? ("org_oauth" as const) : ("none" as const),
          personalSupported,
        };
      }
      return {
        ...common,
        auth: "headers" as const,
        tokens: null,
        connected: null,
        grantState: "ready" as const,
        credentialSource: "org_shared" as const,
        personalSupported,
      };
    }),
  );
}
