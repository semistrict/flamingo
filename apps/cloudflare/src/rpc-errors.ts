import type { RpcSessionOptions } from "capnweb";
import { ERROR_CODES, FlamingoError, parseErrorEnvelope, toFlamingoError, type ErrorCode } from "@flamingo/protocol";

/**
 * `err` as it leaves for an RPC caller: its canonical error envelope serialized into
 * `Error.message`, the one part of an error both Cap'n Web and Workers RPC carry intact
 * (`toFlamingoError` turns it back into the same `FlamingoError` on the other side).
 */
export function wireError(err: unknown): Error {
  return new Error(JSON.stringify(toFlamingoError(err).toEnvelope()));
}

/** Run `fn` for an RPC caller: a failure leaves as its canonical error envelope ({@link wireError}). */
export async function rpcGuard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw wireError(err);
  }
}

/**
 * Options for every Cap'n Web session Flamingo serves: whatever error it sends leaves as a
 * canonical envelope. Flamingo's own capabilities already throw envelopes ({@link rpcGuard}); the
 * rest come from stored bindings, through the stubs a binding hands out (`env.NAME` and the objects
 * it returns): a Flamingo error a binding let through keeps its code (Workers RPC carries `code`,
 * `details` and `hint`), and the binding's own refusals (`throw new Error("already voted")`)
 * become `CODE_ERROR` with their message unchanged, as in `code_execute`.
 */
export const RPC_SESSION_OPTIONS = {
  onSendError(error: Error): Error | void {
    if (parseEnvelopeMessage(error.message)) return;
    const { code, details, hint } = error as Error & { code?: unknown; details?: unknown; hint?: unknown };
    return wireError(
      isErrorCode(code)
        ? new FlamingoError(code, error.message, {
            ...(details && typeof details === "object" ? { details: details as Record<string, unknown> } : {}),
            ...(typeof hint === "string" ? { hint } : {}),
          })
        : new FlamingoError("CODE_ERROR", error.message),
    );
  },
} satisfies RpcSessionOptions;

function isErrorCode(code: unknown): code is ErrorCode {
  return typeof code === "string" && (ERROR_CODES as readonly string[]).includes(code);
}

function parseEnvelopeMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    return parseErrorEnvelope(JSON.parse(trimmed)) !== null;
  } catch {
    return false;
  }
}
