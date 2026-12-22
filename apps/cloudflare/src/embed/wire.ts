import type { ShellConfig } from "../sites/shell-config.ts";

/** What the embed document's script and the Worker say to each other. */
export const EMBED_GRANT_PATH = "/v1/embed/grant";
export const EMBED_OPEN_PATH = "/v1/embed/open";

/**
 * On the embed document's root: the id of the organization its URL names. Missing when the URL
 * has a slug instead, which only organizations signed in to at Flamingo have: nobody can vouch
 * for a viewer in one of those.
 */
export const EMBED_ORGANIZATION_ATTRIBUTE = "data-flamingo-organization";

/** What the frame gets for an assertion about its viewer. */
export interface EmbedGranted {
  grant: string;
  /** In seconds from now, so that a wrong clock in the browser does not matter. */
  expiresIn: number;
  /** Who the viewer is. */
  uid: string;
}

/** A page, opened for the viewer an embed credential stands for. */
export interface OpenedEmbed {
  config: ShellConfig;
  title: string | null;
  /** The page's route after any redirect, without a leading slash. */
  route: string;
  /** Where the sandboxed frame loads it from (its query and hash go after it). */
  sandboxUrl: string;
}
