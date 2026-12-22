import {
  EMBED_PROTOCOL,
  parseEmbedHostMessage,
  parseEmbedInit,
  parseEmbedOrigin,
  type EmbedFrameMessage,
  type EmbedHostInfo,
  type EmbedHostMessage,
  type EmbedReadyMessage,
  type EmbedState,
  type EmbedTool,
} from "@flamingo/protocol";
import type { EmbedIdentityAnswer } from "./viewer.ts";

/** An app that hasn't answered by then can't say, for now. */
export const IDENTITY_TIMEOUT_MS = 10_000;

type IdentityRequest = Extract<EmbedFrameMessage, { type: "identity-request" }>;

export interface HostRequests {
  /** The app's look or context changed. */
  onInfo(info: EmbedHostInfo): void;
  /** The app reloaded its side: whoever is signed in to it may be someone else now. */
  onReconnected(): void;
  onCall(call: Extract<EmbedHostMessage, { type: "call" }>): Promise<EmbedFrameMessage>;
  onClone(clone: Extract<EmbedHostMessage, { type: "clone" }>): Promise<EmbedFrameMessage>;
}

/** The app around this frame, over the port it sent (`packages/protocol/src/embed.ts` has the contract). */
export class HostChannel {
  /** The app's origin, as the browser vouches for it. */
  readonly origin: string;
  requests: HostRequests | null = null;
  #info: EmbedHostInfo;
  #port: MessagePort;
  #state: EmbedState = "loading";
  #tools: EmbedTool[] = [];
  readonly #identityRequests = new Map<string, { message: IdentityRequest; answer(answer: EmbedIdentityAnswer): void }>();

  /**
   * Announce this frame to the page around it, and wait for that page to introduce itself.
   * `onUnusable`: it did, but has no origin a viewer could decide about (a file, a sandboxed frame).
   */
  static connect(onUnusable: () => void): Promise<HostChannel> {
    return new Promise((resolve) => {
      let channel: HostChannel | null = null;
      addEventListener("message", (event: MessageEvent) => {
        if (event.source !== window.parent) return;
        const info = parseEmbedInit(event.data);
        const port = event.ports[0];
        if (!info || !port) return;
        const origin = parseEmbedOrigin(event.origin);
        if (!origin) return onUnusable();
        if (!channel) resolve((channel = new HostChannel(origin, info, port)));
        // The app reloaded its side of the channel; another origin cannot have.
        else if (channel.origin === origin) channel.#reconnect(info, port);
      });
      window.parent.postMessage({ protocol: EMBED_PROTOCOL, type: "ready" } satisfies EmbedReadyMessage, "*");
    });
  }

  private constructor(origin: string, info: EmbedHostInfo, port: MessagePort) {
    this.origin = origin;
    this.#info = info;
    this.#port = port;
    this.#listen();
  }

  get info(): EmbedHostInfo {
    return this.#info;
  }

  get state(): EmbedState {
    return this.#state;
  }

  setState(state: EmbedState): void {
    if (state === this.#state) return;
    this.#state = state;
    this.send({ type: "state", state });
  }

  setTools(tools: EmbedTool[]): void {
    if (JSON.stringify(tools) === JSON.stringify(this.#tools)) return;
    this.#tools = tools;
    this.send({ type: "tools", tools });
  }

  /** Ask the app who is looking, as a member of `organization`. */
  askIdentity(organization: string): Promise<EmbedIdentityAnswer> {
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const answer = (given: EmbedIdentityAnswer) => {
        clearTimeout(timeout);
        this.#identityRequests.delete(id);
        resolve(given);
      };
      const timeout = setTimeout(() => answer({ ok: false, reason: "unavailable" }), IDENTITY_TIMEOUT_MS);
      const message: IdentityRequest = { type: "identity-request", id, organization };
      this.#identityRequests.set(id, { message, answer });
      this.send(message);
    });
  }

  send(message: EmbedFrameMessage): void {
    this.#port.postMessage(message);
  }

  #reconnect(info: EmbedHostInfo, port: MessagePort): void {
    this.#port.close();
    this.#port = port;
    this.#listen();
    this.#setInfo(info);
    this.requests?.onReconnected();
  }

  #listen(): void {
    const port = this.#port;
    port.onmessage = (event: MessageEvent) => {
      const parsed = parseEmbedHostMessage(event.data);
      if (!parsed) return;
      if (!parsed.ok) return port.postMessage(parsed.reply);
      const { message } = parsed;
      if (message.type === "theme") {
        this.#setInfo({ ...this.#info, appearance: message.appearance, tokens: message.tokens ?? {} });
        return;
      }
      // One that comes too late, or twice, is nobody's any more.
      if (message.type === "identity") return this.#identityRequests.get(message.id)?.answer(message);
      const answer = message.type === "call" ? this.requests?.onCall(message) : this.requests?.onClone(message);
      void answer?.then((reply) => port.postMessage(reply));
    };
    this.send({ type: "state", state: this.#state });
    if (this.#tools.length > 0) this.send({ type: "tools", tools: this.#tools });
    // What the last port did not get answered.
    for (const { message } of this.#identityRequests.values()) this.send(message);
  }

  #setInfo(info: EmbedHostInfo): void {
    this.#info = info;
    this.requests?.onInfo(info);
  }
}
