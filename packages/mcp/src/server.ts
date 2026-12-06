import { McpServer } from "@modelcontextprotocol/server";
import { SITE_PREVIEW_GUIDE, SITE_THEME_GUIDE, toFlamingoError, type AuthContext } from "@flamingo/protocol";
import {
  FLAMINGO_COMMANDS,
  isCommandPermitted,
  type FlamingoBackend,
  type FlamingoCommand,
} from "@flamingo/commands";

export interface CreateFlamingoMcpOptions {
  backend: FlamingoBackend;
  auth: AuthContext;
  /** Meters each tool call (before it runs). */
  recordToolCall?: (auth: AuthContext, toolName: string, databaseId?: string) => Promise<void>;
}

/** A tool result's text: the command's JSON output, or the canonical error envelope. */
function textResult(payload: unknown, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

/**
 * The `/mcp` entrypoint to Flamingo's commands: one tool per command the caller's scopes
 * permit (progressive disclosure), each running the command against `backend` as `auth`.
 */
export function createFlamingoMcpServer({ backend, auth, recordToolCall }: CreateFlamingoMcpOptions): McpServer {
  const server = new McpServer(
    { name: "flamingo", version: "0.1.0" },
    { instructions: `${SITE_THEME_GUIDE}\n\n${SITE_PREVIEW_GUIDE}` },
  );

  const register = (command: FlamingoCommand) => {
    server.registerTool(
      command.name,
      {
        title: command.title,
        description: command.description,
        inputSchema: command.input,
        annotations: command.annotations,
      },
      async (input) => {
        try {
          const databaseId = typeof input.databaseId === "string" ? input.databaseId : undefined;
          await recordToolCall?.(auth, command.name, databaseId);
          const output = await command.run(backend, auth, input);
          return command.formatResult ? { content: command.formatResult(output) } : textResult(output);
        } catch (err) {
          return textResult(toFlamingoError(err).toEnvelope(), true);
        }
      },
    );
  };

  for (const command of FLAMINGO_COMMANDS) {
    if (isCommandPermitted(auth, command)) register(command);
  }
  return server;
}
