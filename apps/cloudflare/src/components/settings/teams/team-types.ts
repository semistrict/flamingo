import type {
  ResolvedOrgMember,
  ResolvedTeamMember,
} from "@/api/console-databases-api.ts";

export const TEAM_COLORS = [
  { value: "", label: "Default" },
  { value: "#ec4899", label: "Flamingo" },
  { value: "#3b82f6", label: "Blue" },
  { value: "#10b981", label: "Emerald" },
  { value: "#f59e0b", label: "Amber" },
  { value: "#8b5cf6", label: "Violet" },
  { value: "#ef4444", label: "Red" },
] as const;

export const TEAM_ROLE_OPTIONS = [
  { value: "member", label: "Member" },
  { value: "lead", label: "Lead" },
] as const;

export type TeamDialogMode = "create" | "edit" | null;

export function slugifyTeamName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function formatOrgMemberOption(member: ResolvedOrgMember): string {
  if (member.displayName && member.email) {
    return `${member.displayName} (${member.email})`;
  }
  return member.displayName || member.email || member.userSub || member.userId;
}

export function formatTeamMemberPrimary(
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

export function getAvailableOrgMembers(
  orgMembers: ResolvedOrgMember[],
  teamMembers: ResolvedTeamMember[],
): ResolvedOrgMember[] {
  const existingMemberIds = new Set(teamMembers.map((m) => m.userId));
  return orgMembers.filter((m) => m.status === "active" && !existingMemberIds.has(m.userId));
}
