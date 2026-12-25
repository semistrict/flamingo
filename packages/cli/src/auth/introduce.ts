import type { CredentialStore } from "./credential-store.ts";

export interface SignedInAs {
  account: string | null;
  organization: string | null;
}

const ANSWER_TIMEOUT_MS = 5_000;

/**
 * Tell the server who just signed in, and learn who it takes them for. An access token often names
 * neither the user nor their organization; the ID token of the same sign-in does, and without it
 * the organization would go by a placeholder until someone signs in to the Console. A courtesy to
 * the user, so whatever goes wrong only leaves the names out.
 */
export async function introduceSignIn(
  mcpUrl: string,
  store: CredentialStore,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<SignedInAs> {
  const { tokens } = await store.get(mcpUrl);
  // Servers take an ID token only from the sign-in clients they know.
  for (const token of [tokens?.id_token, tokens?.access_token]) {
    if (!token) continue;
    const me = await whoAmI(mcpUrl, token, fetchImpl).catch(() => null);
    if (me) return me;
  }
  return { account: null, organization: null };
}

async function whoAmI(mcpUrl: string, token: string, fetchImpl: typeof globalThis.fetch): Promise<SignedInAs | null> {
  const res = await fetchImpl(new URL("/auth/me", mcpUrl), {
    headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const me = (await res.json()) as {
    user?: { claims?: { email?: unknown; name?: unknown } };
    org?: { name?: unknown };
  };
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  return { account: text(me.user?.claims?.email) ?? text(me.user?.claims?.name), organization: text(me.org?.name) };
}
