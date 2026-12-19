import type { Team } from "@flamingo/protocol";
import type { ResolvedOrgMember, ResolvedRoleGrant } from "@/api/console-databases-api.ts";

export const STANDARD_ROLE_OPTIONS = [
  { value: "viewer", label: "Viewer" },
  { value: "editor", label: "Editor" },
  { value: "owner", label: "Owner" },
] as const;

export const GRANT_ROLE_OPTIONS = [
  ...STANDARD_ROLE_OPTIONS,
  { value: "__custom__", label: "Custom role…" },
] as const;

export function formatMemberPickerLabel(member: ResolvedOrgMember): string {
  if (member.displayName && member.email) return `${member.displayName} (${member.email})`;
  return member.displayName || member.email || member.userSub || member.userId;
}

export function formatTeamPickerLabel(team: Team): string {
  return `${team.name} (@${team.slug})`;
}

export function sortRoleGrants(grants: ResolvedRoleGrant[]): ResolvedRoleGrant[] {
  return [...grants].sort((a, b) => {
    const aOwner = a.roles.includes("owner") ? 0 : 1;
    const bOwner = b.roles.includes("owner") ? 0 : 1;
    if (aOwner !== bOwner) return aOwner - bOwner;
    return a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });
  });
}
