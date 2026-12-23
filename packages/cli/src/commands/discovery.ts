import { z } from "zod";
import type { ScopeRequirement } from "@flamingo/commands";
import { FlamingoError, parseErrorEnvelope } from "@flamingo/protocol";

// Only interpret the pieces of JSON Schema needed for CLI flags. Ignore endpoints,
// external references and extensions. The server remains responsible for validation.
const COMMAND_NAME_RE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const helpText = z.string().transform((s) => s.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ""));
const literal = z.union([helpText, z.number(), z.boolean(), z.null()]);
const variant = z.object({
  type: z.union([z.string(), z.array(z.string())]).optional(),
  enum: z.array(literal).optional(),
  const: literal.optional(),
});
const property = variant.extend({
  description: helpText.optional(),
  default: z.unknown().optional(),
  anyOf: z.array(variant).optional(),
  oneOf: z.array(variant).optional(),
});
const descriptor = z.object({
  name: z.string().max(128).regex(COMMAND_NAME_RE),
  title: helpText,
  description: helpText,
  requiredScopes: z.array(z.union([helpText, z.array(helpText)])),
  inputSchema: z.object({
    type: z.literal("object"),
    properties: z.record(z.string().max(128).regex(/^[a-z][a-zA-Z0-9_]*$/), property).default({}),
    required: z.array(z.string()).optional(),
  }),
});
const descriptorWithPermission = descriptor.extend({
  permitted: z.boolean().optional(),
});

export type DiscoveredCommand = z.infer<typeof descriptor>;

export type CommandDescriptorInspection =
  | { status: "forbidden"; requiredScopes: ScopeRequirement[] }
  | { status: "permitted"; command: DiscoveredCommand }
  | { status: "not_found" }
  /** The server knows the command and says why it cannot run it. */
  | { status: "unsupported"; error: FlamingoError }
  | { status: "unauthenticated" }
  | { status: "unavailable" };

async function readBoundedJson(response: Response): Promise<unknown> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_CATALOG_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

function buildCommandUrl(server: string, path: string): URL | undefined {
  try {
    const base = new URL(server);
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) return undefined;
    const url = new URL(path, base);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return undefined;
    if (url.origin !== base.origin) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

/** Public metadata only. Never forward the MCP credential or follow a redirect. */
export async function discoverCommands(
  server: string,
  fetchCatalog: typeof fetch,
  toolName?: string,
): Promise<DiscoveredCommand[] | undefined> {
  try {
    if (toolName && !COMMAND_NAME_RE.test(toolName)) return;
    const path = toolName ? `/v1/commands/${toolName}` : "/v1/commands?schemas=1";
    const url = buildCommandUrl(server, path);
    if (!url) return;
    const response = await fetchCatalog(url, {
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) return;
    const data = await readBoundedJson(response);
    if (data === undefined || data === null) return;
    const items = toolName ? [data] : (data as { commands?: unknown }).commands;
    if (!Array.isArray(items)) return;
    const commands: DiscoveredCommand[] = [];
    for (const item of items) {
      const parsed = descriptor.safeParse(item);
      if (parsed.success && (!toolName || parsed.data.name === toolName)) commands.push(parsed.data);
    }
    return commands.length ? commands : undefined;
  } catch {
    // Older servers, offline help, timeouts and malformed responses use bundled commands.
    return;
  }
}

/**
 * Diagnose why a command was absent from MCP `listTools()` using `GET /v1/commands/:name`.
 * Sends the bearer token ONLY when the descriptor URL shares the exact origin of `mcpUrl`
 * (and `server`), never follows redirects, and never sends cookies.
 */
export async function inspectCommandDescriptor(opts: {
  server: string;
  mcpUrl?: string;
  toolName: string;
  fetchCatalog: typeof fetch;
  resolveToken?: () => Promise<string | undefined>;
  orgId?: string;
}): Promise<CommandDescriptorInspection> {
  const { server, mcpUrl, toolName, fetchCatalog, resolveToken, orgId } = opts;
  if (!COMMAND_NAME_RE.test(toolName)) return { status: "not_found" };
  try {
    const url = buildCommandUrl(server, `/v1/commands/${toolName}`);
    if (!url) return { status: "unavailable" };

    let sameMcpOrigin = true;
    if (mcpUrl) {
      try {
        sameMcpOrigin = new URL(mcpUrl).origin === url.origin;
      } catch {
        sameMcpOrigin = false;
      }
    }
    const token = sameMcpOrigin ? await resolveToken?.().catch(() => undefined) : undefined;
    const headers: Record<string, string> = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
      if (orgId) headers["X-Flamingo-Org"] = orgId;
    }

    const response = await fetchCatalog(url, {
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(2500),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });

    if (response.status === 401) return { status: "unauthenticated" };

    const data = await readBoundedJson(response);

    if (response.status === 404) {
      const envelope = parseErrorEnvelope(data);
      if (envelope?.details?.missingFeature) return { status: "unsupported", error: FlamingoError.fromBody(envelope) };
      if (envelope?.code === "NOT_FOUND") return { status: "not_found" };
      return { status: "unavailable" };
    }

    if (!response.ok || data === undefined) return { status: "unavailable" };

    const parsed = descriptorWithPermission.safeParse(data);
    if (!parsed.success || parsed.data.name !== toolName) return { status: "unavailable" };

    if (parsed.data.permitted === false) {
      return { status: "forbidden", requiredScopes: parsed.data.requiredScopes };
    }
    if (parsed.data.permitted === true) {
      return { status: "permitted", command: parsed.data };
    }
    return { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}
