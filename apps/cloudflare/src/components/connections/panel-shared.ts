import type { ConnectionChange, DiscoveredOAuthMetadata } from "@flamingo/protocol";
import type { PublicSessionUser } from "@/server/console-fns";
import type { ConnectionsDashboard } from "@/sites/connections";
import { consoleApiError } from "@/lib/api-error";
import { buildSessionHeaders } from "@/lib/session-headers";
import type { AccessRequest } from "./connection-helpers";

export type RawConnection = ConnectionsDashboard["connections"][number];
export type RawConnectionGrant = RawConnection["grants"][number];
export type ConnectionGrant = Omit<RawConnectionGrant, "resources"> & {
  siteUrl?: string | null;
};
export type Connection = Omit<RawConnection, "grants"> & {
  grants: ConnectionGrant[];
};
export type Members = ConnectionsDashboard["members"];
export type ViewerAccount = ConnectionsDashboard["accounts"][number];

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

/** Asks for one change, or a test, of the organization's connections. `fields` is what the form of it holds. */
export function changeConnections<T = unknown>(
  session: PublicSessionUser,
  action: ConnectionChange["action"],
  fields: FormData | Record<string, string> = {},
): Promise<T> {
  const body = fields instanceof FormData ? fields : new FormData();
  if (!(fields instanceof FormData)) for (const [name, value] of Object.entries(fields)) body.set(name, value);
  body.set("uid", session.userId);
  body.set("action", action);
  return callConnectionsApi<T>(session, body);
}

export function discoverIssuer(session: PublicSessionUser, issuer: string): Promise<DiscoveredOAuthMetadata> {
  return changeConnections(session, "discover", { issuer });
}

/** Tests a connection. One that could not be tested has failed the test. */
export async function testConnection(
  session: PublicSessionUser,
  connection: { name: string; revision?: string },
): Promise<ConnectionTestResult> {
  const { name, revision } = connection;
  try {
    return await changeConnections<ConnectionTestResult>(session, "test", { name, ...(revision ? { revision } : {}) });
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
