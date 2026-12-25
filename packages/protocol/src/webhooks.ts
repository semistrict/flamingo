import { z } from "zod";
import { BindingNameSchema } from "./code.ts";
import { ScheduleMethodNameSchema } from "./schedules.ts";
import { SecretValueSchema } from "./secrets.ts";

/**
 * Calls from an outside API: the `webhook` of its manifest (`apis/<id>.jsonc`) says which binding's
 * method takes them, and how to tell that the service sent them. They are posted to
 * {@link webhookPath}.
 */

/** Largest body a webhook may post. */
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;
/** Where the secret shared with the service is, for `apis_manage({ action: "request_secret" })`. */
export const WEBHOOK_SECRET_FIELD = "webhook.secret";
/** How far a signed time may be from now, unless the manifest says otherwise. */
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

const headerName = z.string().regex(/^[A-Za-z0-9-]{1,128}$/, "Must be a header's name.");
const prefix = z.string().max(32);

/**
 * The service signs each request with the secret (HMAC-SHA256). `header` may hold several values,
 * separated by commas or spaces: those starting with `prefix` are signatures, any of which may match.
 */
const SignatureSchema = z
  .object({
    type: z.literal("hmac-sha256"),
    header: headerName,
    prefix: prefix.default(""),
    encoding: z.enum(["hex", "base64"]).default("hex"),
    /** What is signed: text with `{body}`, `{timestamp}` and `{<header>}` filled in. */
    payload: z
      .string()
      .max(256)
      .regex(/^[^{}]*(\{[A-Za-z0-9-]+\}[^{}]*)*$/, "Names in braces must be body, timestamp or a header.")
      .refine((text) => text.split("{body}").length === 2, "Must contain {body} once.")
      .default("{body}"),
    /** When it was signed (Unix seconds), so that nobody can send it again later. */
    timestamp: z
      .object({ header: headerName, prefix: prefix.default(""), toleranceSeconds: z.number().int().min(1).max(3600).default(DEFAULT_WEBHOOK_TOLERANCE_SECONDS) })
      .strict()
      .optional(),
    /** How the secret's text gives the key: as it is, or as base64 (after a prefix ending in `_`, if any). */
    secretEncoding: z.enum(["text", "base64"]).default("text"),
  })
  .strict()
  .refine(({ payload, timestamp }) => payload.includes("{timestamp}") === (timestamp !== undefined), {
    message: "A payload with {timestamp} needs 'timestamp', and the other way round: a time that is not signed proves nothing.",
  });

/** The service sends the secret itself in a header. */
const TokenSchema = z.object({ type: z.literal("token"), header: headerName }).strict();

export const WebhookVerifySchema = z.discriminatedUnion("type", [SignatureSchema, TokenSchema]);
export type WebhookVerify = z.output<typeof WebhookVerifySchema>;

export const ApiWebhookSchema = z
  .object({
    bindingName: BindingNameSchema,
    method: ScheduleMethodNameSchema,
    verify: WebhookVerifySchema,
    /** `null` until an owner enters it. */
    secret: SecretValueSchema.nullable().default(null),
  })
  .strict();
export type ApiWebhook = z.output<typeof ApiWebhookSchema>;

/** Where a service posts API `apiId`'s webhook. */
export function webhookPath(orgId: string, siteId: string, apiId: string): string {
  return `/webhooks/${[orgId, siteId, apiId].map(encodeURIComponent).join("/")}`;
}

/** What the method is called with (`FlamingoWebhookEvent`). */
export interface WebhookEvent {
  api: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  body: string;
  receivedAt: string;
}
