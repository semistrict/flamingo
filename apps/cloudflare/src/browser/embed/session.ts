import {
  FlamingoError,
  parsePromptSuggestion,
  toFlamingoError,
  type EmbedFrameMessage,
  type EmbedHostInfo,
  type EmbedHostMessage,
} from "@flamingo/protocol";
import type { OpenedEmbed } from "../../embed/wire.ts";
import { applyHostTheme } from "../host-theme.ts";
import { ServerConnection } from "../shell/server-connection.ts";
import { openPage, requestGrant } from "./api.ts";
import type { HostChannel, HostRequests } from "./host-channel.ts";
import { EmbeddedPage } from "./page.ts";
import { clearScreen, showScreen, type Screen } from "./screen.ts";
import { ToolRelay } from "./tool-relay.ts";
import { EmbedViewer } from "./viewer.ts";

/** How often to look again for a page that was not there, or not for this viewer. */
const CHECK_CLOSED_MS = 15_000;
const LONGEST_RETRY_MS = 30_000;
/** What went wrong in an open page may go wrong again at once: least time between asking about it. */
const RECHECK_GAP_MS = 5_000;
/** A copy takes as long as its database is large; another request may be making the same one. */
const CLONE_RETRY_MS = 2_000;
const CLONE_ATTEMPTS = 45;
const PROMPTS_PER_WINDOW = 10;
const PROMPT_WINDOW_MS = 10_000;

/** One panel: decides what it shows (the page, or why there is none) and answers its app. */
export class EmbedSession implements HostRequests {
  readonly #channel: HostChannel;
  readonly #viewer: EmbedViewer;
  readonly #server = new ServerConnection();
  readonly #tools: ToolRelay;
  #page: EmbeddedPage | null = null;
  /** The open page has loaded. */
  #shown = false;
  /** The open page is hidden: right now nobody is known to be allowed to see it. */
  #covered = false;
  #undoTheme: () => void;
  #checking = false;
  #checkAgain = false;
  #reload = false;
  #failures = 0;
  #checkedAt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #prompts: number[] = [];

