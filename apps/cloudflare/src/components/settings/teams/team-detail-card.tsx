import type { FormEvent } from "react";
import {
  ChevronDown,
  ChevronRight,
  Crown,
  Database,
  Globe,
  Loader2,
  Pencil,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
} from "lucide-react";
import type { Team, TeamRole } from "@flamingo/protocol";
import type {
  ResolvedOrgMember,
  ResolvedTeamDetails,
} from "@/api/console-databases-api.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  formatOrgMemberOption,
  formatTeamMemberPrimary,
  getAvailableOrgMembers,
  TEAM_ROLE_OPTIONS,
} from "./team-types";

export interface TeamDetailCardProps {
  team: Team;
  isExpanded: boolean;
  details: ResolvedTeamDetails | undefined;
  isLoading: boolean;
  loadTeamError: string | null;
  orgMembers: ResolvedOrgMember[];
  memberById: Map<string, ResolvedOrgMember>;
  currentUserId: string;
  isOrgAdmin: boolean;
  selectedMemberId: string;
  manualUserId: string;
  useManualUserId: boolean;
  addMemberRole: TeamRole;
  addingMember: boolean;
  busyMemberKey: string | null;
  onToggleExpand: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onSelectMemberId: (value: string) => void;
  onManualUserIdChange: (value: string) => void;
  onToggleManualUserId: () => void;
  onAddMemberRoleChange: (role: TeamRole) => void;
  onAddMember: (e: FormEvent) => void;
  onChangeMemberRole: (userId: string, role: TeamRole) => void;
  onRemoveMember: (userId: string) => void;
}

export function TeamDetailCard({
  team,
  isExpanded,
  details,
  isLoading,
  loadTeamError,
  orgMembers,
  memberById,
  currentUserId,
  isOrgAdmin,
  selectedMemberId,
  manualUserId,
  useManualUserId,
  addMemberRole,
  addingMember,
  busyMemberKey,
  onToggleExpand,
  onEdit,
  onDelete,
  onSelectMemberId,
  onManualUserIdChange,
  onToggleManualUserId,
  onAddMemberRoleChange,
  onAddMember,
  onChangeMemberRole,
  onRemoveMember,
}: TeamDetailCardProps) {
  const members = details?.members ?? [];
  const availableMembers = getAvailableOrgMembers(orgMembers, members);

  return (
    <div className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onToggleExpand}
          aria-expanded={isExpanded}
          className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
        >
          <span className="mt-0.5 text-muted-foreground">
            {isExpanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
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
              <span className="truncate font-semibold text-foreground">{team.name}</span>
              <Badge variant="secondary" className="font-mono text-[11px]">
                @{team.slug}
              </Badge>
              <Badge variant="outline" className="text-[11px]">
                {team.memberCount} {team.memberCount === 1 ? "member" : "members"}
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
          <Button size="xs" variant="outline" onClick={onToggleExpand}>
            <Users className="size-3" />
            <span>{isExpanded ? "Hide members" : "Members"}</span>
          </Button>
          {isOrgAdmin && (
            <>
              <Button
                size="xs"
                variant="ghost"
                onClick={onEdit}
                title={`Edit ${team.name}`}
                aria-label={`Edit team ${team.name}`}
              >
                <Pencil className="size-3" />
              </Button>
              <Button
                size="xs"
                variant="ghost"
                className="text-muted-foreground hover:text-destructive"
                onClick={onDelete}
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
                <form onSubmit={onAddMember} className="flex flex-wrap items-center gap-2">
                  {useManualUserId || availableMembers.length === 0 ? (
                    <Input
                      value={manualUserId}
                      onChange={(e) => onManualUserIdChange(e.target.value)}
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
                      onValueChange={onSelectMemberId}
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
                      onAddMemberRoleChange(next === "lead" ? "lead" : "member")
                    }
                    disabled={addingMember}
                    options={[...TEAM_ROLE_OPTIONS]}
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
                    <Button type="button" size="xs" variant="ghost" onClick={onToggleManualUserId}>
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
                  {members.length === 0 ? (
                    <TableRow>
                      <TableCell
                        colSpan={isOrgAdmin ? 3 : 2}
                        className="text-xs text-muted-foreground"
                      >
                        No members in this team yet.
                      </TableCell>
                    </TableRow>
                  ) : (
                    members.map((member) => {
                      const label = formatTeamMemberPrimary(member, memberById);
                      const isRowBusy = busyMemberKey === `${team.id}:${member.userId}`;
                      return (
                        <TableRow key={member.userId}>
                          <TableCell>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-foreground">{label.primary}</span>
                              {member.userId === currentUserId && (
                                <Badge variant="outline" className="text-[10px]">
                                  you
                                </Badge>
                              )}
                            </div>
                            {label.secondary && (
                              <div className="text-xs text-muted-foreground">{label.secondary}</div>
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
                                  onChangeMemberRole(
                                    member.userId,
                                    next === "lead" ? "lead" : "member",
                                  )
                                }
                                options={[...TEAM_ROLE_OPTIONS]}
                              />
                            ) : (
                              <Badge
                                variant={member.role === "lead" ? "default" : "secondary"}
                                className="text-[11px]"
                              >
                                {member.role === "lead" && <Crown className="size-3" />}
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
                                onClick={() => onRemoveMember(member.userId)}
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
                        <span className="text-muted-foreground">({dbGrant.roles.join(", ")})</span>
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
}
