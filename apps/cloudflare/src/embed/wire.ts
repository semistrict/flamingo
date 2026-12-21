import type { ShellConfig } from "../sites/shell-config.ts";

/** What the embed document's script and the Worker say to each other. */
export const EMBED_SIGN_IN_PATH = "/v1/embed/sign-in";
export const EMBED_SIGN_IN_POLL_PATH = "/v1/embed/sign-in/poll";
export const EMBED_OPEN_PATH = "/v1/embed/open";

/** On the embed document's root: the organization its URL names (an id or a slug). */
export const EMBED_ORGANIZATION_ATTRIBUTE = "data-flamingo-organization";

export interface EmbedSignInStart {
  /** The frame's secret: whoever holds it collects the grant. */
  pollToken: string;
  /** Where the viewer answers, on a page of its own. */
  approveUrl: string;
  /** Shown both there and in the frame. */
  code: string;
  expiresAt: number;
}

export type EmbedSignInPoll =
  | { status: "pending" | "no-access" | "denied" | "expired" }
  | { status: "approved"; grant: string; expiresAt: number; orgId: string; orgSlug: string | null };

/** A page, opened for the viewer an embed credential stands for. */
export interface OpenedEmbed {
  config: ShellConfig;
  title: string | null;
  /** The page's route after any redirect, without a leading slash. */
  route: string;
  /** Where the sandboxed frame loads it from (its query and hash go after it). */
  sandboxUrl: string;
}