  /** `organization`: whose page it is, or `null` when nobody could vouch for a member of it. */
  constructor(channel: HostChannel, organization: string | null) {
    this.#channel = channel;
    const { origin } = channel;
    this.#viewer = new EmbedViewer({
      origin,
      ask: async () => (organization ? channel.askIdentity(organization) : { ok: false, reason: "not-member" }),
      exchange: (assertion) => requestGrant({ organization: organization!, origin, assertion }),
      onChange: () => this.#follow(),
    });
    this.#tools = new ToolRelay({
      postToPage: (message) => this.#page?.postToPage(message),
      onTools: (tools) => channel.setTools(tools),
    });
    this.#undoTheme = applyHostTheme(document.documentElement, channel.info);
    channel.requests = this;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible" || Date.now() - this.#checkedAt < CHECK_CLOSED_MS) return;
      if (this.#viewer.status === "no-access") void this.#viewer.ask();
      else this.#check();
    });
    void this.#viewer.ask();
  }

  onInfo(info: EmbedHostInfo): void {
    this.#undoTheme();
    this.#undoTheme = applyHostTheme(document.documentElement, info);
    this.#page?.pushInfo();
  }

  onReconnected(): void {
    void this.#viewer.ask();
  }

  async onCall(call: Extract<EmbedHostMessage, { type: "call" }>): Promise<EmbedFrameMessage> {
    const { state } = this.#channel;
    if (this.#covered || (state !== "ready" && state !== "loading")) {
      return { type: "call-result", id: call.id, ok: false, error: "The page is not open." };
    }
    return this.#tools.call(call);
  }

  async onClone({ id, name, key }: Extract<EmbedHostMessage, { type: "clone" }>): Promise<EmbedFrameMessage> {
    try {
      const page = this.#page;
      if (!page) throw new FlamingoError("UNAUTHENTICATED", "The page is not open, so it can't be copied.");
      const { url, partial } = await this.#clone(page, { name, key });
      return { type: "clone-result", id, ok: true, url, ...(partial ? { partial } : {}) };
    } catch (err) {
      return { type: "clone-result", id, ok: false, error: toFlamingoError(err).message };
    }
  }

  /** The same `key` always means the same copy, so asking again is safe. */
  async #clone(page: EmbeddedPage, input: { name: string; key: string }) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await page.clone(input);
      } catch (err) {
        const { code, retryable } = toFlamingoError(err);
        if (attempt === CLONE_ATTEMPTS || !(code === "VERSION_CONFLICT" || retryable)) throw err;
        await new Promise((resolve) => setTimeout(resolve, CLONE_RETRY_MS));
      }
    }
  }

  #suggestPrompt(text: unknown, label: unknown): void {
    const suggestion = parsePromptSuggestion(text, label);
    const now = Date.now();
    this.#prompts = this.#prompts.filter((at) => now - at < PROMPT_WINDOW_MS);
    if (!suggestion || this.#prompts.length >= PROMPTS_PER_WINDOW) return;
    this.#prompts.push(now);
    this.#channel.send({ type: "suggest-prompt", ...suggestion });
  }

  /** Who is looking changed, or their access was renewed. */
  #follow(): void {
    clearTimeout(this.#timer);
    this.#checkedAt = Date.now();
    switch (this.#viewer.status) {
      case "granted":
        if (this.#page && this.#page.uid !== this.#viewer.uid) {
          this.#leavePage();
          this.#channel.setState("loading");
        }
        this.#page?.renewAccess();
        this.#uncover();
        return this.#check();
      case "signed-out":
        this.#leavePage();
        clearScreen();
        return this.#channel.setState("sign-in");
      case "no-access":
        return this.#showNoAccess();
      case "asking":
        return this.#cover({ title: "One moment…", text: "Checking your access to this page." });
      case "unavailable":
        return this.#cover({ title: "Can't open this page right now", text: "Trying again…" });
    }
  }

  /** Ask Flamingo what this panel may show now, one question at a time; `reload` an open page too. */
  #check({ reload = false } = {}): void {
    this.#reload ||= reload;
    this.#checkAgain = true;
    if (this.#checking) return;
    this.#checking = true;
    void (async () => {
      while (this.#checkAgain) {
        this.#checkAgain = false;
        await this.#checkOnce();
      }
      this.#checking = false;
    })();
  }

  #recheck({ reload = false } = {}): void {
    this.#reload ||= reload;
    this.#checkIn(this.#checkedAt + RECHECK_GAP_MS - Date.now());
  }

  async #checkOnce(): Promise<void> {
    clearTimeout(this.#timer);
    const credential = this.#viewer.current();
    // It says when there is one again.
    if (!credential) return;
    const reload = this.#reload;
    this.#reload = false;
    try {
      const opened = await openPage(location.href, credential);
      // Someone else may be looking by now, or nobody: that has been, or is being, seen to.
      if (this.#viewer.uid !== opened.config.viewer.uid) {
        this.#reload ||= reload;
        return;
      }
      this.#failures = 0;
      this.#checkedAt = Date.now();
      if (!this.#page) this.#open(opened);
      else {
        if (reload) this.#page.reload(opened);
        this.#page.followPages();
      }
    } catch (err) {
      this.#reload ||= reload;
      this.#checkedAt = Date.now();
      if (this.#viewer.current() === credential) this.#onRefused(toFlamingoError(err), credential);
    }
  }

  #open(opened: OpenedEmbed): void {
    clearScreen();
    this.#channel.setState("loading");
    this.#page = new EmbeddedPage({
      opened,
      credentials: this.#viewer,
      channel: this.#channel,
      server: this.#server,
      tools: this.#tools,
      onShown: () => {
        this.#shown = true;
        if (!this.#covered) this.#channel.setState("ready");
      },
      onOutdated: () => this.#check({ reload: true }),
      onExpired: () => this.#recheck({ reload: true }),
      onRefused: () => this.#recheck(),
      onSuggestPrompt: (text, label) => this.#suggestPrompt(text, label),
    });
  }

  #onRefused(err: FlamingoError, credential: string): void {
    switch (err.code) {
      case "UNAUTHENTICATED":
      case "TOKEN_EXPIRED":
        return this.#viewer.refused(credential);
      case "ORG_MISMATCH":
      case "FORBIDDEN_SCOPE":
      case "RULE_DENIED":
        this.#showNoAccess();
        return this.#checkIn(CHECK_CLOSED_MS);
      case "NOT_FOUND":
        this.#showInstead("not-found", {
          title: "This page doesn't exist",
          text: "It may have been deleted, or moved to another address.",
        });
        return this.#checkIn(CHECK_CLOSED_MS);
      default: {
        // Flamingo can't say right now. A page that is open stays.
        const wait = Math.min(LONGEST_RETRY_MS, 1_000 * 2 ** this.#failures++);
        if (!this.#page) this.#showInstead("loading", { title: "Can't reach Flamingo", text: "Trying again…" });
        this.#checkIn(wait);
      }
    }
  }

  #checkIn(ms: number): void {
    clearTimeout(this.#timer);
    // Nobody is looking: ask when they are (see `visibilitychange`).
    this.#timer = setTimeout(() => {
      if (document.visibilityState === "visible") this.#check();
    }, Math.max(0, ms));
  }

  /** Hide the open page behind `screen`, as it is, until its viewer is known again. */
  #cover(screen: Screen): void {
    this.#covered = this.#page !== null;
    showScreen(screen);
    this.#channel.setState("loading");
  }

  #uncover(): void {
    if (!this.#covered) return;
    this.#covered = false;
    if (!this.#page) return;
    clearScreen();
    if (this.#shown) this.#channel.setState("ready");
  }

  #leavePage(): void {
    if (!this.#page) return;
    this.#page.dispose();
    this.#page = null;
    this.#shown = false;
    this.#covered = false;
    this.#tools.close();
  }

  #showNoAccess(): void {
    this.#showInstead("no-access", {
      title: "You don't have access to this page",
      text: "Ask someone in its organization for access.",
    });
  }

  #showInstead(state: "loading" | "no-access" | "not-found", screen: Screen): void {
    this.#leavePage();
    showScreen(screen);
    this.#channel.setState(state);
  }
}
