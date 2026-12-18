import type { Team, TeamRole } from "@flamingo/protocol";
import type {
  ResolvedTeamDetails,
  ResolvedTeamMember,
} from "@/api/console-databases-api.ts";
import { formatApiError } from "@/lib/api-error.ts";

export type TeamApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; network: boolean };

async function requestTeamApi<T>(
  url: string,
  init: RequestInit,
  networkFallback: string,
): Promise<TeamApiResult<T>> {
  try {
    const res = await fetch(url, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: formatApiError(data, res.status), network: false };
    }
    return { ok: true, data: data as T };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : networkFallback,
      network: true,
    };
  }
}

export function fetchTeamDetails(
  teamId: string,
  sessionHeaders: Record<string, string>,
): Promise<TeamApiResult<{ team: ResolvedTeamDetails }>> {
  return requestTeamApi(
    `/api/console/teams/${encodeURIComponent(teamId)}`,
    { headers: sessionHeaders },
    "Network error",
  );
}

export function saveTeamRequest(
  editingTeamId: string | null,
  payload: {
    name: string;
    slug: string;
    description: string | null;
    color: string | null;
    external: boolean;
  },
  sessionHeaders: Record<string, string>,
): Promise<TeamApiResult<Team>> {
  const url = editingTeamId
    ? `/api/console/teams/${encodeURIComponent(editingTeamId)}`
    : "/api/console/teams";
  return requestTeamApi(
    url,
    {
      method: editingTeamId ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json", ...sessionHeaders },
      body: JSON.stringify(payload),
    },
    "Network error",
  );
}

export function deleteTeamRequest(
  teamId: string,
  sessionHeaders: Record<string, string>,
): Promise<TeamApiResult<unknown>> {
  return requestTeamApi(
    `/api/console/teams/${encodeURIComponent(teamId)}`,
    { method: "DELETE", headers: sessionHeaders },
    "Failed to delete team",
  );
}

export function addTeamMemberRequest(
  teamId: string,
  userId: string,
  role: TeamRole,
  sessionHeaders: Record<string, string>,
): Promise<TeamApiResult<ResolvedTeamMember>> {
  return requestTeamApi(
    `/api/console/teams/${encodeURIComponent(teamId)}/members`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sessionHeaders },
      body: JSON.stringify({ userId, role }),
    },
    "Failed to add member",
  );
}

export function updateTeamMemberRoleRequest(
  teamId: string,
  userId: string,
  role: TeamRole,
  sessionHeaders: Record<string, string>,
): Promise<TeamApiResult<ResolvedTeamMember>> {
  return requestTeamApi(
    `/api/console/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...sessionHeaders },
      body: JSON.stringify({ role }),
    },
    "Failed to update role",
  );
}

export function removeTeamMemberRequest(
  teamId: string,
  userId: string,
  sessionHeaders: Record<string, string>,
): Promise<TeamApiResult<unknown>> {
  return requestTeamApi(
    `/api/console/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE", headers: sessionHeaders },
    "Failed to remove member",
  );
}
