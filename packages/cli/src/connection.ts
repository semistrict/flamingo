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

/** First binary image content block in a tool result, if any (e.g. `pages_preview`). */
function resultImage(content: unknown): { data: string; mimeType: string } | null {
  if (!Array.isArray(content)) return null;
  const block = content.find(
    (item): item is { type: "image"; data: string; mimeType: string } =>
      item !== null &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === "image" &&
      typeof (item as { data?: unknown }).data === "string" &&
      typeof (item as { mimeType?: unknown }).mimeType === "string",
  );
  return block ? { data: block.data, mimeType: block.mimeType } : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function loginServerFlag(serverUrl: string | undefined): string {
  const origin = serverUrl && URL.canParse(serverUrl) ? new URL(serverUrl).origin : undefined;
  return origin && origin !== "null" ? ` --server ${origin}` : " --server <url>";
}

function unauthenticatedError(serverUrl?: string): FlamingoError {
  const serverFlag = loginServerFlag(serverUrl);
  return new FlamingoError("UNAUTHENTICATED", "The server rejected this credential.", {
    hint: `Run 'npx @semistrict/flamingo login${serverFlag}' (or 'npx @semistrict/flamingo login --temporary${serverFlag}' for an instant temporary workspace), or pass a valid OAuth access token with --token / FLAMINGO_TOKEN (API keys are not accepted).`,
  });
}

/** The server rejected the credential (HTTP 401): say how to get a valid one. */
function asAuthError(err: unknown, serverUrl?: string): unknown {
  const rejected =
    err instanceof UnauthorizedError ||
    (err instanceof SdkHttpError && err.code === SdkErrorCode.ClientHttpAuthentication);
  if (!rejected) return err;
  return unauthenticatedError(serverUrl);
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
    throw asAuthError(err, opts?.serverUrl);
  });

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
      throw await hiddenToolError(command, asAuthError(err, opts?.serverUrl));
    }
    const text = resultText(result.content);
    const payload = parseJson(text);
    if (result.isError) {
      const body = parseErrorEnvelope(payload);
      throw body ? FlamingoError.fromBody(body) : new FlamingoError("INTERNAL_ERROR", text || `${name} failed.`);
    }
    const image = resultImage(result.content);
    if (image && payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
      return { ...payload, screenshotBase64: image.data, mimeType: image.mimeType };
    }
    return payload;
  };

  return {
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
