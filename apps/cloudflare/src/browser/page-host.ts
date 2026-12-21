import {
  parsePromptSuggestion,
  SITE_HOST_MESSAGE,
  SITE_SUGGEST_PROMPT_MESSAGE,
  SITE_TOOL_CALL_MESSAGE,
  SITE_TOOLS_MESSAGE,
  type EmbedHostInfo,
  type SiteHost,
  type SiteHostMessage,
  type SiteSuggestPromptMessage,
  type SiteToolCallMessage,
  type SiteToolResultMessage,
  type SiteToolsMessage,
} from "@flamingo/protocol";
import { applyHostTheme } from "./host-theme.ts";
import { PageTools, type PageModelContext } from "./page-tools.ts";

export interface PageHostOptions {
  /** The app around the page, when the shell could say so before the page loaded. */
  host: EmbedHostInfo | undefined;
  send(message: SiteToolsMessage | SiteToolResultMessage | SiteSuggestPromptMessage): void;
}

/** Where the page's client SDK finds {@link SiteHost} (`site.host`). */
const SITE_HOST_KEY = Symbol.for("flamingo.siteHost");

/**
 * The page's side of the app it may be embedded in: that app's look, `site.host`, and WebMCP
 * (`document.modelContext`), whose tools the app's agent can call. All of it works, to no effect,
 * in a page opened normally; there, a browser's own WebMCP is left in place.
 */
export function installPageHost({ host: initial, send }: PageHostOptions): {
  /** Takes a message from the shell, if it is one of these. */
  handleMessage(message: Record<string, unknown>): void;
} {
  let host: EmbedHostInfo | null = null;
  let undoTheme: () => void = () => {};
  const listeners = new Set<(host: SiteHost) => void>();
  const tools = new PageTools(() => {
    if (host) send({ type: SITE_TOOLS_MESSAGE, tools: tools.list() });
  });

  const siteHost: SiteHost = Object.freeze({
    get embedded() {
      return host !== null;
    },
    get context() {
      return host && { ...host.context };
    },
    get appearance() {
      return host && host.appearance;
    },
    suggestPrompt(text: string, options?: { label?: string }): boolean {
      if (!host) return false;
      const suggestion = parsePromptSuggestion(text, options?.label);
      if (!suggestion) {
        console.warn("site.host.suggestPrompt() needs some text, of at most 8,000 characters.");
        return false;
      }
      send({ type: SITE_SUGGEST_PROMPT_MESSAGE, ...suggestion });
      return true;
    },
    onChange(listener: (host: SiteHost) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  });
  (globalThis as Record<symbol, unknown>)[SITE_HOST_KEY] = siteHost;

  function setHost(next: EmbedHostInfo): void {
    if (JSON.stringify(next) === JSON.stringify(host)) return;
    const first = host === null;
    host = next;
    const root = document.documentElement;
    root.dataset.flamingoEmbed = "";
    root.dataset.flamingoAppearance = next.appearance;
    // A page with `theme: "none"` brings its own look.
    if (document.getElementById("flamingo-theme")) {
      undoTheme();
      undoTheme = applyHostTheme(root, next);
    }
    if (first) {
      provideModelContext(tools.modelContext);
      if (tools.list().length > 0) send({ type: SITE_TOOLS_MESSAGE, tools: tools.list() });
    }
    for (const listener of [...listeners]) {
      try {
        listener(siteHost);
      } catch (err) {
        reportError(err);
      }
    }
  }

  if (initial) setHost(initial);
  else if (!("modelContext" in document) && !("modelContext" in navigator)) provideModelContext(tools.modelContext);
  // Even without any: what an earlier document of this frame offered is gone.
  addEventListener("load", () => {
    if (host) send({ type: SITE_TOOLS_MESSAGE, tools: tools.list() });
  });

  return {
    handleMessage(message) {
      if (message.type === SITE_HOST_MESSAGE) setHost((message as unknown as SiteHostMessage).host);
      else if (message.type === SITE_TOOL_CALL_MESSAGE) {
        void tools.run(message as unknown as SiteToolCallMessage).then(send);
      }
    },
  };
}

function provideModelContext(modelContext: PageModelContext): void {
  for (const target of [document, navigator]) {
    Object.defineProperty(target, "modelContext", { value: modelContext, configurable: true });
  }
}
