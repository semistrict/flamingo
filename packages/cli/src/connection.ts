import {
  Client,
  ProtocolError,
  SdkErrorCode,
  SdkHttpError,
  UnauthorizedError,
  type Transport,
} from "@modelcontextprotocol/client";
import { z } from "zod";
import {
  findCommand,
  type CommandInput,
  type CommandOutput,
  type FlamingoCommandName,
  type FlamingoCommand,
  type ScopeRequirement,
} from "@flamingo/commands";
import { FlamingoError, MAX_VIEW_EVAL_TIMEOUT_MS, parseErrorEnvelope } from "@flamingo/protocol";
import { loginServerFlag, signInHint } from "./auth/sign-in-hint.ts";
import type { CommandDescriptorInspection } from "./commands/discovery.ts";
import pkg from "../package.json" with { type: "json" };

type Tool = Pick<FlamingoCommand, "name" | "requiredScopes">;

export interface ConnectFlamingoOptions {
  clientName?: string;
  serverUrl?: string;
  inspectCommand?: (name: string) => Promise<CommandDescriptorInspection>;
  helpCommandFor?: (toolName: string, input: Record<string, unknown>) => string;
}

/** Runs Flamingo commands on a server, as the MCP tools of the same name. */
export interface FlamingoConnection {
  call<TName extends FlamingoCommandName>(name: TName, input: CommandInput<TName>): Promise<CommandOutput<TName>>;
  /** The deployed server validates these inputs, which can be newer than our bundled schemas. */
  callDiscovered(command: Tool, input: Record<string, unknown>): Promise<unknown>;
  /** Whether the server has answered a call. */
  readonly answered: boolean;
  close(): Promise<void>;
}

function describeScopes(requirements: readonly ScopeRequirement[]): string {
  return requirements.map((req) => (typeof req === "string" ? req : req.join(" or "))).join(" and ");
}

/** The text of a tool result (Flamingo tools answer with a JSON text block, optionally followed by an image block). */
function resultText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const block = content.find(
    (item): item is { type: "text"; text: string } =>
      item !== null && typeof item === "object" && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string",
  );
  return block?.text ?? "";
}

interface ImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

function isImageBlock(item: unknown): item is ImageBlock {
  if (item === null || typeof item !== "object") return false;
  const { type, data, mimeType } = item as Partial<ImageBlock>;
  return type === "image" && typeof data === "string" && typeof mimeType === "string";
}

