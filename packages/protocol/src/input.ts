import type { z } from "zod";
import { FlamingoError } from "./errors.ts";

/**
 * `value` parsed by `schema`, or an `INVALID_QUERY` naming `what` was called and the first issue
 * (all of them in `details.issues`). For arguments that arrive unchecked: over RPC, or from code.
 */
export function parseInput<T extends z.ZodType>(schema: T, value: unknown, what: string): z.output<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new FlamingoError(
    "INVALID_QUERY",
    `Invalid arguments to ${what}${issue ? `: ${issue.path.join(".") || "(root)"}: ${issue.message}` : ""}.`,
    { details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) } },
  );
}
