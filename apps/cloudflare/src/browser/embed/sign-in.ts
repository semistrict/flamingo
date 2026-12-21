import { toFlamingoError, type FlamingoError } from "@flamingo/protocol";
import type { EmbedSignInPoll, EmbedSignInStart } from "../../embed/wire.ts";
import { pollSignIn, startSignIn } from "./api.ts";
import { showScreen } from "./screen.ts";

const POLL_MS = 2_000;
/** A sign-in is replaced this long before it runs out, so that the one on offer can be finished. */
const RENEW_BEFORE_MS = 2 * 60 * 1000;

export interface SignInDeps {
  /** The page's address: its organization is the one to sign in to. */
  url: string;
  /** The app asking for it. */
  origin: string;
  /** The viewer can sign in now (or try to). */
  onOffered(): void;
  onApproved(answer: Extract<EmbedSignInPoll, { status: "approved" }>): void;
  /** Signed in there, as someone who is not a member of the page's organization. */
  onNoAccess(): void;
  /** There is nothing to sign in to. */
  onRefused(err: FlamingoError): void;
}

/**
 * The panel's "Sign in to Flamingo": the viewer allows the app on a Flamingo page of its own, while
 * this one asks whether they have (`src/embed/sign-in.ts`). That page can be in another browser, so
 * the two never need to reach each other; the code on both tells the viewer that they belong together.
 */
export class SignIn {
  readonly #deps: SignInDeps;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #waitingFor: EmbedSignInStart | null = null;
  #closed = false;

  constructor(deps: SignInDeps) {
    this.#deps = deps;
    document.addEventListener("visibilitychange", this.#onVisible);
    void this.#offer();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    document.removeEventListener("visibilitychange", this.#onVisible);
  }

  /** Coming back from the other window: ask at once. */
  readonly #onVisible = () => {
    if (document.visibilityState === "visible" && this.#waitingFor) this.#after(0, () => this.#poll());
  };

  /** Prepared before the click, so that the click itself can open the window. */
  async #offer(note = `${this.#deps.origin} wants to show a Flamingo page here.`): Promise<void> {
    this.#waitingFor = null;
    let start: EmbedSignInStart;
    try {
      start = await startSignIn(this.#deps.url, this.#deps.origin);
    } catch (err) {
      if (this.#closed) return;
      const refused = toFlamingoError(err);
      if (refused.code === "NOT_FOUND") return this.#deps.onRefused(refused);
      this.#deps.onOffered();
      showScreen({
        title: "Can't reach Flamingo",
        text: refused.message,
        actions: [{ label: "Try again", onClick: () => void this.#offer(note) }],
      });
      return;
    }
    if (this.#closed) return;
    this.#deps.onOffered();
    showScreen({
      title: "Sign in to Flamingo",
      text: note,
      actions: [{ label: "Sign in to Flamingo", href: start.approveUrl, onClick: () => this.#wait(start) }],
    });
    this.#after(start.expiresAt - Date.now() - RENEW_BEFORE_MS, () => this.#offer(note));
  }

  #wait(start: EmbedSignInStart): void {
    this.#waitingFor = start;
    showScreen({
      title: "Finish signing in on the page that opened",
      text: "It should show this code:",
      code: start.code,
      actions: [
        { label: "Open it again", quiet: true, href: start.approveUrl },
        { label: "Cancel", quiet: true, onClick: () => void this.#offer() },
      ],
    });
    this.#after(POLL_MS, () => this.#poll());
  }

  async #poll(): Promise<void> {
    const waitingFor = this.#waitingFor;
    if (!waitingFor) return;
    // Unanswered (say, offline for a moment) is not an answer: ask again.
    const answer = await pollSignIn(waitingFor.pollToken).catch(() => ({ status: "pending" }) as const);
    if (this.#closed || this.#waitingFor !== waitingFor) return;
    switch (answer.status) {
      case "pending":
        return this.#after(POLL_MS, () => this.#poll());
      case "approved":
        return this.#deps.onApproved(answer);
      case "no-access":
        return this.#deps.onNoAccess();
      case "denied":
        return void this.#offer("You chose not to allow this app. Sign in to see the page here.");
      case "expired":
        return void this.#offer("That took too long, so the sign-in ran out. Try again.");
    }
  }

  #after(ms: number, run: () => void | Promise<void>): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void run(), Math.max(0, ms));
  }
}
