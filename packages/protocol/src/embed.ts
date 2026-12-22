/**
 * Hosted pages shown inside another app ("embeds"): the page's normal URL with
 * `?flamingo_embed=1`, in an iframe. This file is the whole contract with that app (the host),
 * and imports nothing, so a host can copy it as is.
 *
 * 1. Each time it loads, the frame posts {@link EmbedReadyMessage} to its parent (target `*`: it
 *    says nothing about the page or its viewer).
 * 2. The host checks `event.source` and `event.origin`, and answers with {@link EmbedInitMessage},
 *    transferring a `MessagePort` (target: the page's origin, never `*`). The frame takes the
 *    embedding origin from that message's `event.origin`: the browser vouches for it.
 * 3. Everything else goes over the port: {@link EmbedHostMessage} to the frame,
 *    {@link EmbedFrameMessage} to the host. A reload starts over, with a new port.
 *
 * 4. The viewer never signs in to Flamingo here. The frame asks the app who they are
 *    ({@link EmbedFrameMessage} `identity-request`), and the app answers with an assertion from the
 *    issuer that Flamingo trusts to vouch for its users ("Trusted issuers" in Flamingo's auth docs).
 *
 * The page itself stays in its opaque-origin sandbox and never talks to the host: Flamingo's shell
 * relays, checks and bounds every message in both directions.
 */
export const EMBED_PROTOCOL = "flamingo-embed-v1";
/** The query parameter (`=1`) that asks for a page's embed. Never part of the page's own `location.search`. */
export const EMBED_PARAMETER = "flamingo_embed";

export type EmbedAppearance = "dark" | "light";

/** Frame to host, on `window.parent`: the frame has loaded and waits for `init`. */
export interface EmbedReadyMessage {
  protocol: typeof EMBED_PROTOCOL;
  type: "ready";
}

/** The app's look. The page follows it instead of the viewer's own light/dark preference. */
export interface EmbedTheme {
  appearance: EmbedAppearance;
  /** CSS custom property values by name, without the leading dashes (`{ background: "#111" }`). */
  tokens?: Record<string, string>;
}

/** Where in the app the page is shown. Informational: the page must not treat it as authority. */
export interface EmbedContext {
  threadId: string;
  title: string;
}

/** Host to frame, on `window`, transferring exactly one `MessagePort`. */
export interface EmbedInitMessage extends EmbedTheme {
  protocol: typeof EMBED_PROTOCOL;
  type: "init";
  context: EmbedContext;
}

/** Host to frame, on the port. */
export type EmbedHostMessage =
  | ({ type: "theme" } & EmbedTheme)
  /** Run one of the page's tools. Answered by exactly one `call-result` with the same `id`. */
  | { type: "call"; id: string; name: string; arguments: Record<string, unknown> }
  /**
   * Copy the page's database into a new one its viewer owns (see `clone-result`). `key` is the
   * idempotency key: the same viewer repeating it for the same page gets the first copy's URL.
   */
  | { type: "clone"; id: string; name: string; key: string }
  /** The answer to `identity-request`: `assertion` says who is looking, as a member of the organization asked about. */
  | { type: "identity"; id: string; ok: true; assertion: string }
  | { type: "identity"; id: string; ok: false; reason: EmbedIdentityRefusal };

/**
 * - `signed-out`: nobody is signed in to the app.
 * - `not-member`: whoever is, is not a member of that organization, or the app does not know it.
 * - `unavailable`: the app can't say right now. The frame asks again.
 */
export type EmbedIdentityRefusal = "signed-out" | "not-member" | "unavailable";

/**
 * - `loading`: nothing to show yet, or Flamingo or the app can't be reached (the frame says so).
 * - `sign-in`: nobody is signed in to the app. The frame shows nothing: the app offers its own
 *   sign-in in its place, and reloads the frame after it.
 * - `no-access`: the viewer is not a member of the page's organization (any more), or may not read it.
 * - `ready`: the page has loaded. `clone` works even if the page's own code crashed.
 */
export type EmbedState = "loading" | "sign-in" | "no-access" | "not-found" | "ready";

export interface EmbedToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** A tool the page registered with WebMCP (`document.modelContext.registerTool`). */
export interface EmbedTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  annotations?: EmbedToolAnnotations;
}

