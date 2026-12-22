import { auth, extractWWWAuthenticateParams, type AuthOptions, type AuthProvider } from "@modelcontextprotocol/client";
import { resolveBearerToken as readBearer } from "./auth/credentials.ts";
import { refreshDeviceLogin } from "./auth/device-login.ts";
import { CliOAuthProvider } from "./auth/oauth-provider.ts";
import type { CredentialStore } from "./auth/credential-store.ts";

interface Target {
  store: CredentialStore;
  mcpUrl: string;
  token: string | undefined;
}

async function refresh(target: Target, rejected: string, options: Partial<AuthOptions> = {}): Promise<string> {
  return target.store.withLock(async (store) => {
    const lockedTarget = { ...target, store };
    const provider = await CliOAuthProvider.load(store, target.mcpUrl);
    const current = provider.tokens()?.access_token;
    if (!current) return await readBearer(lockedTarget);
    if (current !== rejected) return current;
    const { deviceLogin, tokens } = await store.get(target.mcpUrl);
    if (deviceLogin && tokens?.refresh_token) {
      const fetchImpl = options.fetchFn as typeof globalThis.fetch | undefined;
      await refreshDeviceLogin({ mcpUrl: target.mcpUrl, store, fetch: fetchImpl }, tokens.refresh_token);
      return await readBearer(lockedTarget);
    }
    // The SDK saves the rotated pair through CredentialStore's atomic rename before returning.
    await auth(provider, { ...options, serverUrl: target.mcpUrl });
    return await readBearer(lockedTarget);
  });
}

/** Remember the token actually rejected, even if a peer refreshes before the 401 arrives. */
export async function resolveCredential(target: Target): Promise<AuthProvider> {
  if (target.token) return { token: async () => target.token };
  let access = await readBearer(target);
  return {
    token: async () => access,
    async onUnauthorized({ response, fetchFn }) {
      const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
      access = await refresh(target, access, { resourceMetadataUrl, scope, fetchFn });
    },
  };
}

/** Native endpoints retry their own requests after a rejected handshake or upload. */
export function nativeTokenResolver(target: Target) {
  let last: string | undefined;
  return async (options?: { refresh?: boolean }) => {
    if (options?.refresh && !target.token) {
      last = await refresh(target, last ?? await readBearer(target));
    } else {
      last = await readBearer(target);
    }
    return last;
  };
}