/** Put the screenshots of a `site_preview` result back where its command has them: the final one, then each step's. */
function withImages(payload: unknown, content: unknown): unknown {
  const [final, ...ofSteps] = Array.isArray(content) ? content.filter(isImageBlock) : [];
  if (!final || payload === null || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const { steps } = payload as { steps?: unknown };
  return {
    ...payload,
    screenshotBase64: final.data,
    mimeType: final.mimeType,
    ...(Array.isArray(steps) && steps.length === ofSteps.length
      ? { steps: steps.map((step: object, index) => ({ ...step, screenshotBase64: ofSteps[index]!.data })) }
      : {}),
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function unauthenticatedError(serverUrl?: string): FlamingoError {
  return new FlamingoError("UNAUTHENTICATED", "The server rejected this credential.", {
    hint: `${signInHint(serverUrl)}, or pass a valid OAuth access token with --token / FLAMINGO_TOKEN (API keys are not accepted).`,
  });
}

/**
 * What an HTTP error from the server means: how to get a valid credential when it rejected this one
 * (401), or the server's own words.
 */
function asServerError(err: unknown, serverUrl?: string): unknown {
  const rejected =
    err instanceof UnauthorizedError ||
    (err instanceof SdkHttpError && err.code === SdkErrorCode.ClientHttpAuthentication);
  if (rejected) return unauthenticatedError(serverUrl);
  const body = err instanceof SdkHttpError ? parseErrorEnvelope(parseJson(String(err.data.text))) : null;
  return body ? FlamingoError.fromBody(body) : err;
}

/** Walk every page of MCP `listTools()` before concluding a tool is absent. Returns `undefined` if `listTools()` fails. */
async function isToolListed(client: Client, name: string): Promise<boolean | undefined> {
  try {
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    for (;;) {
      const res = await client.listTools(cursor ? { cursor } : undefined);
      if (res.tools.some((tool) => tool.name === name)) return true;
      const next = res.nextCursor;
      if (!next || seenCursors.has(next)) return false;
      seenCursors.add(next);
      cursor = next;
    }
  } catch {
    return undefined;
  }
}

function forbiddenScopeError(
  name: string,
  requiredScopes: readonly ScopeRequirement[],
  serverUrl?: string,
): FlamingoError {
  const serverFlag = loginServerFlag(serverUrl);
  return new FlamingoError("FORBIDDEN_SCOPE", `This credential cannot run '${name}'.`, {
    details: { requiredScopes },
    hint: requiredScopes.includes("connections:manage")
      ? `Run flamingo login --connections${serverFlag} with your own account.`
      : `Sign in with a credential granted ${describeScopes(requiredScopes)} (npx @semistrict/flamingo login${serverFlag}).`,
  });
}

function unavailableCommandError(
  name: string,
  serverUrl: string | undefined,
  reason: "not_found" | "contradictory" | "unavailable",
): FlamingoError {
  const origin = serverUrl && URL.canParse(serverUrl) ? new URL(serverUrl).origin : undefined;
  const server = origin === "null" ? undefined : origin;
  const serverText = server ? ` on ${server}` : "";
  const versionText = `Flamingo CLI ${pkg.version}`;
  const details: Record<string, unknown> = {
    command: name,
    cliVersion: pkg.version,
    ...(server ? { server } : {}),
    reason,
  };
  if (reason === "not_found") {
    return new FlamingoError("NOT_FOUND", `Command '${name}' is not available${serverText} (${versionText}).`, {
      details,
      hint: "Your installed CLI and selected server may be out of sync (this command may have been renamed, removed, or not yet deployed). Update the CLI with 'npx @semistrict/flamingo@latest' or check '--server'.",
    });
  }
  if (reason === "contradictory") {
    return new FlamingoError(
      "NOT_FOUND",
      `Command '${name}' is permitted${serverText} but missing from its MCP tool list (${versionText}).`,
      {
        details,
        hint: "The server's command catalog and MCP endpoint appear out of sync with this CLI version. Update the CLI with 'npx @semistrict/flamingo@latest' or check '--server'.",
      },
    );
  }
  return new FlamingoError(
    "NOT_FOUND",
    `Command '${name}' is not exposed by the MCP server${serverText} (${versionText}).`,
    {
      details,
      hint: "Your installed CLI and selected server may be out of sync, or this server could not confirm permissions for the command. Update the CLI with 'npx @semistrict/flamingo@latest' or check '--server'.",
    },
  );
}

/** Connect an MCP client over `transport` to a Flamingo MCP server. */
export async function connectFlamingo(
  transport: Transport,
  opts?: ConnectFlamingoOptions,
): Promise<FlamingoConnection> {
  const client = new Client({
    name: opts?.clientName?.trim() || "flamingo-cli",
    version: pkg.version,
  });
  await client.connect(transport).catch((err: unknown) => {
    throw asServerError(err, opts?.serverUrl);
  });
  let answered = false;

  /**
   * When a tool call fails with a protocol error, check whether the tool is absent from
   * paginated `listTools()`. Emit `FORBIDDEN_SCOPE` ONLY with positive server evidence that
   * the command exists and is not permitted for the caller's scopes; otherwise report a
   * clear CLI/server mismatch instead of blaming the caller's token.
   */
  const hiddenToolError = async (command: Tool, err: unknown): Promise<unknown> => {
    if (!(err instanceof ProtocolError)) return err;
    const { name } = command;
    const listed = await isToolListed(client, name);
    if (listed !== false) return err;

    const inspection: CommandDescriptorInspection = opts?.inspectCommand
      ? await opts.inspectCommand(name).catch(() => ({ status: "unavailable" as const }))
      : { status: "unavailable" };

    switch (inspection.status) {
      case "unauthenticated":
        return unauthenticatedError(opts?.serverUrl);
      case "forbidden":
        return forbiddenScopeError(name, inspection.requiredScopes, opts?.serverUrl);
      case "unsupported":
        return inspection.error;
      case "not_found":
        return unavailableCommandError(name, opts?.serverUrl, "not_found");
      case "permitted":
        return unavailableCommandError(name, opts?.serverUrl, "contradictory");
      case "unavailable":
        return unavailableCommandError(name, opts?.serverUrl, "unavailable");
    }
  };

  const callDiscovered = async (command: Tool, input: Record<string, unknown>) => {
    const { name } = command;
    let result: Awaited<ReturnType<Client["callTool"]>>;
    try {
      // The transport must outlive the page deadline plus the socket round trip.
      result = await client.callTool(
        { name, arguments: input },
        name === "view_eval" ? { timeout: MAX_VIEW_EVAL_TIMEOUT_MS + 10_000 } : undefined,
      );
    } catch (err) {
      throw await hiddenToolError(command, asServerError(err, opts?.serverUrl));
    }
    answered = true;
    const text = resultText(result.content);
    const payload = parseJson(text);
    if (result.isError) {
      const body = parseErrorEnvelope(payload);
      throw body ? FlamingoError.fromBody(body) : new FlamingoError("INTERNAL_ERROR", text || `${name} failed.`);
    }
    return withImages(payload, result.content);
  };

  return {
    get answered() {
      return answered;
    },
    async call(name, input) {
      const command = findCommand(name);
      if (!command) throw new FlamingoError("NOT_FOUND", `Unknown command '${name}'.`);
      // Validate here for precise local errors; the server validates again.
      const parsed = command.input.safeParse(input);
      if (!parsed.success) {
        const resolveHelp = opts?.helpCommandFor ?? ((toolName: string) => toolName.replaceAll("_", " "));
        const cliCmd = resolveHelp(name, input as Record<string, unknown>);
        const hint = cliCmd.startsWith("schema ")
          ? `See 'npx @semistrict/flamingo ${cliCmd}'.`
          : `See 'npx @semistrict/flamingo ${cliCmd} --help'.`;
        throw new FlamingoError("INVALID_QUERY", `Invalid input for ${name}:\n${z.prettifyError(parsed.error)}`, {
          hint,
        });
      }

      return await callDiscovered(command, input as Record<string, unknown>) as CommandOutput<typeof name>;
    },
    callDiscovered,
    close: () => client.close(),
  };
}
