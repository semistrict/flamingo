import { FlamingoError } from "@flamingo/protocol";

/** What a Git client sent breaks Git's protocol or formats: the caller's mistake, never the server's. */
export class GitProtocolError extends FlamingoError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("INVALID_QUERY", message, {
      ...options,
      hint: "Use a standard Git client (`git push`, `git fetch`), and check the repository with `git fsck`.",
    });
  }
}
