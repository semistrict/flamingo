import { FlamingoError } from "@flamingo/protocol";
import type { GitStatusInfo } from "../git/site-repo.ts";

/** Where servers without site builds serve a site's files from. */
const OLD_DEPLOY_REF = "refs/flamingo/deploy";

/**
 * Refuse to deploy to a server from before site builds. While such a site has a deploy ref, a push to
 * `main` changes nothing that people see, yet it would be reported as a deploy.
 */
export function requireSiteBuilds({ deploy, refs, gitUrl }: Pick<GitStatusInfo, "deploy" | "refs" | "gitUrl">): void {
  const hasBuilds = deploy ? "buildId" in deploy : !refs.some((ref) => ref.name === OLD_DEPLOY_REF);
  if (hasBuilds) return;
  const server = new URL(gitUrl).origin;
  throw new FlamingoError("CLIENT_VERSION_MISMATCH", `The Flamingo server at ${server} is too old for this CLI: it cannot store site builds.`, {
    details: { server },
    hint: "Ask whoever runs the server to update it, or deploy with the CLI it was released with: `npx @semistrict/flamingo@0.7.0 deploy`.",
  });
}
