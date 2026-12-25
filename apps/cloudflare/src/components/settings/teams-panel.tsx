import { useEffect, useState, type FormEvent } from "react";
import { Plus, Shield, Users } from "lucide-react";
import type { Team, TeamRole } from "@flamingo/protocol";
import type {
  ResolvedOrgMember,
  ResolvedTeamDetails,
} from "@/api/console-databases-api.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { toastManager } from "@/components/ui/toast";
import {
  addTeamMemberRequest,
  deleteTeamRequest,
  fetchTeamDetails,
  removeTeamMemberRequest,
  updateTeamMemberRoleRequest,
} from "./teams/team-api";
import { TeamDetailCard } from "./teams/team-detail-card";
import { DeleteTeamDialog, TeamFormDialog } from "./teams/team-dialogs";
import type { TeamDialogMode } from "./teams/team-types";
import { withCleanup } from "@/lib/pending.ts";

export interface TeamsPanelProps {
  orgName: string;
  currentUserId: string;
  isOrgAdmin: boolean;
  isGuest?: boolean;
  sessionId?: string | null;
  initialTeams: Team[];
  initialMembers: ResolvedOrgMember[];
  trackRequest?: <T>(fn: () => Promise<T>) => Promise<T>;
}

export function TeamsPanel({
  orgName,
  currentUserId,
  isOrgAdmin,
  isGuest = false,
  sessionId,
  initialTeams,
  initialMembers,
  trackRequest,
}: TeamsPanelProps) {
  const sessionHeaders: Record<string, string> = sessionId
    ? { "X-Flamingo-Session-Id": sessionId }
    : {};

  const runTracked = <T,>(fn: () => Promise<T>): Promise<T> =>
    trackRequest ? trackRequest(fn) : fn();

  const [teams, setTeams] = useState<Team[]>(initialTeams);
  const [orgMembers, setOrgMembers] = useState<ResolvedOrgMember[]>(initialMembers);
  useEffect(() => {
    setTeams(initialTeams);
  }, [initialTeams]);
  useEffect(() => {
    setOrgMembers(initialMembers);
  }, [initialMembers]);

  const memberById = new Map(orgMembers.map((m) => [m.userId, m]));

  // Expanded team details cache
  const [expandedTeamId, setExpandedTeamId] = useState<string | null>(null);
  const [teamDetails, setTeamDetails] = useState<Record<string, ResolvedTeamDetails>>({});
  const [loadingTeamId, setLoadingTeamId] = useState<string | null>(null);
  const [loadTeamError, setLoadTeamError] = useState<string | null>(null);

  // Add member state per expanded team
  const [selectedMemberId, setSelectedMemberId] = useState<string>("");
  const [manualUserId, setManualUserId] = useState("");
  const [useManualUserId, setUseManualUserId] = useState(false);
  const [addMemberRole, setAddMemberRole] = useState<TeamRole>("member");
  const [addingMember, setAddingMember] = useState(false);
  const [busyMemberKey, setBusyMemberKey] = useState<string | null>(null);

  // Create / Edit Team dialog state
  const [dialogMode, setDialogMode] = useState<TeamDialogMode>(null);
  const [editingTeam, setEditingTeam] = useState<Team | null>(null);

  // Delete Team confirmation dialog
  const [deleteTarget, setDeleteTarget] = useState<Team | null>(null);
  const [deletingTeam, setDeletingTeam] = useState(false);

  async function loadTeamDetails(teamId: string) {
    setLoadingTeamId(teamId);
    setLoadTeamError(null);
    const result = await fetchTeamDetails(teamId, sessionHeaders);
    if (!result.ok) {
      setLoadTeamError(result.error);
      setLoadingTeamId(null);
      return;
    }
    const loaded = result.data.team;
    setTeamDetails((prev) => ({ ...prev, [teamId]: loaded }));
    setTeams((prev) =>
      prev.map((t) => (t.id === teamId ? { ...t, memberCount: loaded.memberCount } : t)),
    );
    setLoadingTeamId(null);
  }

  function handleToggleExpand(team: Team) {
    if (expandedTeamId === team.id) {
      setExpandedTeamId(null);
      return;
    }
    setExpandedTeamId(team.id);
    setSelectedMemberId("");
    setManualUserId("");
    setUseManualUserId(false);
    setAddMemberRole("member");
    setLoadTeamError(null);
    void loadTeamDetails(team.id);
  }

  function openCreateDialog() {
    setEditingTeam(null);
    setDialogMode("create");
  }

  function openEditDialog(team: Team) {
    setEditingTeam(team);
    setDialogMode("edit");
  }

  function handleTeamSaved(saved: Team, isEdit: boolean) {
    setTeams((prev) => {
      const next = isEdit ? prev.map((t) => (t.id === saved.id ? saved : t)) : [...prev, saved];
      return [...next].sort((a, b) => a.slug.localeCompare(b.slug));
    });
    setTeamDetails((prev) =>
      prev[saved.id] ? { ...prev, [saved.id]: { ...prev[saved.id]!, ...saved } } : prev,
    );
    setDialogMode(null);
    setEditingTeam(null);
  }

  async function handleConfirmDeleteTeam() {
    if (!deleteTarget || deletingTeam) return;
    const target = deleteTarget;
    setDeletingTeam(true);
    await runTracked(async () => {
      await withCleanup(async () => {
        const result = await deleteTeamRequest(target.id, sessionHeaders);
        if (!result.ok) {
          toastManager.add({
            title: result.network ? "Network error" : "Could not delete team",
            description: result.error,
            type: "error",
          });
          return;
        }
        setTeams((prev) => prev.filter((t) => t.id !== target.id));
        setTeamDetails((prev) => {
          const next = { ...prev };
          delete next[target.id];
          return next;
        });
        if (expandedTeamId === target.id) setExpandedTeamId(null);
        setDeleteTarget(null);
        toastManager.add({
          title: `Deleted team "${target.name}"`,
          description: "Team memberships and database role grants were revoked.",
          type: "success",
        });
      }, () => {
        setDeletingTeam(false);
      });
    });
  }

  async function handleAddMember(e: FormEvent, teamId: string) {
    e.preventDefault();
    const userId = (useManualUserId ? manualUserId : selectedMemberId).trim();
    if (!userId || addingMember) return;

    setAddingMember(true);
    await runTracked(async () => {
      await withCleanup(async () => {
        const result = await addTeamMemberRequest(teamId, userId, addMemberRole, sessionHeaders);
        if (!result.ok) {
          toastManager.add({
            title: result.network ? "Network error" : "Could not add member",
            description: result.error,
            type: "error",
          });
          return;
        }
        const added = result.data;
        setTeamDetails((prev) => {
          const existing = prev[teamId];
          if (!existing) return prev;
          const nextMembers = [...existing.members.filter((m) => m.userId !== added.userId), added];
          return {
            ...prev,
            [teamId]: { ...existing, members: nextMembers, memberCount: nextMembers.length },
          };
        });
        setTeams((prev) =>
          prev.map((t) => (t.id === teamId ? { ...t, memberCount: t.memberCount + 1 } : t)),
        );
        setSelectedMemberId("");
        setManualUserId("");
        setAddMemberRole("member");
        toastManager.add({ title: "Added member to team", type: "success" });
      }, () => {
        setAddingMember(false);
      });
    });
  }

  async function handleChangeMemberRole(teamId: string, userId: string, nextRole: TeamRole) {
    const key = `${teamId}:${userId}`;
    if (busyMemberKey) return;
    setBusyMemberKey(key);
    await runTracked(async () => {
      await withCleanup(async () => {
        const result = await updateTeamMemberRoleRequest(teamId, userId, nextRole, sessionHeaders);
        if (!result.ok) {
          toastManager.add({
            title: result.network ? "Network error" : "Could not update member role",
            description: result.error,
            type: "error",
          });
          return;
        }
        const updated = result.data;
        setTeamDetails((prev) => {
          const existing = prev[teamId];
          if (!existing) return prev;
          return {
            ...prev,
            [teamId]: {
              ...existing,
              members: existing.members.map((m) => (m.userId === userId ? updated : m)),
            },
          };
        });
        toastManager.add({
          title: nextRole === "lead" ? "Promoted to team lead" : "Changed role to member",
          type: "success",
        });
      }, () => {
        setBusyMemberKey(null);
      });
    });
  }

  async function handleRemoveMember(teamId: string, userId: string) {
    const key = `${teamId}:${userId}`;
    if (busyMemberKey) return;
    setBusyMemberKey(key);
    await runTracked(async () => {
      await withCleanup(async () => {
        const result = await removeTeamMemberRequest(teamId, userId, sessionHeaders);
        if (!result.ok) {
          toastManager.add({
            title: result.network ? "Network error" : "Could not remove member",
            description: result.error,
            type: "error",
          });
          return;
        }
        setTeamDetails((prev) => {
          const existing = prev[teamId];
          if (!existing) return prev;
          const nextMembers = existing.members.filter((m) => m.userId !== userId);
          return {
            ...prev,
            [teamId]: { ...existing, members: nextMembers, memberCount: nextMembers.length },
          };
        });
        setTeams((prev) =>
          prev.map((t) =>
            t.id === teamId ? { ...t, memberCount: Math.max(0, t.memberCount - 1) } : t,
          ),
        );
        toastManager.add({ title: "Removed member from team", type: "success" });
      }, () => {
        setBusyMemberKey(null);
      });
    });
  }

  if (isGuest) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Users className="size-4 text-primary" />
            Teams
          </CardTitle>
        </CardHeader>
        <CardContent>
          <Alert variant="destructive">
            Guests cannot view or manage organization teams. Ask an organization admin for access.
          </Alert>
        </CardContent>
      </Card>
    );
  }

  return (
    <>
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <CardTitle className="flex items-center gap-2">
                <Users className="size-4 text-primary" />
                Teams ({teams.length})
              </CardTitle>
              <CardDescription>
                Group people in <strong className="text-foreground">{orgName}</strong> for shared
                database access and Security Rules (
                <code className="font-mono text-xs">request.auth.token.flamingo.teams</code>).
              </CardDescription>
            </div>
            {isOrgAdmin ? (
              <Button size="sm" onClick={openCreateDialog}>
                <Plus className="size-4" />
                <span>New team</span>
              </Button>
            ) : (
              <Badge variant="outline" className="text-xs">
                <Shield className="size-3" />
                View only (admins manage teams)
              </Badge>
            )}
          </div>
        </CardHeader>

        <CardContent className="space-y-3">
          {teams.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-muted/20 px-5 py-10 text-center">
              <Users className="mx-auto mb-2.5 size-6 text-muted-foreground/60" />
              <p className="text-sm font-medium text-foreground">No teams yet</p>
              <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
                Create a team like <code className="font-mono">engineering</code> or{" "}
                <code className="font-mono">support</code> to grant database roles once and keep
                access in sync as people join or leave.
              </p>
              {isOrgAdmin && (
                <Button size="sm" className="mt-4" onClick={openCreateDialog}>
                  <Plus className="size-3.5" />
                  <span>Create first team</span>
                </Button>
              )}
            </div>
          ) : (
            <div className="divide-y divide-border rounded-xl border border-border bg-card/60">
              {teams.map((team) => (
                <TeamDetailCard
                  key={team.id}
                  team={team}
                  isExpanded={expandedTeamId === team.id}
                  details={teamDetails[team.id]}
                  isLoading={loadingTeamId === team.id}
                  loadTeamError={loadTeamError}
                  orgMembers={orgMembers}
                  memberById={memberById}
                  currentUserId={currentUserId}
                  isOrgAdmin={isOrgAdmin}
                  selectedMemberId={selectedMemberId}
                  manualUserId={manualUserId}
                  useManualUserId={useManualUserId}
                  addMemberRole={addMemberRole}
                  addingMember={addingMember}
                  busyMemberKey={busyMemberKey}
                  onToggleExpand={() => handleToggleExpand(team)}
                  onEdit={() => openEditDialog(team)}
                  onDelete={() => setDeleteTarget(team)}
                  onSelectMemberId={setSelectedMemberId}
                  onManualUserIdChange={setManualUserId}
                  onToggleManualUserId={() => setUseManualUserId((v) => !v)}
                  onAddMemberRoleChange={setAddMemberRole}
                  onAddMember={(e) => void handleAddMember(e, team.id)}
                  onChangeMemberRole={(userId, role) =>
                    void handleChangeMemberRole(team.id, userId, role)
                  }
                  onRemoveMember={(userId) => void handleRemoveMember(team.id, userId)}
                />
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <TeamFormDialog
        orgName={orgName}
        dialogMode={dialogMode}
        editingTeam={editingTeam}
        sessionHeaders={sessionHeaders}
        runTracked={runTracked}
        onClose={() => {
          setDialogMode(null);
          setEditingTeam(null);
        }}
        onSaved={handleTeamSaved}
      />

      <DeleteTeamDialog
        deleteTarget={deleteTarget}
        deletingTeam={deletingTeam}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDeleteTeam()}
      />
    </>
  );
}
