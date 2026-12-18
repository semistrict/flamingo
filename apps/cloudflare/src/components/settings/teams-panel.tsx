import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  ChevronDown,
  ChevronRight,
  Crown,
  Database,
  Globe,
  Loader2,
  Pencil,
  Plus,
  Shield,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
} from "lucide-react";
import type { Team, TeamRole } from "@flamingo/protocol";
import type {
  ResolvedOrgMember,
  ResolvedTeamDetails,
  ResolvedTeamMember,
} from "@/api/console-databases-api.ts";
import { Alert } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toastManager } from "@/components/ui/toast";
import { formatApiError } from "@/lib/api-error.ts";

const TEAM_COLORS = [
  { value: "", label: "Default" },
  { value: "#ec4899", label: "Flamingo" },
  { value: "#3b82f6", label: "Blue" },
  { value: "#10b981", label: "Emerald" },
  { value: "#f59e0b", label: "Amber" },
  { value: "#8b5cf6", label: "Violet" },
  { value: "#ef4444", label: "Red" },
] as const;

function slugifyTeamName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function formatOrgMemberOption(member: ResolvedOrgMember): string {
  if (member.displayName && member.email) {
    return `${member.displayName} (${member.email})`;
  }
  return member.displayName || member.email || member.userSub || member.userId;
}

