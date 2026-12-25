import { useEffect, useState } from "react";
import { ORG_MEMBERS_PRINCIPAL_ID, type Team } from "@flamingo/protocol";
import type {
  DatabaseShareState,
  ResolvedInheritedRoleGrant,
  ResolvedOrgMember,
  ResolvedRoleGrant,
} from "../../../api/console-databases-api.ts";
import { Alert } from "../../ui/alert";
import { toastManager } from "../../ui/toast";
import { formatApiError } from "../../../lib/api-error.ts";
import { GrantRoleForm } from "./grant-role-form";
import { RoleGrantsList } from "./role-grants-list";
import { sortRoleGrants } from "./share-helpers";
import { whilePending, withCleanup } from "@/lib/pending.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";

export interface DatabaseRolesManagerProps {
  databaseId: string;
  databaseName?: string;
  currentUserId?: string;
  isOrgAdmin?: boolean;
  sessionId?: string | null;
  /** Whether to load immediately (true in inline panels, controlled by `open` in popovers). */
  active?: boolean;
  compact?: boolean;
  onRolesChanged?: () => void;
}

/**
 * Interactive database access manager (People & Teams -> Roles).
 * Used inside both `ShareDatabasePopover` and `InternalsPanel`.
 */
export function DatabaseRolesManager({
  databaseId,
  databaseName,
  currentUserId,
  isOrgAdmin = false,
  sessionId,
  active = true,
  compact = false,
  onRolesChanged,
}: DatabaseRolesManagerProps) {
  const sessionHeaders = buildSessionHeaders(sessionId);

  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [grants, setGrants] = useState<ResolvedRoleGrant[]>([]);
  const [inheritedGrants, setInheritedGrants] = useState<ResolvedInheritedRoleGrant[]>([]);
  const [members, setMembers] = useState<ResolvedOrgMember[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [savingGrant, setSavingGrant] = useState(false);
  const [busyPrincipalId, setBusyPrincipalId] = useState<string | null>(null);

  const fetchShareState = async () => {
    setError(null);
    await whilePending(setLoading, async () => {
      try {
        const res = await fetch(
          `/api/console/sites/${encodeURIComponent(databaseId)}/roles`,
          { headers: sessionHeaders },
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setError(formatApiError(data, res.status));
          return;
        }
        const parsed = data as DatabaseShareState;
        setGrants(parsed.grants);
        setInheritedGrants(parsed.inheritedGrants ?? []);
        setMembers(parsed.members);
        setTeams(parsed.teams);
        setLoaded(true);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Network error");
      }
    });
  };

  useEffect(() => {
    if (active && !loaded && !loading) {
      void fetchShareState();
    }
  }, [active, loaded, loading, fetchShareState]);

  const ownerGrantCount = grants.filter(
    (g) => g.principalId !== ORG_MEMBERS_PRINCIPAL_ID && g.roles.includes("owner"),
  ).length;

  const activeMembers = members.filter((m) => m.status === "active");

  async function applyPrincipalRoles(principalId: string, nextRoles: string[]) {
    const res = await fetch(
      `/api/console/sites/${encodeURIComponent(databaseId)}/roles`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...sessionHeaders },
        body: JSON.stringify({ principalId, roles: nextRoles }),
      },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(formatApiError(data, res.status));
    }
    return data as { principalId: string; roles: string[]; grant: ResolvedRoleGrant | null };
  }

  async function handleGrant(principal: string, roleValue: string): Promise<boolean> {
    if (savingGrant) return false;
    setError(null);
    return whilePending(setSavingGrant, async () => {
      try {
        const result = await applyPrincipalRoles(principal, [roleValue]);
        if (result.grant) {
          const updatedGrant = result.grant;
          setGrants((prev) =>
            sortRoleGrants([
              ...prev.filter((g) => g.principalId !== updatedGrant.principalId),
              updatedGrant,
            ]),
          );
        }
        toastManager.add({
          title: `Granted "${roleValue}" access`,
          description: result.grant?.displayName ?? result.principalId,
          type: "success",
        });
        onRolesChanged?.();
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Could not grant role";
        setError(msg);
        toastManager.add({ title: "Could not grant access", description: msg, type: "error" });
        return false;
      }
    });
  }

  async function handleUpdateGrantRole(grant: ResolvedRoleGrant, nextRole: string) {
    if (busyPrincipalId || !nextRole.trim()) return;
    setBusyPrincipalId(grant.principalId);
    setError(null);
    await withCleanup(async () => {
      try {
        const result = await applyPrincipalRoles(grant.principalId, [nextRole.trim()]);
        if (result.grant) {
          const updated = result.grant;
          setGrants((prev) =>
            prev.map((g) => (g.principalId === updated.principalId ? updated : g)),
          );
        }
        toastManager.add({
          title: `Updated ${grant.displayName} to "${nextRole.trim()}"`,
          type: "success",
        });
        onRolesChanged?.();
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Could not update role";
        setError(msg);
        toastManager.add({ title: "Could not update role", description: msg, type: "error" });
      }
    }, () => {
      setBusyPrincipalId(null);
    });
  }

  async function handleRevokeGrant(grant: ResolvedRoleGrant) {
    if (busyPrincipalId) return;
    setBusyPrincipalId(grant.principalId);
    setError(null);
    await withCleanup(async () => {
      try {
        const res = await fetch(
          `/api/console/sites/${encodeURIComponent(databaseId)}/roles/${encodeURIComponent(grant.principalId)}`,
          {
            method: "DELETE",
            headers: sessionHeaders,
          },
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          setError(msg);
          toastManager.add({ title: "Could not revoke access", description: msg, type: "error" });
          return;
        }
        setGrants((prev) => prev.filter((g) => g.principalId !== grant.principalId));
        toastManager.add({
          title: `Revoked access for ${grant.displayName}`,
          type: "success",
        });
        onRolesChanged?.();
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error";
        setError(msg);
        toastManager.add({ title: "Network error", description: msg, type: "error" });
      }
    }, () => {
      setBusyPrincipalId(null);
    });
  }

  return (
    <div className="space-y-3">
      <GrantRoleForm
        databaseId={databaseId}
        databaseName={databaseName}
        activeMembers={activeMembers}
        teams={teams}
        loading={loading}
        savingGrant={savingGrant}
        onGrant={handleGrant}
      />

      {error && (
        <Alert variant="destructive" className="text-xs">
          {error}
        </Alert>
      )}

      <RoleGrantsList
        grants={grants}
        inheritedGrants={inheritedGrants}
        currentUserId={currentUserId}
        isOrgAdmin={isOrgAdmin}
        ownerGrantCount={ownerGrantCount}
        loading={loading}
        loaded={loaded}
        compact={compact}
        busyPrincipalId={busyPrincipalId}
        onUpdateRole={(grant, next) => void handleUpdateGrantRole(grant, next)}
        onRevoke={(grant) => void handleRevokeGrant(grant)}
      />
    </div>
  );
}
