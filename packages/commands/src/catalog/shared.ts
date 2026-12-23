import { z } from "zod";
import { SITE_AUTHORING_HINT, hasScope, type AuthContext, AuditLogQuerySchema } from "@flamingo/protocol";
import type { FlamingoBackend } from "../backend.ts";

// Optional guidance must never turn a successful creation or registration into a failed command.
export async function siteAuthoring(backend: FlamingoBackend, auth: AuthContext) {
  const theme = hasScope(auth, "org:read") ? await backend.orgThemeGet(auth).catch(() => null) : null;
  return {
    guide: SITE_AUTHORING_HINT,
    ...(theme && { appearance: theme.appearance, guidelines: theme.guidelines }),
  };
}

export const siteId = z.string().min(1).describe("The site's ID, name or slug.");

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const;

export const AuditFilterShape = {
  action: AuditLogQuerySchema.shape.action,
  resourceType: AuditLogQuerySchema.shape.resourceType,
  resourceId: AuditLogQuerySchema.shape.resourceId,
  actorId: AuditLogQuerySchema.shape.actorId,
  since: AuditLogQuerySchema.shape.since,
  until: AuditLogQuerySchema.shape.until,
  limit: AuditLogQuerySchema.shape.limit.unwrap().optional(),
  cursor: AuditLogQuerySchema.shape.cursor,
};

export function peekStringField(rawInput: unknown, field: string): string | undefined {
  if (rawInput !== null && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const value = (rawInput as Record<string, unknown>)[field];
    if (typeof value === "string") return value;
  }
  return undefined;
}

export function forwardIssues(
  result: { success: false; error: z.ZodError },
  ctx: z.RefinementCtx,
  prefix: readonly (string | number)[] = [],
): void {
  for (const issue of result.error.issues) {
    ctx.addIssue({
      code: "custom",
      path: [...prefix, ...issue.path],
      message: issue.message,
    });
  }
}
