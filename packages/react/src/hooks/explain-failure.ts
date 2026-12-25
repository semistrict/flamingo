import { FlamingoError, toFlamingoError } from "@flamingo/client";
import type { EnvSource } from "../app/env-source.ts";

/** What to tell the viewer of something that threw `cause`. A bug also goes to the console, for the page's author. */
export async function explainFailure(cause: unknown, env: EnvSource): Promise<FlamingoError> {
  const error = toFlamingoError(cause);
  if (error.code !== "INTERNAL_ERROR") return error;
  if (await env.check()) return new FlamingoError("INTERNAL_ERROR", "The connection to Flamingo was lost. Try again.", { cause, retryable: true });
  if (!isRefusal(cause)) console.error(cause);
  return error;
}

/**
 * A binding refuses with `throw new Error("Only a lead may close it")`, which is for the viewer alone.
 * Any other kind, such as a TypeError, is a bug, whose stack its author needs.
 */
function isRefusal(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "Error";
}
