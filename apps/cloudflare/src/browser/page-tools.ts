import {
  boundedJson,
  EMBED_LIMITS,
  isToolName,
  parseEmbedTools,
  SITE_TOOL_RESULT_MESSAGE,
  type EmbedTool,
  type SiteToolCallMessage,
  type SiteToolResultMessage,
} from "@flamingo/protocol";

/** A WebMCP tool, as a page registers it. */
export interface PageToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema?: object;
  annotations?: EmbedTool["annotations"];
  execute(input: Record<string, unknown>, client: PageToolClient): unknown;
}

/** What a tool may ask of whoever calls it. */
export interface PageToolClient {
  /** The viewer is looking at the page already: runs `callback` as is. */
  requestUserInteraction<T>(callback: () => T | Promise<T>): Promise<T>;
}

/** `document.modelContext` / `navigator.modelContext` (WebMCP). */
export interface PageModelContext {
  /** Offer a tool until `unregister()` or `signal`. Throws like the standard for one that is malformed or a duplicate. */
  registerTool(tool: PageToolDefinition, options?: { signal?: AbortSignal }): { unregister(): void };
  unregisterTool(name: string): void;
}

const client: PageToolClient = {
  requestUserInteraction: async (callback) => await callback(),
};

/** The tools a page offers, kept here in the page; only their descriptions leave it. */
export class PageTools {
  readonly #tools = new Map<string, { described: EmbedTool; tool: PageToolDefinition }>();
  readonly #onChange: () => void;
  #changing = false;

  constructor(onChange: () => void) {
    this.#onChange = onChange;
  }

  list(): EmbedTool[] {
    return [...this.#tools.values()].map(({ described }) => described);
  }

  readonly modelContext: PageModelContext = Object.freeze({
    registerTool: (tool: PageToolDefinition, options: { signal?: AbortSignal } = {}) => this.#register(tool, options),
    unregisterTool: (name: string) => {
      if (this.#tools.delete(name)) this.#changed();
    },
  });

  async run({ id, name, arguments: input }: SiteToolCallMessage): Promise<SiteToolResultMessage> {
    try {
      const entry = this.#tools.get(name);
      if (!entry) throw new Error(`The page has no tool '${name}'.`);
      const result = boundedJson(await entry.tool.execute(input, client), EMBED_LIMITS.callJsonChars);
      if (!result) throw new Error("The tool's result is not JSON, or is too large.");
      return { type: SITE_TOOL_RESULT_MESSAGE, id, ok: true, result: result.value };
    } catch (err) {
      const message = String(err instanceof Error ? err.message : err).slice(0, EMBED_LIMITS.errorChars);
      return { type: SITE_TOOL_RESULT_MESSAGE, id, ok: false, error: message || "The tool failed." };
    }
  }

  #register(tool: PageToolDefinition, { signal }: { signal?: AbortSignal }): { unregister(): void } {
    if (!isToolName(tool?.name)) {
      throw new TypeError(`A tool needs a name of 1 to ${EMBED_LIMITS.toolNameChars} characters.`);
    }
    if (typeof tool.description !== "string" || !tool.description) {
      throw new TypeError(`The tool '${tool.name}' needs a description.`);
    }
    if (typeof tool.execute !== "function") throw new TypeError(`The tool '${tool.name}' needs an execute function.`);
    const annotations = { ...(tool.title ? { title: tool.title } : {}), ...tool.annotations };
    const [described] = parseEmbedTools([{ ...tool, annotations }]);
    if (!described) throw new TypeError(`The inputSchema of the tool '${tool.name}' is not JSON, or is too large.`);
    if (this.#tools.has(tool.name)) {
      throw new DOMException(`The page already has a tool '${tool.name}'.`, "InvalidStateError");
    }
    if (this.#tools.size === EMBED_LIMITS.tools) {
      throw new DOMException(`A page can offer at most ${EMBED_LIMITS.tools} tools.`, "InvalidStateError");
    }
    if (signal?.aborted) return { unregister: () => {} };

    const entry = { described, tool };
    // Not one that later took its name.
    const unregister = () => {
      if (this.#tools.get(tool.name) !== entry) return;
      this.#tools.delete(tool.name);
      this.#changed();
    };
    signal?.addEventListener("abort", unregister, { once: true });
    this.#tools.set(tool.name, entry);
    this.#changed();
    return { unregister };
  }

  /** Pages register their tools one by one: say so once. */
  #changed(): void {
    if (this.#changing) return;
    this.#changing = true;
    queueMicrotask(() => {
      this.#changing = false;
      this.#onChange();
    });
  }
}
