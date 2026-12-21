import {
  FlamingoError,
  parsePromptSuggestion,
  toFlamingoError,
  type EmbedFrameMessage,
  type EmbedHostInfo,
  type EmbedHostMessage,
} from "@flamingo/protocol";
import { formatEmbedCredential } from "../../embed/credential.ts";
import { applyHostTheme } from "../host-theme.ts";
import { ServerConnection } from "../shell/site-bridge.ts";
import { openPage } from "./api.ts";
import { GrantStore } from "./grant-store.ts";
import type { HostChannel, HostRequests } from "./host-channel.ts";
import { EmbeddedPage } from "./page.ts";
import { clearScreen, showScreen, type Screen } from "./screen.ts";
import { SignIn } from "./sign-in.ts";
import { ToolRelay } from "./tool-relay.ts";

/** How often to ask whether an open page may still be shown, besides what its live queries say. */
const CHECK_OPEN_MS = 5 * 60 * 1000;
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

/** One panel: decides what it shows (sign-in, the page, or why there is none) and answers its app. */
export class EmbedSession implements HostRequests {
  readonly #channel: HostChannel;
  readonly #organization: string;
  readonly #grants: GrantStore;
  readonly #server = new ServerConnection();
  readonly #tools: ToolRelay;
  #page: EmbeddedPage | null = null;
  #signIn: SignIn | null = null;
  #undoTheme: () => void;
  #checking = false;
  #checkAgain = false;
  #reload = false;
  #failures = 0;
  #checkedAt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #prompts: number[] = [];

  /** `organization`: the id or slug in the page's address. */
  constructor(channel: HostChannel, organization: string) {
    this.#channel = channel;
    this.#organization = organization;
    this.#grants = new GrantStore(channel.origin);
    this.#tools = new ToolRelay({
      postToPage: (message) => this.#page?.postToPage(message),
      onTools: (tools) => channel.setTools(tools),
    });
    this.#undoTheme = applyHostTheme(document.documentElement, channel.info);
    channel.requests = this;
    this.#grants.onChange(() => this.#check());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && Date.now() - this.#checkedAt > CHECK_CLOSED_MS) this.#check();
    });
    this.#check();
  }

  onInfo(info: EmbedHostInfo): void {
    this.#undoTheme();
    this.#undoTheme = applyHostTheme(document.documentElement, info);
    this.#page?.pushInfo();
  }

  async onCall(call: Extract<EmbedHostMessage, { type: "call" }>): Promise<EmbedFrameMessage> {
    const { state } = this.#channel;
    if (state !== "ready" && state !== "loading") {
      return { type: "call-result", id: call.id, ok: false, error: "The page is not open." };
    }
    return this.#tools.call(call);
  }

  async onClone({ id, name, key }: Extract<EmbedHostMessage, { type: "clone" }>): Promise<EmbedFrameMessage> {
    try {
      const page = this.#page;
      if (!page) throw new FlamingoError("UNAUTHENTICATED", "The page is not open, so it can't be copied.");
      const { databaseId, partial } = await this.#clone(page, { name, key });
      return {
        type: "clone-result",
        id,
        ok: true,
        url: page.addressIn(page.orgId, databaseId),
        ...(partial ? { partial } : {}),
      };
    } catch (err) {
      return { type: "clone-result", id, ok: false, error: toFlamingoError(err).message };
    }
  }

  /** The same `key` always means the same copy, so asking again is safe. */
  async #clone(page: EmbeddedPage, input: { name: string; key: string }) {
    const { orgId, databaseId, credential } = page;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#server.root().embeddedSite({ orgId, databaseId, credential }).clone(input);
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
    const stored = this.#grants.get(this.#organization);
    if (!stored) return this.#askToSignIn();
    const credential = formatEmbedCredential({ grant: stored.grant, origin: this.#channel.origin });
    const reload = this.#reload;
    this.#reload = false;
    try {
      const opened = await openPage(location.href, credential);
      this.#failures = 0;
      this.#checkedAt = Date.now();
      this.#grants.put(opened.config.orgId, stored);
      if (this.#page?.credential !== credential) {
        this.#leavePage();
        this.#closeSignIn();
        clearScreen();
        this.#channel.setState("loading");
        this.#page = new EmbeddedPage({
          opened,
          credential,
          channel: this.#channel,
          server: this.#server,
          tools: this.#tools,
          onShown: () => this.#channel.setState("ready"),
          onOutdated: () => this.#check({ reload: true }),
          onExpired: () => this.#recheck({ reload: true }),
          onRefused: () => this.#recheck(),
          onSuggestPrompt: (text, label) => this.#suggestPrompt(text, label),
        });
      } else {
        if (reload) this.#page.reload(opened);
        this.#page.followPages();
      }
      this.#checkIn(CHECK_OPEN_MS);
    } catch (err) {
      this.#reload ||= reload;
      this.#checkedAt = Date.now();
      this.#onRefused(toFlamingoError(err), stored.grant);
    }
  }

  #onRefused(err: FlamingoError, grant: string | null): void {
    switch (err.code) {
      case "UNAUTHENTICATED":
      case "TOKEN_EXPIRED":
      case "ORG_MISMATCH":
        // Another panel may hold a newer one already: look again.
        if (grant) this.#grants.drop(grant);
        this.#checkAgain = true;
        return;
      case "FORBIDDEN_SCOPE":
      case "RULE_DENIED":
        this.#showNoAccess(grant);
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

  #askToSignIn(): void {
    if (this.#signIn) return;
    this.#leavePage();
    this.#signIn = new SignIn({
      url: location.href,
      origin: this.#channel.origin,
      onOffered: () => this.#channel.setState("sign-in"),
      onApproved: ({ grant, expiresAt, orgId, orgSlug }) => {
        for (const organization of new Set([this.#organization, orgId, orgSlug])) {
          if (organization) this.#grants.put(organization, { grant, expiresAt });
        }
        this.#closeSignIn();
        this.#check();
      },
      onNoAccess: () => this.#showNoAccess(null),
      onRefused: (err) => {
        this.#closeSignIn();
        this.#onRefused(err, null);
      },
    });
  }

  #closeSignIn(): void {
    this.#signIn?.close();
    this.#signIn = null;
  }

  #leavePage(): void {
    if (!this.#page) return;
    this.#page.dispose();
    this.#page = null;
    this.#tools.close();
  }

  #showNoAccess(grant: string | null): void {
    this.#showInstead("no-access", {
      title: "You don't have access to this page",
      text: "Ask someone in its organization for access, or use another account.",
      actions: [
        {
          label: "Use another account",
          quiet: true,
          onClick: () => {
            if (grant) this.#grants.drop(grant);
            this.#closeSignIn();
            this.#check();
          },
        },
      ],
    });
  }

  #showInstead(state: "loading" | "no-access" | "not-found", screen: Screen): void {
    this.#leavePage();
    // Kept (closed) when it was a sign-in that led here: checking again would only start it over.
    this.#signIn?.close();
    showScreen(screen);
    this.#channel.setState(state);
  }
}
