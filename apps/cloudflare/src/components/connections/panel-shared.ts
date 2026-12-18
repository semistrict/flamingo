import type {
  ApiResourcesPutBody,
  ConnectionChange,
  GrantedResource,
} from "@flamingo/protocol";
import type { PublicSessionUser } from "@/server/console-fns";
import type { ConnectionsDashboard } from "@/sites/connections";
import { SITE_REQUEST_HEADER } from "@/sites/shell-config";
import { consoleApiError } from "@/lib/api-error";
import { buildSessionHeaders } from "@/lib/session-headers";
import type { AccessRequest } from "./connection-helpers";

export type RawConnection = ConnectionsDashboard["connections"][number];
export type RawConnectionGrant = RawConnection["grants"][number];
export type ConnectionGrant = Omit<RawConnectionGrant, "resources"> & {
  resources: GrantedResource[];
  siteUrl?: string | null;
};
export type Connection = Omit<RawConnection, "grants"> & {
  grants: ConnectionGrant[];
};
export type Members = ConnectionsDashboard["members"];
export type ViewerAccount = ConnectionsDashboard["accounts"][number];

export interface GrantResourceUpdateRequest {
  connection: Connection;
  grant: ConnectionGrant;
  kind: string;
  kindLabel: string;
  /** Atomic single-resource removal ID sent as `{ kind, removeId }`. */
  removeId?: string;
  /** Explicit "Clear limit" action sent as `{ kind, clear: true }`. */
  clear?: boolean;
  /** True when removing the last currently displayed resource of `kind` (prompts confirmation). */
  isLastOfKind?: boolean;
  /** Resource label shown in confirmation/feedback when removing a single item. */
  removedLabel?: string;
}

export type ConnectionAction =
  | { action: "create"; request?: AccessRequest; draft?: ConnectionChange }
  | { action: "grant"; connection: Connection; request: AccessRequest }
  | { action: "disconnect"; account: ViewerAccount }
  | { action: "revoke"; connection: Connection; grant: Connection["grants"][number] }
  | { action: "rotate" | "maintainers" | "suspend" | "resume"; connection: Connection };

export interface ConnectionTestResult {
  ok: boolean;
  status?: number;
  latencyMs?: number;
  identity?: string;
  account?: string;
  arn?: string;
  needsUserSignIn?: boolean;
  message?: string;
  error?: string;
}

export const CONNECTION_ACTION_LABELS: Record<ConnectionAction["action"], string> = {
  create: "Create connection",
  grant: "Approve access",
  disconnect: "Disconnect account",
  revoke: "Revoke access",
  rotate: "Replace secret",
  maintainers: "Save maintainers",
  suspend: "Suspend connection",
  resume: "Resume connection",
};

export const ROW_CLASS = "flex flex-wrap items-center justify-between gap-3";
export const SUBTLE_CLASS = "text-sm text-muted-foreground [overflow-wrap:anywhere]";

export async function callConnectionsApi<T>(
  session: PublicSessionUser,
  body?: FormData,
  query = "",
  signal?: AbortSignal,
): Promise<T> {
  const headers = new Headers(
    buildSessionHeaders(session.sessionId, { Accept: "application/json" }),
  );
  const result = await fetch(
    "/v1/orgs/" + encodeURIComponent(session.orgId) + "/connections" + query,
    {
      headers,
      method: body ? "POST" : "GET",
      body,
      signal,
    },
  );
  const data = await result.json().catch(() => ({}));
  if (!result.ok) throw new Error(consoleApiError(data, result.status).message);
  return data as T;
}

export async function updateGrantResourcesApi(
  session: PublicSessionUser,
  input: {
    databaseId: string;
    alias: string;
    body: ApiResourcesPutBody;
  },
): Promise<{ ok: boolean; resources: GrantedResource[] }> {
  const headers = new Headers(
    buildSessionHeaders(session.sessionId, {
      Accept: "application/json",
      "Content-Type": "application/json",
      [SITE_REQUEST_HEADER]: "1",
    }),
  );
  const result = await fetch(
    `/v1/orgs/${encodeURIComponent(session.orgId)}/dbs/${encodeURIComponent(input.databaseId)}/apis/${encodeURIComponent(input.alias)}/resources`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify(input.body),
    },
  );
  const data = await result.json().catch(() => ({}));
  if (!result.ok) throw new Error(consoleApiError(data, result.status).message);
  return data as { ok: boolean; resources: GrantedResource[] };
}