/** Frame to host, on the port. */
export type EmbedFrameMessage =
  /** Sent once after `init`, then on every change. */
  | { type: "state"; state: EmbedState }
  /**
   * Who is looking? Asked once `init` has arrived, and again every few minutes for as long as the
   * page is open. Answered by one `identity` with the same `id`, within ten seconds: later than
   * that, it counts as `unavailable`. `organization` is the one that owns the page.
   */
  | { type: "identity-request"; id: string; organization: string }
  /** Every tool the page offers now, on each change. */
  | { type: "tools"; tools: EmbedTool[] }
  | { type: "call-result"; id: string; ok: true; result?: unknown }
  | { type: "call-result"; id: string; ok: false; error: string }
  /** `url` is the copy's normal URL. `partial`: records its viewer may not read were left out. */
  | { type: "clone-result"; id: string; ok: true; url: string; partial?: boolean }
  | { type: "clone-result"; id: string; ok: false; error: string }
  /** Text the page suggests sending in the app. The app must never send it without a click. */
  | { type: "suggest-prompt"; text: string; label?: string };

/** Bounds on what crosses the channel. Anything larger is dropped or answered with an error. */
export const EMBED_LIMITS = {
  tools: 64,
  toolNameChars: 128,
  toolDescriptionChars: 4_096,
  /** One tool's `inputSchema` as JSON. */
  toolSchemaChars: 32 * 1024,
  /** A call's `arguments`, and a tool's result, as JSON. */
  callJsonChars: 1024 * 1024,
  pendingCalls: 32,
  idChars: 128,
  keyChars: 256,
  promptChars: 8_000,
  promptLabelChars: 120,
  tokens: 128,
  tokenValueChars: 256,
  contextIdChars: 256,
  contextTitleChars: 512,
  errorChars: 2_000,
  assertionChars: 8_192,
} as const;

/* ----------------------------- Embedding origins ----------------------------- */

/** Schemes of desktop apps that frame pages from their own origin (`frame-ancestors *` never matches these). */
export const EMBED_APP_SCHEMES = ["dockyard7:", "dockyard7-dev:"] as const;

/** `origin` as browsers serialize it if a page may be embedded there, else `null` (`"null"`, `file:`, a URL with a path...). */
export function parseEmbedOrigin(origin: unknown): string | null {
  if (typeof origin !== "string" || origin.length > 300) return null;
  if ((EMBED_APP_SCHEMES as readonly string[]).some((scheme) => origin.startsWith(`${scheme}//`))) {
    return /^[a-z0-9-]+:\/\/[a-z0-9.-]+$/.test(origin) ? origin : null;
  }
  try {
    const url = new URL(origin);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === origin ? origin : null;
  } catch {
    return null;
  }
}

/* ----------------------------- Checking messages ----------------------------- */

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

/** `value` as plain JSON data within `maxChars`, or `undefined` when it is not (cyclic, a function, too large). */
export function boundedJson(value: unknown, maxChars: number): { value: unknown } | undefined {
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return { value: null };
    return text.length <= maxChars ? { value: JSON.parse(text) as unknown } : undefined;
  } catch {
    return undefined;
  }
}

