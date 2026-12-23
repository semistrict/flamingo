import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { obj, str, unknown } from "@earendil-works/pi-schema";

export interface FlamingoMcpToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface PiFlamingoAgent {
  harness: Harness;
  submitTurn(prompt: string, responses: FauxResponseStep[]): Promise<{
    status: string;
    toolOutputs: Array<{ tool: string; result: unknown }>;
  }>;
  close(): Promise<void>;
}

/**
 * Call Flamingo's live OAuth 2.1 Streamable HTTP `/mcp` endpoint (JSON-RPC 2.0 `tools/call`).
 */
export async function callFlamingoMcpTool(
  baseUrl: string,
  oauthToken: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${oauthToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  if (!res.ok) {
    throw new Error(`MCP HTTP ${res.status}: ${await res.text()}`);
  }
  const raw = await res.text();
  // Streamable HTTP may reply as SSE (`data: {...}`) or plain JSON
  let rpcPayload: {
    result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
    error?: { message: string };
  };
  const dataLines = raw
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  if (dataLines.length > 0) {
    rpcPayload = JSON.parse(dataLines[dataLines.length - 1]!) as typeof rpcPayload;
  } else {
    rpcPayload = JSON.parse(raw) as typeof rpcPayload;
  }
  if (rpcPayload.error) {
    throw new Error(`MCP JSON-RPC error: ${rpcPayload.error.message}`);
  }
  const text = rpcPayload.result?.content?.[0]?.text ?? "{}";
  const parsed = JSON.parse(text) as unknown;
  if (rpcPayload.result?.isError) {
    throw new Error(`MCP tool '${toolName}' failed: ${text}`);
  }
  return parsed;
}

/**
 * Create a real `@earendil-works/pi-durable` durable agent Harness equipped with the
 * `flamingo_mcp` tool targeting a live Flamingo OAuth 2.1 `/mcp` server.
 */
export async function createPiFlamingoAgent(options: {
  baseUrl: string;
  oauthToken: string;
}): Promise<PiFlamingoAgent> {
  const faux = fauxProvider({ provider: "faux-flamingo" });
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();

  const recordedOutputs: Array<{ tool: string; result: unknown }> = [];

  const flamingoMcpTool = defineTool({
    name: "flamingo_mcp",
    description: "Invoke a Flamingo MCP tool over OAuth 2.1 Streamable HTTP.",
    parameters: obj({
      tool: str(),
      arguments: unknown(),
    }),
    async execute(args) {
      const toolArgs =
        args.arguments && typeof args.arguments === "object"
          ? (args.arguments as Record<string, unknown>)
          : {};
      // Recorded in the order the agent called: a turn's tools run in parallel, and end in any order.
      const recorded: { tool: string; result: unknown } = { tool: args.tool, result: undefined };
      recordedOutputs.push(recorded);
      recorded.result = await callFlamingoMcpTool(
        options.baseUrl,
        options.oauthToken,
        args.tool,
        toolArgs,
      );
      return {
        output: [{ type: "text", text: JSON.stringify(recorded.result) }],
        details: { tool: args.tool },
      };
    },
  });

  const flamingoExtension = defineExtension({
    name: "flamingo",
    tools: [flamingoMcpTool],
  });

  const registry = createRegistry();
  registry.install(flamingoExtension);

  const storage = new MemoryStorage();
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
    },
    BACKGROUND_CONTEXT,
  );

  const conversation = await harness.root(BACKGROUND_CONTEXT, {
    agent: {
      model: { provider: model.provider, modelId: model.id },
      extensions: [flamingoExtension],
    },
  });

  return {
    harness,
    async submitTurn(prompt: string, responses: FauxResponseStep[]) {
      const startIdx = recordedOutputs.length;
      faux.setResponses(responses);
      const submission = await conversation.submit(
        { type: "input", content: prompt },
        BACKGROUND_CONTEXT,
      );
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      await harness.waitForIdle(BACKGROUND_CONTEXT);
      return {
        status: settled.status,
        toolOutputs: recordedOutputs.slice(startIdx),
      };
    },
    async close() {
      await harness.close(BACKGROUND_CONTEXT);
    },
  };
}

export { fauxAssistantMessage, fauxToolCall };