function formatTeamMemberPrimary(
  member: ResolvedTeamMember,
  byUserId: Map<string, ResolvedOrgMember>,
): { primary: string; secondary: string | null } {
  const fromOrg = byUserId.get(member.userId);
  const name = member.displayName ?? fromOrg?.displayName ?? null;
  const email = member.email ?? fromOrg?.email ?? null;
  if (name && email) return { primary: name, secondary: email };
  if (name) return { primary: name, secondary: fromOrg?.userSub ?? null };
  if (email) return { primary: email, secondary: null };
  return { primary: fromOrg?.userSub || member.userId, secondary: null };
}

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

  const memberById = useMemo(
    () => new Map(orgMembers.map((m) => [m.userId, m])),
    [orgMembers],
  );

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
  const [dialogMode, setDialogMode] = useState<"create" | "edit" | null>(null);
  const [editingTeam, setEditingTeam] = useState<Team | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [slugInput, setSlugInput] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [descriptionInput, setDescriptionInput] = useState("");
  const [colorInput, setColorInput] = useState("");
  const [externalInput, setExternalInput] = useState(false);
  const [savingTeam, setSavingTeam] = useState(false);
  const [teamFormError, setTeamFormError] = useState<string | null>(null);

  // Delete Team confirmation dialog
  const [deleteTarget, setDeleteTarget] = useState<Team | null>(null);
  const [deletingTeam, setDeletingTeam] = useState(false);

  async function loadTeamDetails(teamId: string) {
    setLoadingTeamId(teamId);
    setLoadTeamError(null);
    try {
      const res = await fetch(`/api/console/teams/${encodeURIComponent(teamId)}`, {
        headers: sessionHeaders,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLoadTeamError(formatApiError(data, res.status));
        return;
      }
      const parsed = data as { team: ResolvedTeamDetails };
      setTeamDetails((prev) => ({ ...prev, [teamId]: parsed.team }));
      setTeams((prev) =>
        prev.map((t) => (t.id === teamId ? { ...t, memberCount: parsed.team.memberCount } : t)),
      );
    } catch (err) {
      setLoadTeamError(err instanceof Error ? err.message : "Network error");
    } finally {
      setLoadingTeamId(null);
    }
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
    setNameInput("");
    setSlugInput("");
    setSlugTouched(false);
    setDescriptionInput("");
    setColorInput("");
    setExternalInput(false);
    setTeamFormError(null);
    setDialogMode("create");
  }

  function openEditDialog(team: Team) {
    setEditingTeam(team);
    setNameInput(team.name);
    setSlugInput(team.slug);
    setSlugTouched(true);
    setDescriptionInput(team.description ?? "");
    setColorInput(team.color ?? "");
    setExternalInput(Boolean(team.external));
    setTeamFormError(null);
    setDialogMode("edit");
  }

  async function handleSaveTeam(e: FormEvent) {
    e.preventDefault();
    if (!dialogMode || savingTeam) return;
    const trimmedName = nameInput.trim();
    const trimmedSlug = slugInput.trim().toLowerCase();
    if (!trimmedName || !trimmedSlug) {
      setTeamFormError("Team name and slug are required.");
      return;
    }

    setSavingTeam(true);
    setTeamFormError(null);
    await runTracked(async () => {
      try {
        const isEdit = dialogMode === "edit" && editingTeam;
        const url = isEdit
          ? `/api/console/teams/${encodeURIComponent(editingTeam.id)}`
          : "/api/console/teams";
        const res = await fetch(url, {
          method: isEdit ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json", ...sessionHeaders },
          body: JSON.stringify({
            name: trimmedName,
            slug: trimmedSlug,
            description: descriptionInput.trim() || null,
            color: colorInput.trim() || null,
            external: externalInput,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setTeamFormError(formatApiError(data, res.status));
          return;
        }
        const saved = data as Team;
        setTeams((prev) => {
          const next = isEdit ? prev.map((t) => (t.id === saved.id ? saved : t)) : [...prev, saved];
          return [...next].sort((a, b) => a.slug.localeCompare(b.slug));
        });
        setTeamDetails((prev) =>
          prev[saved.id] ? { ...prev, [saved.id]: { ...prev[saved.id]!, ...saved } } : prev,
        );
        setDialogMode(null);
        setEditingTeam(null);
        toastManager.add({
          title: isEdit ? `Updated team "${saved.name}"` : `Created team "${saved.name}"`,
          description: `@${saved.slug}`,
          type: "success",
        });
      } catch (err) {
        setTeamFormError(err instanceof Error ? err.message : "Network error");
      } finally {
        setSavingTeam(false);
      }
    });
  }

  async function handleConfirmDeleteTeam() {
    if (!deleteTarget || deletingTeam) return;
    const target = deleteTarget;
    setDeletingTeam(true);
    await runTracked(async () => {
      try {
        const res = await fetch(`/api/console/teams/${encodeURIComponent(target.id)}`, {
          method: "DELETE",
          headers: sessionHeaders,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          toastManager.add({
            title: "Could not delete team",
            description: formatApiError(data, res.status),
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
      } catch (err) {
        toastManager.add({
          title: "Network error",
          description: err instanceof Error ? err.message : "Failed to delete team",
          type: "error",
        });
      } finally {
        setDeletingTeam(false);
      }
    });
  }

  async function handleAddMember(e: FormEvent, teamId: string) {
    e.preventDefault();
    const userId = (useManualUserId ? manualUserId : selectedMemberId).trim();
    if (!userId || addingMember) return;

    setAddingMember(true);
    await runTracked(async () => {
      try {
        const res = await fetch(`/api/console/teams/${encodeURIComponent(teamId)}/members`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...sessionHeaders },
          body: JSON.stringify({ userId, role: addMemberRole }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          toastManager.add({
            title: "Could not add member",
            description: formatApiError(data, res.status),
            type: "error",
          });
          return;
        }
        const added = data as ResolvedTeamMember;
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
      } catch (err) {
        toastManager.add({
          title: "Network error",
          description: err instanceof Error ? err.message : "Failed to add member",
          type: "error",
        });
      } finally {
        setAddingMember(false);
      }
    });
  }

  async function handleChangeMemberRole(teamId: string, userId: string, nextRole: TeamRole) {
    const key = `${teamId}:${userId}`;
    if (busyMemberKey) return;
    setBusyMemberKey(key);
    await runTracked(async () => {
      try {
        const res = await fetch(
          `/api/console/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json", ...sessionHeaders },
            body: JSON.stringify({ role: nextRole }),
          },
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          toastManager.add({
            title: "Could not update member role",
            description: formatApiError(data, res.status),
            type: "error",
          });
          return;
        }
        const updated = data as ResolvedTeamMember;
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
      } catch (err) {
        toastManager.add({
          title: "Network error",
          description: err instanceof Error ? err.message : "Failed to update role",
          type: "error",
        });
      } finally {
        setBusyMemberKey(null);
      }
    });
  }

  async function handleRemoveMember(teamId: string, userId: string) {
    const key = `${teamId}:${userId}`;
    if (busyMemberKey) return;
    setBusyMemberKey(key);
    await runTracked(async () => {
      try {
        const res = await fetch(
          `/api/console/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
          {
            method: "DELETE",
            headers: sessionHeaders,
          },
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          toastManager.add({
            title: "Could not remove member",
            description: formatApiError(data, res.status),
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
      } catch (err) {
        toastManager.add({
          title: "Network error",
          description: err instanceof Error ? err.message : "Failed to remove member",
          type: "error",
        });
      } finally {
        setBusyMemberKey(null);
      }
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
              {teams.map((team) => {
                const isExpanded = expandedTeamId === team.id;
                const details = teamDetails[team.id];
                const isLoading = loadingTeamId === team.id;
                const existingMemberIds = new Set((details?.members ?? []).map((m) => m.userId));
                const availableMembers = orgMembers.filter(
                  (m) => m.status === "active" && !existingMemberIds.has(m.userId),
                );

                return (
                  <div key={team.id} className="p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <button
                        type="button"
                        onClick={() => handleToggleExpand(team)}
                        aria-expanded={isExpanded}
                        className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                      >
                        <span className="mt-0.5 text-muted-foreground">
                          {isExpanded ? (
                            <ChevronDown className="size-4" />
                          ) : (
                            <ChevronRight className="size-4" />
                          )}
                        </span>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            {team.color && (
                              <span
                                aria-hidden="true"
                                className="size-2.5 shrink-0 rounded-full ring-1 ring-border"
                                style={{ backgroundColor: team.color }}
                              />
                            )}
                            <span className="truncate font-semibold text-foreground">
                              {team.name}
                            </span>
                            <Badge variant="secondary" className="font-mono text-[11px]">
                              @{team.slug}
                            </Badge>
                            <Badge variant="outline" className="text-[11px]">
                              {team.memberCount}{" "}
                              {team.memberCount === 1 ? "member" : "members"}
                            </Badge>
                            {team.external && (
                              <Badge variant="outline" className="text-[11px]">
                                <Globe className="size-3" />
                                External
                              </Badge>
                            )}
                          </div>
                          {team.description && (
                            <p className="text-xs text-muted-foreground">{team.description}</p>
                          )}
                        </div>
                      </button>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => handleToggleExpand(team)}
                        >
                          <Users className="size-3" />
                          <span>{isExpanded ? "Hide members" : "Members"}</span>
                        </Button>
                        {isOrgAdmin && (
                          <>
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => openEditDialog(team)}
                              title={`Edit ${team.name}`}
                              aria-label={`Edit team ${team.name}`}
                            >
                              <Pencil className="size-3" />
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              className="text-muted-foreground hover:text-destructive"
                              onClick={() => setDeleteTarget(team)}
                              title={`Delete ${team.name}`}
                              aria-label={`Delete team ${team.name}`}
                            >
                              <Trash2 className="size-3" />
                            </Button>
                          </>
                        )}
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="mt-4 space-y-4 border-t border-border/70 pt-4 pl-6">
                        {isLoading && !details ? (
                          <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                            <Loader2 className="size-3.5 animate-spin" />
                            <span>Loading members…</span>
                          </div>
                        ) : loadTeamError ? (
                          <Alert variant="destructive">{loadTeamError}</Alert>
                        ) : (
                          <>
                            {isOrgAdmin && (
                              <form
                                onSubmit={(e) => void handleAddMember(e, team.id)}
                                className="flex flex-wrap items-center gap-2"
                              >
                                {useManualUserId || availableMembers.length === 0 ? (
                                  <Input
                                    value={manualUserId}
                                    onChange={(e) => setManualUserId(e.target.value)}
                                    placeholder="User ID (usr_…)"
                                    disabled={addingMember}
                                    className="h-8 min-w-[200px] flex-1 font-mono text-xs"
                                  />
                                ) : (
                                  <SelectField
                                    aria-label={`Select person to add to ${team.name}`}
                                    size="sm"
                                    className="min-w-[220px] flex-1"
                                    value={selectedMemberId}
                                    onValueChange={setSelectedMemberId}
                                    placeholder="Choose organization member…"
                                    disabled={addingMember}
                                    options={availableMembers.map((m) => ({
                                      value: m.userId,
                                      label: formatOrgMemberOption(m),
                                    }))}
                                  />
                                )}
                                <SelectField
                                  aria-label="Team member role"
                                  size="sm"
                                  className="w-28"
                                  value={addMemberRole}
                                  onValueChange={(next) =>
                                    setAddMemberRole(next === "lead" ? "lead" : "member")
                                  }
                                  disabled={addingMember}
                                  options={[
                                    { value: "member", label: "Member" },
                                    { value: "lead", label: "Lead" },
                                  ]}
                                />
                                <Button
                                  type="submit"
                                  size="sm"
                                  disabled={
                                    addingMember ||
                                    !(useManualUserId ? manualUserId.trim() : selectedMemberId)
                                  }
                                >
                                  {addingMember ? (
                                    <Loader2 className="size-3.5 animate-spin" />
                                  ) : (
                                    <UserPlus className="size-3.5" />
                                  )}
                                  <span>Add</span>
                                </Button>
                                {availableMembers.length > 0 && (
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => setUseManualUserId((v) => !v)}
                                  >
                                    {useManualUserId ? "Pick member" : "Enter user ID"}
                                  </Button>
                                )}
                              </form>
                            )}

                            <Table>
                              <TableHeader>
                                <TableRow>
                                  <TableHead>Member</TableHead>
                                  <TableHead>Role</TableHead>
                                  {isOrgAdmin && <TableHead className="text-right">Action</TableHead>}
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {(details?.members ?? []).length === 0 ? (
                                  <TableRow>
                                    <TableCell
                                      colSpan={isOrgAdmin ? 3 : 2}
                                      className="text-xs text-muted-foreground"
                                    >
                                      No members in this team yet.
                                    </TableCell>
                                  </TableRow>
                                ) : (
                                  (details?.members ?? []).map((member) => {
                                    const label = formatTeamMemberPrimary(member, memberById);
                                    const isRowBusy = busyMemberKey === `${team.id}:${member.userId}`;
                                    return (
                                      <TableRow key={member.userId}>
                                        <TableCell>
                                          <div className="flex flex-wrap items-center gap-1.5">
                                            <span className="font-medium text-foreground">
                                              {label.primary}
                                            </span>
                                            {member.userId === currentUserId && (
                                              <Badge variant="outline" className="text-[10px]">
                                                you
                                              </Badge>
                                            )}
                                          </div>
                                          {label.secondary && (
                                            <div className="text-xs text-muted-foreground">
                                              {label.secondary}
                                            </div>
                                          )}
                                        </TableCell>
                                        <TableCell>
                                          {isOrgAdmin ? (
                                            <SelectField
                                              aria-label={`Role for ${label.primary}`}
                                              size="sm"
                                              className="w-28"
                                              value={member.role}
                                              disabled={isRowBusy}
                                              onValueChange={(next) =>
                                                void handleChangeMemberRole(
                                                  team.id,
                                                  member.userId,
                                                  next === "lead" ? "lead" : "member",
                                                )
                                              }
                                              options={[
                                                { value: "member", label: "Member" },
                                                { value: "lead", label: "Lead" },
                                              ]}
                                            />
                                          ) : (
                                            <Badge
                                              variant={
                                                member.role === "lead" ? "default" : "secondary"
                                              }
                                              className="text-[11px]"
                                            >
                                              {member.role === "lead" && (
                                                <Crown className="size-3" />
                                              )}
                                              {member.role}
                                            </Badge>
                                          )}
                                        </TableCell>
                                        {isOrgAdmin && (
                                          <TableCell className="text-right">
                                            <Button
                                              size="xs"
                                              variant="ghost"
                                              disabled={isRowBusy}
                                              className="text-muted-foreground hover:text-destructive"
                                              onClick={() =>
                                                void handleRemoveMember(team.id, member.userId)
                                              }
                                              aria-label={`Remove ${label.primary} from ${team.name}`}
                                            >
                                              {isRowBusy ? (
                                                <Loader2 className="size-3 animate-spin" />
                                              ) : (
                                                <UserMinus className="size-3.5" />
                                              )}
                                              <span>Remove</span>
                                            </Button>
                                          </TableCell>
                                        )}
                                      </TableRow>
                                    );
                                  })
                                )}
                              </TableBody>
                            </Table>

                            {details && details.databases.length > 0 && (
                              <div className="space-y-1.5">
                                <p className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                                  Shared Databases ({details.databases.length})
                                </p>
                                <div className="flex flex-wrap gap-1.5">
                                  {details.databases.map((dbGrant) => (
                                    <Badge
                                      key={dbGrant.databaseId}
                                      variant="outline"
                                      className="gap-1 font-mono text-[11px]"
                                    >
                                      <Database className="size-3 text-muted-foreground" />
                                      <span>{dbGrant.databaseId}</span>
                                      <span className="text-muted-foreground">
                                        ({dbGrant.roles.join(", ")})
                                      </span>
                                    </Badge>
                                  ))}
                                </div>
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Create / Edit Team Dialog */}
      <Dialog
        open={dialogMode !== null}
        onOpenChange={(open) => {
          if (!open && !savingTeam) {
            setDialogMode(null);
            setEditingTeam(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{dialogMode === "edit" ? "Edit team" : "Create team"}</DialogTitle>
            <DialogDescription>
              {dialogMode === "edit"
                ? "Database role grants stay linked to this team's stable ID if you rename its slug."
                : `Create a team in ${orgName} to manage database access and Security Rules cleanly.`}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveTeam} className="space-y-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">Team name</span>
              <Input
                value={nameInput}
                onChange={(e) => {
                  const val = e.target.value;
                  setNameInput(val);
                  if (dialogMode === "create" && !slugTouched) {
                    setSlugInput(slugifyTeamName(val));
                  }
                }}
                placeholder="Engineering"
                maxLength={96}
                required
                disabled={savingTeam}
                autoFocus
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">Slug</span>
              <Input
                value={slugInput}
                onChange={(e) => {
                  setSlugTouched(true);
                  setSlugInput(e.target.value.toLowerCase());
                }}
                placeholder="engineering"
                pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
                minLength={2}
                maxLength={48}
                required
                disabled={savingTeam}
                className="font-mono text-xs"
              />
              <span className="block text-[11px] text-muted-foreground">
                Lowercase letters, numbers, and hyphens. Used in Security Rules as{" "}
                <code className="font-mono">
                  &apos;{slugInput || "engineering"}&apos; in request.auth.token.flamingo.teams
                </code>
                .
              </span>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                Description (optional)
              </span>
              <Input
                value={descriptionInput}
                onChange={(e) => setDescriptionInput(e.target.value)}
                placeholder="Core product & infrastructure engineers"
                maxLength={1024}
                disabled={savingTeam}
              />
            </label>

            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">Badge color</span>
              <div className="flex flex-wrap items-center gap-2">
                {TEAM_COLORS.map((swatch) => {
                  const active = colorInput === swatch.value;
                  return (
                    <button
                      key={swatch.label}
                      type="button"
                      disabled={savingTeam}
                      onClick={() => setColorInput(swatch.value)}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-colors ${
                        active
                          ? "border-primary bg-primary/10 font-medium text-foreground"
                          : "border-border bg-background/60 text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {swatch.value ? (
                        <span
                          aria-hidden="true"
                          className="size-2.5 rounded-full"
                          style={{ backgroundColor: swatch.value }}
                        />
                      ) : (
                        <span
                          aria-hidden="true"
                          className="size-2.5 rounded-full border border-muted-foreground/50"
                        />
                      )}
                      <span>{swatch.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-lg border border-border/80 bg-muted/20 px-3 py-2.5">
              <div className="space-y-0.5">
                <div className="text-xs font-medium text-foreground">External team</div>
                <div className="text-[11px] text-muted-foreground">
                  Mark for contractors, partners, or external collaborator groups.
                </div>
              </div>
              <Switch
                checked={externalInput}
                onCheckedChange={setExternalInput}
                disabled={savingTeam}
                aria-label="External team"
              />
            </div>

            {teamFormError && <Alert variant="destructive">{teamFormError}</Alert>}

            <DialogFooter>
              <DialogClose render={<Button type="button" variant="outline" disabled={savingTeam} />}>
                Cancel
              </DialogClose>
              <Button type="submit" disabled={savingTeam || !nameInput.trim() || !slugInput.trim()}>
                {savingTeam ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    <span>Saving…</span>
                  </>
                ) : dialogMode === "edit" ? (
                  <span>Save changes</span>
                ) : (
                  <>
                    <Plus className="size-4" />
                    <span>Create team</span>
                  </>
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Team Confirmation AlertDialog */}
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deletingTeam) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete team &ldquo;{deleteTarget?.name}&rdquo;?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes <strong className="text-foreground">{deleteTarget?.name}</strong>{" "}
              (<code className="font-mono text-xs">@{deleteTarget?.slug}</code>), clears all{" "}
              {deleteTarget?.memberCount ?? 0} team{" "}
              {(deleteTarget?.memberCount ?? 0) === 1 ? "membership" : "memberships"}, and revokes
              all database roles granted to this team.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deletingTeam}>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={deletingTeam}
              onClick={() => void handleConfirmDeleteTeam()}
            >
              {deletingTeam ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Deleting…</span>
                </>
              ) : (
                <>
                  <Trash2 className="size-4" />
                  <span>Delete team</span>
                </>
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
