import type { GitRefRefusal } from "@flamingo/core/git";
import { ERROR_META, FlamingoError, formatSiteError, toFlamingoError } from "@flamingo/protocol";
import { SiteAppError } from "./branch-sites.ts";

/** Lines shown to whoever pushes: more errors than anyone fixes at once. */
const MAX_LINES = 50;

/** Why a commit cannot be deployed, by everything that is wrong with it; the first problem speaks for all. */
export class CommitRefused extends FlamingoError {
  readonly problems: readonly FlamingoError[];

  constructor(problems: readonly FlamingoError[]) {
    const [{ code, message, hint }] = problems as [FlamingoError];
    super(code, message, { details: Object.assign({}, ...problems.map(({ details }) => details)), hint });
    this.problems = problems;
  }
}

/** The results of checks that ran side by side, or all that they found wrong. */
export async function allChecks<const T extends readonly unknown[]>(checks: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const settled = await Promise.allSettled(checks);
  const problems = settled.flatMap((result) => (result.status === "rejected" ? [toFlamingoError(result.reason)] : []));
  if (problems.length === 1) throw problems[0];
  if (problems.length > 1) throw new CommitRefused(problems);
  return settled.map((result) => (result as PromiseFulfilledResult<unknown>).value) as never;
}

/** `err` as Git tells it to whoever pushes. */
export function refusalOf(err: unknown): GitRefRefusal {
  const error = toFlamingoError(err);
  const lines = error instanceof CommitRefused ? error.problems.flatMap(linesOf) : linesOf(error);
  if (lines.length > MAX_LINES) lines.splice(MAX_LINES, Infinity, `… and ${lines.length - MAX_LINES} more errors.`);
  return { reason: error.message, lines };
}

function linesOf(error: FlamingoError): string[] {
  if (error instanceof SiteAppError) return error.errors.map(formatSiteError);
  // A code's usual hint is for callers of the API, and says nothing about this push.
  return error.hint === ERROR_META[error.code].defaultHint ? [error.message] : [`${error.message} ${error.hint}`];
}
