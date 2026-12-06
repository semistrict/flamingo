import { parseErrorEnvelope } from "@flamingo/protocol";

/** What the console shows for a failed `/api/console/*` (or `/auth/*`) call. */
export interface ConsoleApiError {
  code: string | null;
  message: string;
  hint: string | null;
}

/**
 * A failed response's JSON body as the canonical error envelope. Bodies that only resemble it
 * (`{ error: { message } }`, e.g. from the Bouncer SDK's `/auth/*` handlers) keep their message;
 * anything else becomes a generic HTTP failure.
 */
export function consoleApiError(data: unknown, status: number): ConsoleApiError {
  const body = parseErrorEnvelope(data);
  if (body) return { code: body.code, message: body.message, hint: body.hint || null };
  const loose = data && typeof data === "object" ? (data as { error?: { message?: unknown; hint?: unknown } }).error : undefined;
  if (loose && typeof loose.message === "string" && loose.message) {
    return { code: null, message: loose.message, hint: typeof loose.hint === "string" && loose.hint ? loose.hint : null };
  }
  return { code: null, message: `Request failed (HTTP ${status})`, hint: null };
}

/** A failed response as one line: the message, then the hint in parentheses. */
export function formatApiError(data: unknown, status: number): string {
  const { message, hint } = consoleApiError(data, status);
  return hint ? `${message} (${hint})` : message;
}
