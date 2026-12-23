import {
  assertCommandSupported,
  FLAMINGO_COMMANDS,
  findCommand,
  isCommandPermitted,
  isCommandSupported,
  runCommand,
  type FlamingoCommand,
} from "@flamingo/commands";
import {
  createId,
  doNames,
  FlamingoError,
  THREAD_HEADER,
  isGenericAgentDisplayName,
  toFlamingoError,
  type AuthContext,
} from "@flamingo/protocol";
import type { Env } from "./env.ts";
import { resolveAuthContext, threadAuth } from "./auth.ts";
import { buildFlamingoBackend } from "./backend.ts";
import { bearerTokenFrom, jsonError } from "./http.ts";
import { serverFeatures } from "./server-features.ts";

const COMMAND_LIST_PATH = "/v1/commands";
const COMMAND_ITEM_RE = /^\/v1\/commands\/([^/]+)$/;

/** Cap JSON command request bodies (covers <1 MiB base64 assets_write, 512 KiB site_preview, and batch writes). */
const MAX_COMMAND_BODY_BYTES = 4 * 1024 * 1024;

const schemaCache = new WeakMap<FlamingoCommand, Record<string, unknown>>();

function jsonSchemaFor(command: FlamingoCommand): Record<string, unknown> {
  let cached = schemaCache.get(command);
  if (!cached) {
    cached = command.input["~standard"].jsonSchema.input({ target: "draft-2020-12" });
    schemaCache.set(command, cached);
  }
  return cached;
}

function summarizeCommand(command: FlamingoCommand, includeSchema: boolean) {
  return {
    name: command.name,
    title: command.title,
    description: command.description,
    endpoint: `${COMMAND_LIST_PATH}/${command.name}`,
    method: "POST" as const,
    requiredScopes: command.requiredScopes,
    annotations: command.annotations,
    ...(includeSchema ? { inputSchema: jsonSchemaFor(command) } : {}),
  };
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
    lower === "wget" ||
    lower === "httpie" ||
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

async function recordApiCommandCall(env: Env, auth: AuthContext, siteId?: string): Promise<void> {
  const tasks: Promise<unknown>[] = [
    env.ORG_DO.getByName(doNames.org(auth.orgId)).ingestUsageBatch([
      {
        eventId: createId("event"),
        orgId: auth.orgId,
        siteId: siteId ?? null,
        principalId: auth.uid,
        sessionId: auth.session?.id ?? null,
        metric: "api.call",
        units: 1,
        ts: Date.now(),
      },
    ]),
  ];
  const effectiveAgentName = auth.actorAgent?.name ?? auth.agent?.name ?? null;
  if (siteId && (auth.actorAgent || auth.agent) && !isGenericAgentDisplayName(effectiveAgentName)) {
    tasks.push(
      env.DATABASE_DO.getByName(doNames.site(auth.orgId, siteId))
        .touchAgent(auth)
        .catch(() => {}),
    );
  }
  await Promise.all(tasks);
}

async function readCommandJsonBody(request: Request, commandName: string): Promise<Record<string, unknown>> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > MAX_COMMAND_BODY_BYTES) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Request body exceeds the ${MAX_COMMAND_BODY_BYTES} byte limit for ${commandName}.`,
        { hint: "For binary files over 1 MiB, call assets_write({ action: 'create_intent', ... }) and PUT the file to uploadUrl." },
      );
    }
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_COMMAND_BODY_BYTES) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Request body exceeds the ${MAX_COMMAND_BODY_BYTES} byte limit for ${commandName}.`,
      { hint: "For binary files over 1 MiB, call assets_write({ action: 'create_intent', ... }) and PUT the file to uploadUrl." },
    );
  }
  if (bytes.byteLength === 0) return {};
  const text = new TextDecoder().decode(bytes).trim();
  if (!text) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new FlamingoError("INVALID_QUERY", `Request body for ${commandName} must be valid JSON.`, {
      hint: `Pass a JSON object matching GET ${COMMAND_LIST_PATH}/${commandName} (or an empty body for commands with no required fields).`,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new FlamingoError("INVALID_QUERY", `Request body for ${commandName} must be a JSON object.`, {
      hint: `Pass a JSON object matching GET ${COMMAND_LIST_PATH}/${commandName}.`,
    });
  }
  return parsed as Record<string, unknown>;
}

function wantsRawImageResponse(request: Request): boolean {
  const accept = (request.headers.get("Accept") ?? "").toLowerCase();
  if (!accept) return false;
  return accept.includes("image/") && !accept.includes("application/json") && !accept.includes("*/*");
}

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Pure-HTTP JSON Command API (`/v1/commands` and `/v1/commands/:name`).
 *
 * Exposes every operation in `@flamingo/commands` this server can run (the exact same catalog as
 * `/mcp` and the CLI) over plain `curl`-friendly HTTP + JSON with `Authorization: Bearer <token>`.
 */
