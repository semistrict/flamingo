import { useEffect, useState } from "react";
import { Folder, Share2 } from "lucide-react";
import type { SiteFolder, Team } from "@flamingo/protocol";
import type {
  FolderShareState,
  ResolvedOrgMember,
  ResolvedRoleGrant,
} from "../../api/console-databases-api.ts";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { formatApiError } from "../../lib/api-error.ts";
import { GrantRoleForm } from "./share/grant-role-form";
import { RoleGrantsList } from "./share/role-grants-list";
import { sortRoleGrants } from "./share/share-helpers";
import { whilePending, withCleanup } from "@/lib/pending.ts";

export interface FolderShareDialogProps {
  folder: SiteFolder | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onGrantsCountChange?: (folderId: string, count: number) => void;
}

export function FolderShareDialog({
  folder,
  open,
  onOpenChange,
  onGrantsCountChange,
}: FolderShareDialogProps) {
  const [loading, setLoading] = useState(false);
  const [loadedFolderId, setLoadedFolderId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [grants, setGrants] = useState<ResolvedRoleGrant[]>([]);
  const [members, setMembers] = useState<ResolvedOrgMember[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [savingGrant, setSavingGrant] = useState(false);
  const [busyPrincipalId, setBusyPrincipalId] = useState<string | null>(null);

  const folderId = folder?.id ?? null;

  const fetchFolderRoles = async (targetFolderId: string) => {
    setError(null);
    await whilePending(setLoading, async () => {
      try {
        const res = await fetch(
          `/api/console/folders/${encodeURIComponent(targetFolderId)}/roles`,
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setError(formatApiError(data, res.status));
          return;
        }
        const parsed = data as FolderShareState;
        setGrants(parsed.grants);
        setMembers(parsed.members);
        setTeams(parsed.teams);
        setCanManage(parsed.canManage);
        setLoadedFolderId(targetFolderId);
        onGrantsCountChange?.(targetFolderId, parsed.grants.length);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Network error");
      }
    });
  };

  useEffect(() => {
    if (open && folderId && loadedFolderId !== folderId) {
      void fetchFolderRoles(folderId);
    }
  }, [open, folderId, loadedFolderId, fetchFolderRoles]);

  useEffect(() => {
    if (!open) {
      setLoadedFolderId(null);
      setError(null);
    }
  }, [open]);

  const activeMembers = members.filter((m) => m.status === "active");

  async function applyFolderRole(targetFolderId: string, principalId: string, roles: string[]) {
    const res = await fetch(
      `/api/console/folders/${encodeURIComponent(targetFolderId)}/roles`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ principalId, roles }),
      },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(formatApiError(data, res.status));
    }
    return data as {
      folderId: string;
      principalId: string;
      roles: string[];
      grant: ResolvedRoleGrant | null;
    };
  }

  async function handleGrant(principal: string, roleValue: string): Promise<boolean> {
    if (!folderId || savingGrant) return false;
    setError(null);
    return whilePending(setSavingGrant, async () => {
      try {
        const result = await applyFolderRole(folderId, principal, [roleValue]);
        if (result.grant) {
          const updatedGrant = result.grant;
          setGrants((prev) => {
            const next = sortRoleGrants([
              ...prev.filter((g) => g.principalId !== updatedGrant.principalId),
              updatedGrant,
            ]);
            onGrantsCountChange?.(folderId, next.length);
            return next;
          });
        }
        toastManager.add({
          title: `Granted "${roleValue}" on folder`,
          description: result.grant?.displayName ?? result.principalId,
          type: "success",
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Could not update folder access";
        setError(msg);
        toastManager.add({ title: "Could not grant folder access", description: msg, type: "error" });
        return false;
      }
    });
  }

  async function handleUpdateRole(grant: ResolvedRoleGrant, nextRole: string) {
    if (!folderId || busyPrincipalId || !nextRole.trim()) return;
    setBusyPrincipalId(grant.principalId);
    setError(null);
    await withCleanup(async () => {
      try {
        const result = await applyFolderRole(folderId, grant.principalId, [nextRole.trim()]);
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
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Could not update folder role";
        setError(msg);
        toastManager.add({ title: "Could not update role", description: msg, type: "error" });
      }
    }, () => {
      setBusyPrincipalId(null);
    });
  }

  async function handleRevoke(grant: ResolvedRoleGrant) {
    if (!folderId || busyPrincipalId) return;
    setBusyPrincipalId(grant.principalId);
    setError(null);
    await withCleanup(async () => {
      try {
        const res = await fetch(
          `/api/console/folders/${encodeURIComponent(folderId)}/roles/${encodeURIComponent(grant.principalId)}`,
          { method: "DELETE" },
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          setError(msg);
          toastManager.add({ title: "Could not revoke folder access", description: msg, type: "error" });
          return;
        }
        setGrants((prev) => {
          const next = prev.filter((g) => g.principalId !== grant.principalId);
          onGrantsCountChange?.(folderId, next.length);
          return next;
        });
        toastManager.add({
          title: `Revoked folder access for ${grant.displayName}`,
          type: "success",
        });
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
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(92vw,480px)]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 pr-6">
            <Share2 className="size-4 text-primary" />
            <span className="truncate">Share folder &ldquo;{folder?.name ?? ""}&rdquo;</span>
          </DialogTitle>
          <DialogDescription>
            Roles granted on a folder automatically apply to every site inside it, including
            sites added or moved into this folder later.
          </DialogDescription>
        </DialogHeader>

        {folder && (
          <div className="space-y-3">
            {canManage && (
              <GrantRoleForm
                databaseId={folder.id}
                databaseName={folder.name}
                activeMembers={activeMembers}
                teams={teams}
                loading={loading}
                savingGrant={savingGrant}
                onGrant={handleGrant}
              />
            )}

            {error && (
              <Alert variant="destructive" className="text-xs">
                {error}
              </Alert>
            )}

            <RoleGrantsList
              grants={grants}
              isOrgAdmin={canManage}
              ownerGrantCount={2}
              loading={loading}
              loaded={loadedFolderId === folder.id}
              compact
              busyPrincipalId={busyPrincipalId}
              readOnly={!canManage}
              emptyMessage="No folder-level grants yet. Sites in this folder use their own roles and the organization default."
              footerNote={
                canManage ? (
                  <>
                    Automatic roles appear in{" "}
                    <code className="font-mono text-[10px]">request.auth.token.flamingo.roles</code>{" "}
                    for your Security Rules. Site management always requires the{" "}
                    <code className="font-mono text-[10px]">owner</code> role (or org admin). Guests
                    never inherit &ldquo;All org members&rdquo;.
                  </>
                ) : (
                  <>
                    Only organization admins can change folder-level access. Automatic roles appear
                    in{" "}
                    <code className="font-mono text-[10px]">request.auth.token.flamingo.roles</code>{" "}
                    for your Security Rules.
                  </>
                )
              }
              onUpdateRole={(grant, next) => void handleUpdateRole(grant, next)}
              onRevoke={(grant) => void handleRevoke(grant)}
            />
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            <Folder className="size-3.5" />
            <span>Done</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
