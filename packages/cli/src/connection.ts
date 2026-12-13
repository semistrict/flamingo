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
import pkg from "../package.json" with { type: "json" };

type Tool = Pick<FlamingoCommand, "name" | "requiredScopes">;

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

/** The server rejected the credential (HTTP 401): say how to get a valid one. */
function asAuthError(err: unknown): unknown {
  const rejected =
    err instanceof UnauthorizedError ||
    (err instanceof SdkHttpError && err.code === SdkErrorCode.ClientHttpAuthentication);
  if (!rejected) return err;
  return new FlamingoError("UNAUTHENTICATED", "The server rejected this credential.", {
    hint: "Run 'npx @semistrict/flamingo login' (or 'npx @semistrict/flamingo login --temporary' for an instant temporary workspace), or pass a valid OAuth access token with --token / FLAMINGO_TOKEN (API keys are not accepted).",
  });
}

/** Connect an MCP client over `transport` to a Flamingo MCP server. */
export async function connectFlamingo(
  transport: Transport,
  opts?: { clientName?: string },
): Promise<FlamingoConnection> {
  const client = new Client({
    name: opts?.clientName?.trim() || "flamingo-cli",
    version: pkg.version,
  });
  await client.connect(transport).catch((err: unknown) => {
    throw asAuthError(err);
  });

  /** Tools the server hides from this credential are not found: say which scopes they need. */
  const hiddenToolError = async (command: Tool, err: unknown): Promise<unknown> => {
    if (!(err instanceof ProtocolError)) return err;
    const { name } = command;
    const listed = await client.listTools().then(
      (res) => res.tools.some((tool) => tool.name === name),
      () => true,
    );
    if (listed) return err;
    return new FlamingoError("FORBIDDEN_SCOPE", `This credential cannot run '${name}'.`, {
      details: { requiredScopes: command.requiredScopes },
      hint: command.requiredScopes.includes("connections:manage") ? "Run flamingo login --connections with your own account." : `Sign in with a credential granted ${describeScopes(command.requiredScopes)} (npx @semistrict/flamingo login).`,
    });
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
      throw await hiddenToolError(command, asAuthError(err));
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
        throw new FlamingoError("INVALID_QUERY", `Invalid input for ${name}:\n${z.prettifyError(parsed.error)}`, {
          hint: `See 'npx @semistrict/flamingo ${name.replace("_", " ")} --help'.`,
        });
      }

      return await callDiscovered(command, input as Record<string, unknown>) as CommandOutput<typeof name>;
    },
    callDiscovered,
    close: () => client.close(),
  };
}
