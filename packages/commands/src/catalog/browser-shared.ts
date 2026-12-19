import { z } from "zod";
import { PreviewRoleUserInputSchema } from "@flamingo/protocol";

export const browserSessionId = z
  .string()
  .min(1)
  .optional()
  .describe("Optional preview browser session ID (defaults to your active preview browser session).");

export const browserAsRoles = z
  .array(z.string().min(1))
  .optional()
  .describe(
    "Database owner only: test the site under these exact roles (e.g. ['member'], ['viewer'], ['editor'], or []) with Security Rules enforced. Omit to interact as the logged-in user.",
  );

export const browserAsUser = PreviewRoleUserInputSchema.optional().describe(
  "Database owner only: optionally simulate a different viewer UID/displayName/principalType alongside asRoles (defaults roles to ['member'] if asRoles is omitted).",
);

export const browserElementRef = z.object({
  sessionId: browserSessionId,
  element: z
    .string()
    .optional()
    .describe("Human-readable element description (e.g. 'Submit button')."),
  ref: z.string().min(1).describe("Exact target element reference from browser_snapshot (e.g. 'e12')."),
});

export const BROWSER_ACTION = { readOnlyHint: false, destructiveHint: false, idempotentHint: false } as const;
