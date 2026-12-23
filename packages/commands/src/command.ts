import type { z } from "zod";
import { FlamingoError, hasScope, type AuthContext } from "@flamingo/protocol";
import type { FlamingoBackend } from "./backend.ts";
import { missingFeatureError, type ServerFeature } from "./server-features.ts";
import { withSiteIds } from "./site-reference.ts";

/** A scope a command needs: one scope, or any one of several. */
export type ScopeRequirement = string | readonly string[];

/** Behavior hints shown to callers (MCP tool annotations). */
export interface CommandAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint?: boolean;
}

/** One MCP content block returned by a command (text JSON or binary image). */
export type CommandContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/**
 * One Flamingo operation, defined once and exposed by every entrypoint: an MCP tool on `/mcp`
 * and a `flamingo <group> <action>` subcommand of the CLI (which calls that tool).
 */
export interface FlamingoCommand<
  TName extends string = string,
  TInput extends z.ZodObject = z.ZodObject,
  TOutput = unknown,
> {
  /** `snake_case`; the CLI splits it at the first `_` into `<group> <action>`. */
  name: TName;
  title: string;
  description: string;
  /** Every requirement must hold; connection management requires an explicit scope. */
  requiredScopes: readonly ScopeRequirement[];
  /** What the server must have to run it. A server without it does not offer the command. */
  needs?: ServerFeature;
  /**
   * Checks of the caller beyond its coarse `requiredScopes` (e.g. an organization role or a
   * per-action scope on a multi-action command) before the input is validated, so a caller who
   * may not run the command learns that first, whatever it sent.
   */
  authorize?(backend: FlamingoBackend, auth: AuthContext, rawInput: unknown): Promise<void>;
  input: TInput;
  annotations: CommandAnnotations;
  run(backend: FlamingoBackend, auth: AuthContext, input: z.output<TInput>): Promise<TOutput>;
  /** Optional custom MCP content blocks (default: one JSON text block). */
  formatResult?(output: TOutput): CommandContentBlock[];
}

export function defineCommand<const TName extends string, TInput extends z.ZodObject, TOutput>(
  command: FlamingoCommand<TName, TInput, TOutput>,
): FlamingoCommand<TName, TInput, TOutput> {
  return command;
}

export { hasScope };

/** Whether the caller's scopes let it run `command` (its roles are checked when it runs). */
export function isCommandPermitted(
  auth: Pick<AuthContext, "scopes">,
  command: Pick<FlamingoCommand, "requiredScopes">,
): boolean {
  return command.requiredScopes.every((req) =>
    typeof req === "string" ? hasScope(auth, req) : req.some((scope) => hasScope(auth, scope)),
  );
}

/** Whether a server with `features` can run `command`. */
export function isCommandSupported(features: ReadonlySet<ServerFeature>, command: Pick<FlamingoCommand, "needs">): boolean {
  return !command.needs || features.has(command.needs);
}

/** Refuse a command the server cannot run, whoever asks. */
export function assertCommandSupported(
  features: ReadonlySet<ServerFeature>,
  command: Pick<FlamingoCommand, "name" | "needs">,
): void {
  if (command.needs && !features.has(command.needs)) throw missingFeatureError(command.needs, command.name);
}

/** Throw `FORBIDDEN_SCOPE` unless `auth` holds every scope requirement. */
export function assertScopes(
  auth: Pick<AuthContext, "scopes">,
  commandName: string,
  requiredScopes: readonly ScopeRequirement[],
): void {
  if (!isCommandPermitted(auth, { requiredScopes })) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `This credential may not run ${commandName}.`, {
      details: { command: commandName, requiredScopes },
    });
  }
}

/**
 * Run `command` from untrusted JSON, the way every entrypoint does: check that the server can run
 * it and the caller's scopes, then its other permissions (`authorize`), validate `rawInput` against
 * the command's input schema, look up the sites it names, then run it. `onValidated` runs just
 * before the command (e.g. to meter the call).
 * Failures are `FlamingoError`s, ready for the canonical error envelope.
 */
export async function runCommand<TName extends string, TInput extends z.ZodObject, TOutput>(
  command: FlamingoCommand<TName, TInput, TOutput>,
  backend: FlamingoBackend,
  auth: AuthContext,
  rawInput: unknown,
  options: {
    siteAuth?(siteId: string): Promise<AuthContext>;
    onValidated?(input: z.output<TInput>, caller: AuthContext): Promise<void>;
  } = {},
): Promise<TOutput> {
  assertCommandSupported(backend.features, command);
  if (!isCommandPermitted(auth, command)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `This credential may not run ${command.name}.`, {
      details: { command: command.name, requiredScopes: command.requiredScopes },
    });
  }
  await command.authorize?.(backend, auth, rawInput);
  const parsed = command.input.safeParse(rawInput ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
    throw new FlamingoError("INVALID_QUERY", `Invalid input for ${command.name}: ${issues.join("; ")}`, {
      details: {
        command: command.name,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: `Fix the fields in details.issues and retry. ${command.name}'s description lists every field it takes.`,
    });
  }
  const input = await withSiteIds(backend, auth, parsed.data);
  const { siteId } = input;
  const caller = typeof siteId === "string" && options.siteAuth ? await options.siteAuth(siteId) : auth;
  await options.onValidated?.(input, caller);
  return command.run(backend, caller, input);
}
