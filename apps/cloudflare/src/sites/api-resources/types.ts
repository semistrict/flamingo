import type {
  AuthContext,
  AwsOidcServiceId,
  GrantedResource,
  PageApi,
  PageApiStatus,
  Provider,
  ProviderResourceOption,
} from "@flamingo/protocol";
import type { signAwsRequest } from "@flamingo/core";
import type { Consumer } from "../../dos/connections.ts";
import type { credentialFields } from "../../dos/shared-api.ts";

export const SHARED_VIEW_HEADER = "X-Flamingo-Shared-View";
export const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
export const MAX_DISCOVERY_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_DISCOVERED_PARENTS = 5;
export const MAX_GATEKEEPER_RESOURCES = 200;
export const GATEKEEPER_DISCOVERY_TIMEOUT_MS = 15_000;
export const MISSING_LIST_RESOURCES_RE =
  /does not implement.*listResources|listResources.*not a function|no method.*listResources/i;
export const RESOURCE_KIND_RE = /^[a-z0-9][a-z0-9_-]*$/;

export interface DatabaseScope {
  orgId: string;
  databaseId: string;
}

export interface InspectedPageApi {
  id: string;
  api: PageApi;
  status: Omit<PageApiStatus, "connectUrl">;
  consumer: Consumer | null;
}

export type DiscoveryResult =
  | { ok: true; items: ProviderResourceOption[] }
  | { ok: false; error: string };

export interface DiscoveryContext {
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

export interface ResolvedCaller {
  auth: AuthContext;
  session: unknown;
  isSharedView: boolean;
  hasBearer: boolean;
}
