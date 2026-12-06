import type { AuthProvider, OAuthClientProvider } from "@modelcontextprotocol/client";
import { FlamingoError } from "@flamingo/protocol";
import type { CredentialStore } from "./credential-store.ts";
import { CliOAuthProvider } from "./oauth-provider.ts";

/**
 * The credential a command runs with: an explicit bearer token (`--token` / `FLAMINGO_TOKEN`,
 * e.g. an agent's client-credentials token), else the OAuth tokens `flamingo login` stored,
 * refreshed as they expire.
 */
export async function resolveCredential(options: {
  mcpUrl: string;
  token: string | undefined;
  store: CredentialStore;
}): Promise<AuthProvider | OAuthClientProvider> {
  const { token } = options;
  if (token) return { token: async () => token };
  const provider = await CliOAuthProvider.load(options.store, options.mcpUrl);
  if (!provider.signedIn) {
    throw new FlamingoError("UNAUTHENTICATED", `Not signed in to ${options.mcpUrl}.`, {
      hint: "Run 'flamingo login', or pass an OAuth access token with --token / FLAMINGO_TOKEN.",
    });
  }
  return provider;
}
