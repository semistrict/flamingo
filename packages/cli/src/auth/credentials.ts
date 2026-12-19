import { FlamingoError } from "@flamingo/protocol";
import type { CredentialStore } from "./credential-store.ts";
import { CliOAuthProvider } from "./oauth-provider.ts";

/** Read the current bearer token. Non-interactive rotation is coordinated in auth.ts. */
export async function resolveBearerToken(options: {
  mcpUrl: string;
  token: string | undefined;
  store: CredentialStore;
}): Promise<string> {
  if (options.token) return options.token;
  const provider = await CliOAuthProvider.load(options.store, options.mcpUrl);
  const serverOrigin = URL.canParse(options.mcpUrl) ? new URL(options.mcpUrl).origin : undefined;
  const serverFlag = serverOrigin ? ` --server ${serverOrigin}` : " --server <url>";
  if (!provider.signedIn) {
    throw new FlamingoError("UNAUTHENTICATED", `Not signed in to ${options.mcpUrl}.`, {
      hint: `Run 'npx @semistrict/flamingo login${serverFlag}' (or 'npx @semistrict/flamingo login --temporary${serverFlag}' for an instant temporary workspace without a browser), or pass an OAuth access token with --token / FLAMINGO_TOKEN.`,
    });
  }
  const accessToken = provider.tokens()?.access_token;
  if (!accessToken) {
    throw new FlamingoError("UNAUTHENTICATED", `No access token stored for ${options.mcpUrl}.`, {
      hint: `Run 'npx @semistrict/flamingo login${serverFlag}', or pass an OAuth access token with --token / FLAMINGO_TOKEN.`,
    });
  }
  return accessToken;
}
