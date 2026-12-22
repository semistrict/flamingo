import { FlamingoError } from "@flamingo/protocol";
import type { CredentialStore } from "./credential-store.ts";
import { CliOAuthProvider } from "./oauth-provider.ts";
import { signInHint } from "./sign-in-hint.ts";

/** Read the current bearer token. Non-interactive rotation is coordinated in auth.ts. */
export async function resolveBearerToken(options: {
  mcpUrl: string;
  token: string | undefined;
  store: CredentialStore;
}): Promise<string> {
  if (options.token) return options.token;
  const provider = await CliOAuthProvider.load(options.store, options.mcpUrl);
  const hint = `${signInHint(options.mcpUrl)}, or pass an OAuth access token with --token / FLAMINGO_TOKEN.`;
  if (!provider.signedIn) {
    throw new FlamingoError("UNAUTHENTICATED", `Not signed in to ${options.mcpUrl}.`, {
      hint,
    });
  }
  const accessToken = provider.tokens()?.access_token;
  if (!accessToken) {
    throw new FlamingoError("UNAUTHENTICATED", `No access token stored for ${options.mcpUrl}.`, {
      hint,
    });
  }
  return accessToken;
}
