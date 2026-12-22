/**
 * How an embedded page's shell proves who its viewer is: a sealed grant (given for an assertion
 * the embedding app brings, see `grants.ts`) and the embedding origin the browser reports now. Neither the
 * app nor the page ever sees it. The shell's bundle shares this file.
 */

const PREFIX = "flgembed.";

export interface EmbedCredential {
  /** Sealed by the Worker: opaque to the browser. */
  grant: string;
  /** The embedding app's origin, as the browser vouches for it (`event.origin`). */
  origin: string;
}

/** As one string (`flgembed.<iv>.<ciphertext>.<origin>`), so it fits wherever a token does. */
export function formatEmbedCredential({ grant, origin }: EmbedCredential): string {
  return `${PREFIX}${grant}.${encodeURIComponent(origin)}`;
}

export function isEmbedCredential(token: string): boolean {
  return token.startsWith(PREFIX);
}

export function parseEmbedCredential(token: string): EmbedCredential | null {
  const match = /^flgembed\.([\w-]+\.[\w-]+)\.(.+)$/.exec(token);
  if (!match) return null;
  try {
    return { grant: match[1]!, origin: decodeURIComponent(match[2]!) };
  } catch {
    return null;
  }
}