const TOKEN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Values that could leave their declaration or load something. */
export const UNSAFE_CSS_VALUE_RE = /[;{}<>\\\r\n]|\/\*|\*\/|url\s*\(|image-set\s*\(|expression\s*\(/i;

function parseTheme(message: Record<string, unknown>): Required<EmbedTheme> | null {
  if (message.appearance !== "dark" && message.appearance !== "light") return null;
  const tokens: Record<string, string> = {};
  if (isObject(message.tokens)) {
    for (const [name, value] of Object.entries(message.tokens).slice(0, EMBED_LIMITS.tokens)) {
      if (!TOKEN_NAME_RE.test(name) || !boundedString(value, EMBED_LIMITS.tokenValueChars)) continue;
      if (!UNSAFE_CSS_VALUE_RE.test(value)) tokens[name] = value.trim();
    }
  }
  return { appearance: message.appearance, tokens };
}

/** What the host said about itself, checked: unusable tokens are left out, text is cut to its limit. */
export interface EmbedHostInfo extends Required<EmbedTheme> {
  context: EmbedContext;
}

/** A host's `init`, or `null` if it is not one. */
export function parseEmbedInit(data: unknown): EmbedHostInfo | null {
  if (!isObject(data) || data.protocol !== EMBED_PROTOCOL || data.type !== "init") return null;
  const theme = parseTheme(data);
  if (!theme) return null;
  const context = isObject(data.context) ? data.context : {};
  const text = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : "");
  return {
    ...theme,
    context: {
      threadId: text(context.threadId, EMBED_LIMITS.contextIdChars),
      title: text(context.title, EMBED_LIMITS.contextTitleChars),
    },
  };
}

export type ParsedEmbedHostMessage =
  | { ok: true; message: EmbedHostMessage }
  /** Malformed, but it named a request the host is waiting on. */
  | { ok: false; reply: Extract<EmbedFrameMessage, { ok: false }> };

/** A message from the host's port; `null` for anything unknown or malformed that nobody waits on. */
export function parseEmbedHostMessage(data: unknown): ParsedEmbedHostMessage | null {
  if (!isObject(data)) return null;
  if (data.type === "theme") {
    const theme = parseTheme(data);
    return theme && { ok: true, message: { type: "theme", ...theme } };
  }
  if (data.type === "identity") {
    return boundedString(data.id, EMBED_LIMITS.idChars) ? { ok: true, message: parseIdentity(data.id, data) } : null;
  }
  if ((data.type !== "call" && data.type !== "clone") || !boundedString(data.id, EMBED_LIMITS.idChars)) return null;
  const id = data.id;
  const refuse = (error: string): ParsedEmbedHostMessage => ({
    ok: false,
    reply: { type: data.type === "call" ? "call-result" : "clone-result", id, ok: false, error },
  });
  if (data.type === "clone") {
    if (typeof data.name !== "string") return refuse("'name' must be a string.");
    if (!boundedString(data.key, EMBED_LIMITS.keyChars)) {
      return refuse(`'key' must be a string of 1 to ${EMBED_LIMITS.keyChars} characters.`);
    }
    return { ok: true, message: { type: "clone", id, name: data.name.trim().slice(0, 200), key: data.key } };
  }
  if (!boundedString(data.name, EMBED_LIMITS.toolNameChars)) return refuse("'name' must be the name of one of the page's tools.");
  const args = boundedJson(data.arguments ?? {}, EMBED_LIMITS.callJsonChars);
  if (!args) return refuse("The arguments are not JSON, or are too large.");
  if (!isObject(args.value)) return refuse("'arguments' must be an object.");
  return { ok: true, message: { type: "call", id, name: data.name, arguments: args.value } };
}

/** Whatever is not an answer the contract has says nothing about the viewer: ask again. */
function parseIdentity(id: string, data: Record<string, unknown>): Extract<EmbedHostMessage, { type: "identity" }> {
  if (data.ok === true && boundedString(data.assertion, EMBED_LIMITS.assertionChars)) {
    return { type: "identity", id, ok: true, assertion: data.assertion };
  }
  const reason = data.ok === false && (data.reason === "signed-out" || data.reason === "not-member") ? data.reason : "unavailable";
  return { type: "identity", id, ok: false, reason };
}

export function isToolName(name: unknown): name is string {
  return boundedString(name, EMBED_LIMITS.toolNameChars) && name.trim() === name;
}

/** The tools a page reported, checked: malformed ones, duplicates and those past the limit are left out. */
export function parseEmbedTools(data: unknown): EmbedTool[] {
  if (!Array.isArray(data)) return [];
  const tools = new Map<string, EmbedTool>();
  for (const raw of data as unknown[]) {
    if (tools.size === EMBED_LIMITS.tools) break;
    if (!isObject(raw) || !isToolName(raw.name) || tools.has(raw.name)) continue;
    const schema = boundedJson(raw.inputSchema, EMBED_LIMITS.toolSchemaChars);
    if (!schema) continue;
    const annotations = toolAnnotations(raw.annotations);
    tools.set(raw.name, {
      name: raw.name,
      description: typeof raw.description === "string" ? raw.description.slice(0, EMBED_LIMITS.toolDescriptionChars) : "",
      ...(isObject(schema.value) ? { inputSchema: schema.value } : {}),
      ...(annotations ? { annotations } : {}),
    });
  }
  return [...tools.values()];
}

function toolAnnotations(raw: unknown): EmbedToolAnnotations | null {
  if (!isObject(raw)) return null;
  const out: EmbedToolAnnotations = {};
  if (typeof raw.title === "string") out.title = raw.title.slice(0, EMBED_LIMITS.toolNameChars);
  for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
    if (typeof raw[hint] === "boolean") out[hint] = raw[hint];
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** A page's prompt suggestion, checked; `null` if it is empty or too long to suggest. */
export function parsePromptSuggestion(text: unknown, label: unknown): { text: string; label?: string } | null {
  if (typeof text !== "string" || text.length > EMBED_LIMITS.promptChars * 2) return null;
  const prompt = text.trim();
  if (prompt === "" || prompt.length > EMBED_LIMITS.promptChars) return null;
  const short = typeof label === "string" ? label.trim().slice(0, EMBED_LIMITS.promptLabelChars) : "";
  return { text: prompt, ...(short ? { label: short } : {}) };
}
