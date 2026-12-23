import { z } from "zod";
import type { PrincipalType } from "./types.ts";

/** Optional simulated user identity when a database owner tests a site as another role. */
export const PreviewRoleUserInputSchema = z.object({
  uid: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Simulated principal UID (e.g. 'usr_viewer_1'). Defaults to the logged-in caller's UID."),
  displayName: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe("Simulated display name shown in site.info().viewer.name and $actor."),
  principalType: z
    .enum(["user", "agent"])
    .optional()
    .describe("Simulated principal type ('user' default, or 'agent')."),
});
export type PreviewRoleUserInput = z.infer<typeof PreviewRoleUserInputSchema>;

/** Effective viewer identity and roles active in a preview render. */
export interface BrowserRoleInfo {
  /** True when simulating roles/user as a database owner; false when acting as the real logged-in caller. */
  simulated: boolean;
  uid: string | null;
  displayName: string | null;
  principalType: PrincipalType;
  roles: string[];
  isOwner: boolean;
}
