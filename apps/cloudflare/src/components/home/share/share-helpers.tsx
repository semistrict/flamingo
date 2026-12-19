import { ORG_MEMBERS_PRINCIPAL_ID, type Team } from "@flamingo/protocol";
import type { ResolvedOrgMember, ResolvedRoleGrant } from "../../../api/console-databases-api.ts";

export const STANDARD_ROLE_OPTIONS = [
  { value: "viewer", label: "Viewer" },
  { value: "editor", label: "Editor" },
  { value: "owner", label: "Owner" },
] as const;

export const GRANT_ROLE_OPTIONS = [
  ...STANDARD_ROLE_OPTIONS,
  { value: "__custom__", label: "Custom role…" },
] as const;

export const ORG_MEMBERS_PICKER_LABEL = "All org members (excludes guests)";

export function formatRoleLabel(role: string): string {
  if (role === "viewer") return "Viewer";
  if (role === "editor") return "Editor";
  if (role === "owner") return "Owner";
  return role;
}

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
    if (a.principalId === ORG_MEMBERS_PRINCIPAL_ID && b.principalId !== ORG_MEMBERS_PRINCIPAL_ID) {
      return -1;
    }
    if (b.principalId === ORG_MEMBERS_PRINCIPAL_ID && a.principalId !== ORG_MEMBERS_PRINCIPAL_ID) {
      return 1;
    }
    return a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });
  });
}
