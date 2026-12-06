import { createMcpHandler } from "agents/mcp/server";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { createId, doNames, FlamingoError, type AuthContext } from "@flamingo/protocol";
import type { Env } from "./env.ts";
import { resolveAuthContext } from "./auth.ts";
import { buildFlamingoBackend } from "./backend.ts";

/** Meters one `/mcp` tool call (`mcp.tool_call`). */
async function recordToolCall(env: Env, auth: AuthContext, databaseId?: string): Promise<void> {
  await env.ORG_DO.getByName(doNames.org(auth.tenantId)).ingestUsageBatch([
    {
      eventId: createId("event"),
      tenantId: auth.tenantId,
      databaseId: databaseId ?? null,
      principalId: auth.uid,
      sessionId: auth.session?.id ?? null,
      metric: "mcp.tool_call",
      units: 1,
      ts: Date.now(),
    },
  ]);
}

/**
 * Handle `/mcp` over Streamable HTTP using Cloudflare `createMcpHandler` + MCP SDK v2.
 * Enforces OAuth 2.1 bearer tokens ONLY (rejects API keys and anonymous callers).
 */
export async function handleMcpRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const authHeader = request.headers.get("Authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
  const sessionId = request.headers.get("X-Flamingo-Session") ?? undefined;
  const resourceMetadataUrl = `${url.origin}/.well-known/oauth-protected-resource/mcp`;

  let auth: AuthContext;
  try {
    auth = await resolveAuthContext(env, {
      token,
      origin: url.origin,
      resource: `${url.origin}/mcp`,
      sessionId,
      requireOAuthOnly: true,
    });
  } catch (err) {
    const flg = err instanceof FlamingoError ? err : new FlamingoError("UNAUTHENTICATED", String(err));
    return Response.json(flg.toEnvelope(), {
      status: flg.status,
      headers: {
        "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"`,
      },
    });
  }

  const backend = buildFlamingoBackend(env, url.origin);
  const handler = createMcpHandler(
    () =>
      createFlamingoMcpServer({
        backend,
        auth,
        recordToolCall: (caller, _toolName, databaseId) => recordToolCall(env, caller, databaseId),
      }),
    { route: "/mcp" },
  );
  return handler(request, env, ctx);
}