export async function handleCommandApiRequest(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  const isList = url.pathname === COMMAND_LIST_PATH;
  const itemMatch = isList ? null : COMMAND_ITEM_RE.exec(url.pathname);
  if (!isList && !itemMatch) return null;

  if (isList) {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    const includeSchemas = url.searchParams.get("schemas") === "1" || url.searchParams.get("schemas") === "true";
    const token = bearerTokenFrom(request);
    let auth: AuthContext | null = null;
    if (token) {
      auth = await resolveAuthContext(env, {
        orgId: request.headers.get("X-Flamingo-Org")?.trim() || undefined,
        token,
        origin: url.origin,
      });
    }
    const features = serverFeatures(env);
    const visible = FLAMINGO_COMMANDS.filter(
      (cmd) => isCommandSupported(features, cmd) && (!auth || isCommandPermitted(auth, cmd)),
    );
    return Response.json(
      {
        authenticated: Boolean(auth),
        ...(auth
          ? {
              orgId: auth.orgId,
              ...(auth.temporary
                ? {
                    temporary: true,
                    temporaryExpiresAt:
                      auth.temporaryExpiresAt !== undefined && auth.temporaryExpiresAt !== null
                        ? new Date(auth.temporaryExpiresAt).toISOString()
                        : null,
                  }
                : {}),
            }
          : {}),
        commands: visible.map((cmd) => summarizeCommand(cmd, includeSchemas)),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  const commandName = decodeURIComponent(itemMatch![1]!);
  const command: FlamingoCommand | undefined = findCommand(commandName);
  if (!command) {
    throw new FlamingoError("NOT_FOUND", `Unknown Flamingo command '${commandName}'.`, {
      details: { command: commandName },
      hint: `Run GET ${COMMAND_LIST_PATH} to list all available commands.`,
    });
  }

  if (request.method === "GET") {
    assertCommandSupported(serverFeatures(env), command);
    const token = bearerTokenFrom(request);
    let permitted: boolean | undefined;
    if (token) {
      const auth = await resolveAuthContext(env, {
        orgId: request.headers.get("X-Flamingo-Org")?.trim() || undefined,
        token,
        origin: url.origin,
      });
      permitted = isCommandPermitted(auth, command);
    }
    return Response.json(
      {
        ...summarizeCommand(command, true),
        ...(permitted !== undefined ? { permitted } : {}),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }

  const token = bearerTokenFrom(request);
  if (!token) {
    return jsonError(
      new FlamingoError("UNAUTHENTICATED", "Missing Authorization: Bearer <token> header.", {
        hint: `Authenticate with Authorization: Bearer <token>. For a temporary workspace with pure curl, run: curl -s -X POST ${url.origin}/auth/temporary`,
      }),
      { "WWW-Authenticate": "Bearer", "Cache-Control": "no-store" },
    );
  }

  const explicitAgentName = request.headers.get("X-Flamingo-Agent-Name")?.trim() || null;
  const inferredAgentName = explicitAgentName ?? inferAgentNameFromUserAgent(request.headers.get("User-Agent"));
  const sessionId = request.headers.get("X-Flamingo-Session")?.trim() || undefined;
  const orgId = request.headers.get("X-Flamingo-Org")?.trim() || undefined;

  let auth: AuthContext;
  try {
    auth = await resolveAuthContext(env, {
      orgId,
      token,
      origin: url.origin,
      sessionId,
      ...(inferredAgentName
        ? { agentHint: { name: inferredAgentName, kind: "coding" as const, explicit: Boolean(explicitAgentName) } }
        : {}),
    });
  } catch (err) {
    const flg = toFlamingoError(err);
    return jsonError(flg, {
      ...(flg.status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
      "Cache-Control": "no-store",
    });
  }

  const rawInput = await readCommandJsonBody(request, command.name);
  const thread = request.headers.get(THREAD_HEADER);
  const backend = buildFlamingoBackend(env, url.origin, "api", thread);

  let metered = false;
  const meter = async (siteId?: string, caller = auth) => {
    metered = true;
    await recordApiCommandCall(env, caller, siteId);
  };

  let output: unknown;
  try {
    output = await runCommand(command, backend, auth, rawInput, {
      siteAuth: threadAuth(env, auth, thread),
      onValidated: (input, caller) => meter(typeof input.siteId === "string" ? input.siteId : undefined, caller),
    });
  } catch (err) {
    if (!metered) await meter().catch(() => {});
    throw err;
  }

  if (
    wantsRawImageResponse(request) &&
    output &&
    typeof output === "object" &&
    typeof (output as { screenshotBase64?: unknown }).screenshotBase64 === "string" &&
    typeof (output as { mimeType?: unknown }).mimeType === "string"
  ) {
    const { screenshotBase64, mimeType } = output as { screenshotBase64: string; mimeType: string };
    return new Response(decodeBase64(screenshotBase64), {
      headers: {
        "Content-Type": mimeType,
        "Cache-Control": "no-store",
      },
    });
  }

  return Response.json(output, { headers: { "Cache-Control": "no-store" } });
}
