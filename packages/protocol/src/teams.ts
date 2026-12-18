import { z } from "zod";

export const TeamSlugSchema = z.string().min(2).max(48).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const TeamIdSchema = z.string().regex(/^tm_[A-Za-z0-9]+$/);
export const TeamRoleSchema = z.enum(["lead", "member"]);
export type TeamRole = z.infer<typeof TeamRoleSchema>;

export const TeamInputSchema = z.object({
  slug: TeamSlugSchema,
  name: z.string().trim().min(1).max(96),
  description: z.string().trim().max(1024).nullable().default(null),
  color: z.string().trim().min(1).max(32).nullable().default(null),
  external: z.boolean().default(false),
});
export type TeamInput = z.input<typeof TeamInputSchema>;

export const TeamSchema = TeamInputSchema.extend({
  id: TeamIdSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  memberCount: z.number().int().nonnegative(),
});
export type Team = z.infer<typeof TeamSchema>;

export const TeamMemberSchema = z.object({
  userId: z.string().regex(/^usr_[A-Za-z0-9_-]+$/),
  role: TeamRoleSchema,
  addedAt: z.iso.datetime(),
});
export type TeamMember = z.infer<typeof TeamMemberSchema>;

export const MemberTeamSummarySchema = z.object({
  id: TeamIdSchema,
  slug: TeamSlugSchema,
  role: TeamRoleSchema,
});
export type MemberTeamSummary = z.infer<typeof MemberTeamSummarySchema>;

export interface TeamDetails extends Team {
  members: TeamMember[];
  databases: Array<{ databaseId: string; roles: string[] }>;
}
