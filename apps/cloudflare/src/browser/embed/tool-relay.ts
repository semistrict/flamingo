import {
  boundedJson,
  EMBED_LIMITS,
  parseEmbedTools,
  SITE_TOOL_CALL_MESSAGE,
  type EmbedFrameMessage,
  type EmbedHostMessage,
  type EmbedTool,
  type SiteToolCallMessage,
} from "@flamingo/protocol";

/** How long a tool may take, from the call to its answer. */
export const TOOL_CALL_TIMEOUT_MS = 60_000;
/** After it loads, how long a page may take to register the tool a call is waiting for. */
export const TOOL_REGISTRATION_GRACE_MS = 10_000;

type Call = Extract<EmbedHostMessage, { type: "call" }>;

interface PendingCall {
  call: Call;
  /** Whether the page was asked; until then the call waits for its tool. */
  sent: boolean;
  finish(outcome: { ok: true; result: unknown } | { ok: false; error: string }): void;
}

export interface ToolRelayDeps {
  postToPage(message: SiteToolCallMessage): void;
  onTools(tools: EmbedTool[]): void;
}

/**
 * Between the app's calls and the page's tools. The page may be anything: what it says is checked,
 * and every call is answered exactly once, whatever the tool does (or does not do).
 */
export class ToolRelay {
  readonly #deps: ToolRelayDeps;
  readonly #pending = new Map<number, PendingCall>();
  #tools: EmbedTool[] = [];
  #nextId = 1;
  /** Whether a page that just loaded may still register the tool someone asks for. */
  #settling = true;
  #settled: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: ToolRelayDeps) {
    this.#deps = deps;
  }

  call(call: Call): Promise<EmbedFrameMessage> {
    return new Promise((resolve) => {
      const id = this.#nextId++;
      const answer: PendingCall["finish"] = (outcome) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        resolve({ type: "call-result", id: call.id, ...outcome });
      };
      const timer = setTimeout(
        () => answer({ ok: false, error: `The tool '${call.name}' did not answer within a minute.` }),
        TOOL_CALL_TIMEOUT_MS,
      );
      if (this.#pending.size >= EMBED_LIMITS.pendingCalls) {
        return answer({ ok: false, error: "Too many of the page's tools are running. Wait for one to finish." });
      }
      this.#pending.set(id, { call, sent: false, finish: answer });
      this.#dispatch();
    });
  }

  /** The tools a page says it offers now. */
  setTools(raw: unknown): void {
    this.#tools = parseEmbedTools(raw);
    this.#deps.onTools(this.#tools);
    this.#dispatch();
  }

  setResult(message: Record<string, unknown>): void {
    const pending = this.#pending.get(message.id as number);
    if (!pending?.sent) return;
    if (message.ok !== true) {
      const error = typeof message.error === "string" ? message.error.slice(0, EMBED_LIMITS.errorChars) : "";
      return pending.finish({ ok: false, error: error || "The tool failed." });
    }
    const result = boundedJson(message.result, EMBED_LIMITS.callJsonChars);
    pending.finish(result ? { ok: true, result: result.value } : { ok: false, error: "The tool's result is too large." });
  }

  /** A document is there: it has a moment to register its tools. */
  pageShown(): void {
    clearTimeout(this.#settled);
    this.#settling = true;
    this.#settled = setTimeout(() => {
      this.#settling = false;
      this.#dispatch();
    }, TOOL_REGISTRATION_GRACE_MS);
  }

  /** The document is gone, and what it was doing with it. Its tools stay listed until the next one says. */
  pageGone(): void {
    clearTimeout(this.#settled);
    this.#settling = true;
    for (const { sent, call, finish } of [...this.#pending.values()]) {
      if (sent) finish({ ok: false, error: `The page was reloaded before '${call.name}' answered.` });
    }
  }

  /** There will be no page to call. */
  close(): void {
    clearTimeout(this.#settled);
    for (const { finish } of [...this.#pending.values()]) finish({ ok: false, error: "The page is no longer open." });
    this.#tools = [];
    this.#deps.onTools([]);
  }

  #dispatch(): void {
    for (const [id, pending] of this.#pending) {
      if (pending.sent) continue;
      const { name, arguments: input } = pending.call;
      if (this.#tools.some((tool) => tool.name === name)) {
        pending.sent = true;
        this.#deps.postToPage({ type: SITE_TOOL_CALL_MESSAGE, id, name, arguments: input });
      } else if (!this.#settling) {
        pending.finish({ ok: false, error: `The page has no tool '${name}'.` });
      }
    }
  }
}
