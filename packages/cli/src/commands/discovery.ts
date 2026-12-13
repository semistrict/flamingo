import { z } from "zod";

// Only interpret the pieces of JSON Schema needed for CLI flags. Ignore endpoints,
// external references and extensions. The server remains responsible for validation.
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
  name: z.string().max(128).regex(/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/),
  title: helpText,
  description: helpText,
  requiredScopes: z.array(z.union([helpText, z.array(helpText)])),
  inputSchema: z.object({
    type: z.literal("object"),
    properties: z.record(z.string().max(128).regex(/^[a-z][a-zA-Z0-9_]*$/), property).default({}),
    required: z.array(z.string()).optional(),
  }),
});

export type DiscoveredCommand = z.infer<typeof descriptor>;

/** Public metadata only. Never forward the MCP credential or follow a redirect. */
export async function discoverCommands(
  server: string,
  fetchCatalog: typeof fetch,
  toolName?: string,
): Promise<DiscoveredCommand[] | undefined> {
  try {
    const path = toolName ? `/v1/commands/${toolName}` : "/v1/commands?schemas=1";
    const url = new URL(path, server);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
    const response = await fetchCatalog(url, {
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok || !response.body) return;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2 * 1024 * 1024) {
        await reader.cancel();
        return;
      }
      chunks.push(value);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const items = toolName ? [data] : data.commands;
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
