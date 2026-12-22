import { FlamingoError, toFlamingoError, type EmbedIdentityRefusal } from "@flamingo/protocol";
import { formatEmbedCredential } from "../../embed/credential.ts";
import type { EmbedGranted } from "../../embed/wire.ts";
import type { EmbedCredentials } from "../shell/access.ts";

/** Ask for the next grant this long before one ends, or in the last third of a shorter one. */
const RENEW_EARLY_MS = 5 * 60 * 1000;
const LONGEST_RETRY_MS = 30_000;
/** A grant refused this soon after it was given would be refused again: don't ask at once. */
const FRESH_MS = 30_000;
/** Timers stand still while a computer sleeps: look at the clock at least this often. */
const LONGEST_NAP_MS = 30_000;

export type EmbedIdentityAnswer = { ok: true; assertion: string } | { ok: false; reason: EmbedIdentityRefusal };

/**
 * - `asking`: not known, and being asked for right now.
 * - `granted`: known, and Flamingo gave access.
 * - `signed-out`: nobody is signed in to the app.
 * - `no-access`: not a member of the page's organization.
 * - `unavailable`: the app or Flamingo can't say. It is asked again in a while.
 */
export type EmbedViewerStatus = "asking" | "granted" | "signed-out" | "no-access" | "unavailable";

export interface EmbedViewerDeps {
  /** The app's origin, which the credential names. */
  origin: string;
  /** Ask the app who is looking. Always answers. */
  ask(): Promise<EmbedIdentityAnswer>;
  /** Have Flamingo take the app's word for it. */
  exchange(assertion: string): Promise<EmbedGranted>;
  /** The status changed, or there is a new credential. */
  onChange(): void;
}

interface Granted {
  credential: string;
  uid: string;
  since: number;
  until: number;
}

/**
 * Who is looking at an embedded page, as the app around it says, and the access Flamingo gives for
 * that. Kept in memory only, and asked for again before it ends for as long as the frame is there.
 */
export class EmbedViewer implements EmbedCredentials {
  readonly #deps: EmbedViewerDeps;
  #status: EmbedViewerStatus = "asking";
  #granted: Granted | null = null;
  #asking: Promise<void> | null = null;
  #failures = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: EmbedViewerDeps) {
    this.#deps = deps;
  }

  get status(): EmbedViewerStatus {
    return this.#status;
  }

  /** Whose access it is, while there is any. */
  get uid(): string | null {
    return this.#granted?.uid ?? null;
  }

  current(): string | null {
    return this.#granted && Date.now() < this.#granted.until ? this.#granted.credential : null;
  }

  async credential(): Promise<string> {
    // It may have ended in a computer's sleep, which no timer has noticed yet.
    if (!this.current() && this.#status === "granted") void this.ask();
    if (!this.current()) await this.#asking;
    const credential = this.current();
    if (credential) return credential;
    if (this.#status === "signed-out") throw new FlamingoError("UNAUTHENTICATED", "Nobody is signed in to the app.");
    if (this.#status === "no-access") {
      throw new FlamingoError("FORBIDDEN_SCOPE", "The viewer is not a member of this page's organization.");
    }
    throw new FlamingoError("UPSTREAM_UNAVAILABLE", "It can't be told who is looking at this page right now.");
  }

  /** Ask who is looking now, unless that is being asked already. Access there is stays until the answer. */
  ask(): Promise<void> {
    return (this.#asking ??= this.#askOnce().finally(() => (this.#asking = null)));
  }

  /** Flamingo no longer accepts `credential`. */
  refused(credential: string): void {
    const granted = this.#granted;
    if (granted?.credential !== credential) return;
    this.#granted = null;
    const wait = granted.since + FRESH_MS - Date.now();
    if (wait <= 0) {
      this.#become("asking");
      void this.ask();
    } else {
      this.#become("unavailable");
      this.#askAt(Date.now() + LONGEST_RETRY_MS);
    }
  }

  async #askOnce(): Promise<void> {
    clearTimeout(this.#timer);
    this.#noticeEnd("asking");
    const answer = await this.#learn();
    if (typeof answer !== "string") {
      this.#failures = 0;
      this.#granted = answer;
      const left = answer.until - answer.since;
      this.#askAt(answer.until - Math.min(RENEW_EARLY_MS, left / 3));
      return this.#become("granted");
    }
    if (answer === "unavailable") {
      this.#askAt(Date.now() + Math.min(LONGEST_RETRY_MS, 1_000 * 2 ** this.#failures++));
      if (!this.current()) this.#become("unavailable");
      return;
    }
    this.#failures = 0;
    this.#granted = null;
    this.#become(answer);
  }

  async #learn(): Promise<Granted | "signed-out" | "no-access" | "unavailable"> {
    const answer = await this.#deps.ask();
    if (!answer.ok) return answer.reason === "not-member" ? "no-access" : answer.reason;
    const since = Date.now();
    try {
      const { grant, expiresIn, uid } = await this.#deps.exchange(answer.assertion);
      const credential = formatEmbedCredential({ grant, origin: this.#deps.origin });
      return { credential, uid, since, until: since + expiresIn * 1000 };
    } catch (err) {
      const { code, message } = toFlamingoError(err);
      console.warn(`Flamingo gave no access for the app's answer: ${message}`);
      return code === "ORG_MISMATCH" || code === "FORBIDDEN_SCOPE" ? "no-access" : "unavailable";
    }
  }

  #askAt(at: number): void {
    clearTimeout(this.#timer);
    const next = Math.min(at, this.#granted?.until ?? at) - Date.now();
    this.#timer = setTimeout(() => {
      if (Date.now() >= at) return void this.ask();
      this.#noticeEnd("unavailable");
      this.#askAt(at);
    }, Math.min(LONGEST_NAP_MS, Math.max(0, next)));
  }

  /** Access that has run out is none: from here on it is `status`. */
  #noticeEnd(status: "asking" | "unavailable"): void {
    if (!this.#granted || this.current()) return;
    this.#granted = null;
    this.#become(status);
  }

  #become(status: EmbedViewerStatus): void {
    if (status === this.#status && status !== "granted") return;
    this.#status = status;
    this.#deps.onChange();
  }
}
