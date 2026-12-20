import { FlamingoError, type AuthContext, type PageApi, type PageApiStatus } from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";
import { denied, type Consumer } from "../connections.ts";
import { INSTALLER_PRINCIPAL, type InstalledApi } from "../page-apis.ts";
import type { DatabaseApisRuntimeDependencies } from "./types.ts";

export function assertInvokeAllowedSync(
  deps: DatabaseApisRuntimeDependencies,
  hydrated: AuthContext,
  installed: InstalledApi,
): void {
  deps.rulesStore
    .rules()
    .assertAllowed({ method: "invoke", path: installed.path, auth: hydrated, resource: installed.record });
}

/** Whether `hydrated` may inspect/invoke an installed API (`allow invoke` on `flamingo:apis/{apiId}`). */
export function canInspectPageApi(
  deps: DatabaseApisRuntimeDependencies,
  hydrated: AuthContext,
  installed: InstalledApi,
): boolean {
  return deps.rulesStore
    .rules()
    .authorize({ method: "invoke", path: installed.path, auth: hydrated, resource: installed.record }).allowed;
}

/** Whose OAuth connection `hydrated` uses for an API, enforcing who may manage the shared one. */
export function connectionPrincipalSync(
  deps: DatabaseApisRuntimeDependencies,
  hydrated: AuthContext,
  installed: InstalledApi,
  manage: boolean,
): string {
  const principal = deps.pageApis.principalFor(installed, hydrated);
  if (principal === null) {
    throw new FlamingoError("UNAUTHENTICATED", `Sign in to connect outside API '${installed.id}'.`);
  }
  if (manage && principal === INSTALLER_PRINCIPAL && !isDatabaseOwner(hydrated)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Only a database owner can connect or disconnect the shared account of outside API '${installed.id}'.`,
    );
  }
  return principal;
}

export function consumerFor(deps: DatabaseApisRuntimeDependencies, installed: InstalledApi): Consumer {
  return {
    db: deps.getMetaOrThrow().databaseId,
    alias: installed.id,
    api: installed.api,
    generation: deps.pageApis.generation(installed.id),
  };
}

export async function connectionRequests(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
  maintained: string[],
): Promise<Consumer[]> {
  deps.assertOrg(auth);
  const owner = isDatabaseOwner(deps.hydrateAuth(auth));
  return deps.pageApis
    .listSync()
    .filter(({ api }) => api.auth.type === "connection" && (owner || maintained.includes(api.auth.name)))
    .map((installed) => consumerFor(deps, installed));
}

/** Internal grant review sees only a credential-free declaration. */
export async function connectionRequest(
  deps: DatabaseApisRuntimeDependencies,
  alias: string,
  orgId: string,
): Promise<Consumer> {
  if (deps.getMetaOrThrow().orgId !== orgId) denied();
  const installed = deps.pageApis.getSync(alias);
  if (installed.api.auth.type !== "connection") denied("Install a connection declaration first.");
  return consumerFor(deps, installed);
}

export async function viewerConnection(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
  alias: string,
): Promise<Consumer | null> {
  deps.assertOrg(auth);
  const installed = deps.pageApis.getSync(alias);
  if (installed.api.auth.type !== "connection") return null;
  assertInvokeAllowedSync(deps, deps.hydrateAuth(auth), installed);
  return consumerFor(deps, installed);
}

/** Inspect one installed API that this caller is authorized to invoke. */
export async function inspectPageApi(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
  apiId: string,
): Promise<{
  id: string;
  api: PageApi;
  status: Omit<PageApiStatus, "connectUrl">;
  consumer: Consumer | null;
}> {
  deps.assertOrg(auth);
  const hydrated = deps.hydrateAuth(auth);
  const installed = deps.pageApis.getSync(apiId);
  assertInvokeAllowedSync(deps, hydrated, installed);
  return {
    id: installed.id,
    api: installed.api,
    status: deps.pageApis.status(installed, hydrated),
    consumer: installed.api.auth.type === "connection" ? consumerFor(deps, installed) : null,
  };
}
