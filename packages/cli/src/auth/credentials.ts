import { auth, type AuthProvider, type OAuthClientProvider } from "@modelcontextprotocol/client";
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
      hint: "Run 'npx @semistrict/flamingo login' (or 'npx @semistrict/flamingo login --temporary' for an instant temporary workspace without a browser), or pass an OAuth access token with --token / FLAMINGO_TOKEN.",
    });
  }
  return provider;
}

/**
 * Resolve a raw OAuth 2.1 bearer token for native endpoints (such as LiveQuery WebSockets).
 * When `refresh` is true and OAuth tokens are stored, attempts a non-interactive token refresh.
 */
export async function resolveBearerToken(options: {
  mcpUrl: string;
  token: string | undefined;
  store: CredentialStore;
  refresh?: boolean;
}): Promise<string> {
  if (options.token) return options.token;
  const provider = await CliOAuthProvider.load(options.store, options.mcpUrl);
  if (!provider.signedIn) {
    throw new FlamingoError("UNAUTHENTICATED", `Not signed in to ${options.mcpUrl}.`, {
      hint: "Run 'npx @semistrict/flamingo login' (or 'npx @semistrict/flamingo login --temporary' for an instant temporary workspace without a browser), or pass an OAuth access token with --token / FLAMINGO_TOKEN.",
    });
  }
  if (options.refresh) {
    await auth(provider, { serverUrl: options.mcpUrl });
  }
  const accessToken = provider.tokens()?.access_token;
  if (!accessToken) {
    throw new FlamingoError("UNAUTHENTICATED", `No access token stored for ${options.mcpUrl}.`, {
      hint: "Run 'npx @semistrict/flamingo login', or pass an OAuth access token with --token / FLAMINGO_TOKEN.",
    });
  }
  return accessToken;
}
