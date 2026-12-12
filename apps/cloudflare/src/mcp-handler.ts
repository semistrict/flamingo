import { createMcpHandler } from "agents/mcp/server";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import {
  createId,
  doNames,
  FlamingoError,
  THREAD_HEADER,
  isGenericAgentDisplayName,
  type AuthContext,
} from "@flamingo/protocol";
import { sha256Hex } from "@flamingo/core";
import type { Env } from "./env.ts";
import { resolveAuthContext, threadAuth } from "./auth.ts";
import { buildFlamingoBackend } from "./backend.ts";

const mcpClientNameCache = new Map<string, string>();
const MAX_MCP_CLIENT_CACHE = 512;

function cacheMcpClientName(key: string, name: string): void {
  if (!key || !name) return;
  if (mcpClientNameCache.size >= MAX_MCP_CLIENT_CACHE) {
    const firstKey = mcpClientNameCache.keys().next().value;
    if (firstKey !== undefined) mcpClientNameCache.delete(firstKey);
  }
  mcpClientNameCache.set(key, name);
}

function inferAgentNameFromUserAgent(ua: string | null): string | null {
  if (!ua) return null;
  const firstToken = ua.trim().split(/\s+/)[0] ?? "";
  const product = firstToken.split("/")[0]?.trim() ?? "";
  if (!product) return null;
  const lower = product.toLowerCase();
  if (
    lower === "mozilla" ||
    lower === "node" ||
    lower === "undici" ||
    lower === "bun" ||
    lower === "deno" ||
    lower === "curl" ||
    lower === "python-httpx" ||
    lower === "python-requests" ||
    lower === "go-http-client" ||
    lower === "axios" ||
    lower === "fetch"
  ) {
    return null;
  }
  return product.slice(0, 64);
}

async function peekMcpInitializeClientName(request: Request): Promise<string | null> {
  if (request.method !== "POST") return null;
  const ct = request.headers.get("Content-Type") ?? "";
  if (!ct.toLowerCase().includes("application/json")) return null;
  try {
    const text = await request.clone().text();
    if (!text.includes("initialize") || !text.includes("clientInfo")) return null;
    const parsed = JSON.parse(text) as unknown;
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const msg of messages) {
      if (msg && typeof msg === "object" && (msg as { method?: unknown }).method === "initialize") {
        const params = (msg as { params?: { clientInfo?: { name?: unknown } } }).params;
        const name = params?.clientInfo?.name;
        if (typeof name === "string" && name.trim()) return name.trim().slice(0, 80);
      }
    }
  } catch {
    // ignore malformed or non-JSON bodies
  }
  return null;
}

/** Meters one `/mcp` tool call (`mcp.tool_call`) and records the calling agent on the target DB. */
async function recordToolCall(env: Env, auth: AuthContext, databaseId?: string): Promise<void> {
  const tasks: Promise<unknown>[] = [
    env.ORG_DO.getByName(doNames.org(auth.orgId)).ingestUsageBatch([
      {
        eventId: createId("event"),
        orgId: auth.orgId,
        databaseId: databaseId ?? null,
        principalId: auth.uid,
        sessionId: auth.session?.id ?? null,
        metric: "mcp.tool_call",
        units: 1,
        ts: Date.now(),
      },
    ]),
  ];
  const effectiveAgentName = auth.actorAgent?.name ?? auth.agent?.name ?? null;
  if (databaseId && (auth.actorAgent || auth.agent) && !isGenericAgentDisplayName(effectiveAgentName)) {
    tasks.push(
      env.DATABASE_DO.getByName(doNames.database(auth.orgId, databaseId))
        .touchAgent(auth)
        .catch(() => {}),
    );
  }
  await Promise.all(tasks);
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
  const mcpSessionId = request.headers.get("Mcp-Session-Id") ?? "";
  const explicitAgentName = request.headers.get("X-Flamingo-Agent-Name")?.trim() || null;
  const initClientName = await peekMcpInitializeClientName(request);
  const tokenCacheKey = token ? `tok:${(await sha256Hex(token)).slice(0, 24)}` : "";
  if (initClientName) {
    if (mcpSessionId) cacheMcpClientName(`ses:${mcpSessionId}`, initClientName);
    if (tokenCacheKey) {
      if (isGenericAgentDisplayName(initClientName)) mcpClientNameCache.delete(tokenCacheKey);
      else cacheMcpClientName(tokenCacheKey, initClientName);
    }
  }
  const cachedClientName =
    (mcpSessionId ? mcpClientNameCache.get(`ses:${mcpSessionId}`) : undefined) ??
    (tokenCacheKey ? mcpClientNameCache.get(tokenCacheKey) : undefined) ??
    null;
  const hintedName =
    explicitAgentName ??
    initClientName ??
    cachedClientName ??
    inferAgentNameFromUserAgent(request.headers.get("User-Agent")) ??
    "mcp-client";
  const resourceMetadataUrl = `${url.origin}/.well-known/oauth-protected-resource/mcp`;

  let auth: AuthContext;
  try {
    auth = await resolveAuthContext(env, {
      token,
      origin: url.origin,
      resource: `${url.origin}/mcp`,
      sessionId,
      requireOAuthOnly: true,
      agentHint: { name: hintedName, kind: "coding", explicit: Boolean(explicitAgentName) },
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

  const thread = request.headers.get(THREAD_HEADER);
  const backend = buildFlamingoBackend(env, url.origin, "mcp", thread);
  const handler = createMcpHandler(
    () =>
      createFlamingoMcpServer({
        backend,
        auth,
        databaseAuth: threadAuth(env, auth, thread),
        recordToolCall: (caller, _toolName, databaseId) => recordToolCall(env, caller, databaseId),
      }),
    { route: "/mcp" },
  );
  const response = await handler(request, env, ctx);
  if (initClientName) {
    const respSessionId = response.headers.get("Mcp-Session-Id");
    if (respSessionId) cacheMcpClientName(`ses:${respSessionId}`, initClientName);
  }
  return response;
}
