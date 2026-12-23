import { McpServer, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import {
  PROJECT_SYNC_GUIDE,
  SITE_PREVIEW_GUIDE,
  SITE_THEME_GUIDE,
  toFlamingoError,
  type AuthContext,
} from "@flamingo/protocol";
import {
  FLAMINGO_COMMANDS,
  isCommandPermitted,
  isCommandSupported,
  runCommand,
  type FlamingoBackend,
  type FlamingoCommand,
} from "@flamingo/commands";

export interface CreateFlamingoMcpOptions {
  backend: FlamingoBackend;
  auth: AuthContext;
  siteAuth?(siteId: string): Promise<AuthContext>;
  /**
   * Meters each tool call, exactly once, whatever its outcome (every `/mcp` invocation counts):
   * with its `siteId` once its arguments are valid (before the command runs), without one when
   * it is refused earlier (the caller's role, or invalid arguments, which name no site to trust).
   */
  recordToolCall?: (auth: AuthContext, toolName: string, siteId?: string) => Promise<void>;
}

/** A tool result's text: the command's JSON output, or the canonical error envelope. */
function textResult(payload: unknown, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

/**
 * A command's input schema as the tool lists it, accepting any arguments as they are: the tool
 * runs the command through `runCommand`, which checks that the caller may run it before it
 * validates the arguments (and reports invalid ones as the canonical error envelope).
 */
function listedInputSchema(input: FlamingoCommand["input"]): StandardSchemaWithJSON {
  return {
    "~standard": {
      version: 1,
      vendor: "flamingo",
      validate: (value: unknown) => ({ value }),
      jsonSchema: input["~standard"].jsonSchema,
    },
  };
}

/**
 * The `/mcp` entrypoint to Flamingo's commands: one tool per command this server can run and the
 * caller's scopes permit (progressive disclosure), each running the command against `backend` as `auth`.
 */
export function createFlamingoMcpServer({ backend, auth, siteAuth, recordToolCall }: CreateFlamingoMcpOptions): McpServer {
  const guides = [PROJECT_SYNC_GUIDE, SITE_THEME_GUIDE, ...(backend.features.has("browser") ? [SITE_PREVIEW_GUIDE] : [])];
  const server = new McpServer({ name: "flamingo", version: "0.1.0" }, { instructions: guides.join("\n\n") });

  const register = (command: FlamingoCommand) => {
    server.registerTool(
      command.name,
      {
        title: command.title,
        description: command.description,
        inputSchema: listedInputSchema(command.input),
        annotations: command.annotations,
      },
      async (rawInput: unknown) => {
        let metered = false;
        const meter = async (siteId?: string, caller = auth) => {
          metered = true;
          await recordToolCall?.(caller, command.name, siteId);
        };
        try {
          const output = await runCommand(command, backend, auth, rawInput, {
            siteAuth,
            onValidated: (input, caller) => meter(typeof input.siteId === "string" ? input.siteId : undefined, caller),
          });
          return command.formatResult ? { content: command.formatResult(output) } : textResult(output);
        } catch (err) {
          if (!metered) await meter().catch(() => {});
          return textResult(toFlamingoError(err).toEnvelope(), true);
        }
      },
    );
  };

  for (const command of FLAMINGO_COMMANDS) {
    if (isCommandSupported(backend.features, command) && isCommandPermitted(auth, command)) register(command);
  }
  return server;
}
