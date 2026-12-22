import { createRemoteJWKSet, customFetch } from "jose";
import { FlamingoError } from "@flamingo/protocol";
import { readBoundedBytes } from "../http.ts";

/**
 * A trusted issuer's public keys, from `<issuer>/.well-known/jwks.json`: kept for ten minutes, and
 * fetched again sooner for a key id they lack, though not twice within 30 seconds.
 */
const MAX_KEYS_BYTES = 64 * 1024;
/** Unanswered fetches do not count towards those 30 seconds: this bounds them too, per isolate. */
const FETCHES_PER_WINDOW = 6;
const FETCH_WINDOW_MS = 30_000;

type IssuerKeys = ReturnType<typeof createRemoteJWKSet>;

const keysByIssuer = new Map<string, IssuerKeys>();

/** `issuer` must be one the deployment lists: this is where its address is fetched. */
export function issuerKeys(issuer: string): IssuerKeys {
  let keys = keysByIssuer.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL("/.well-known/jwks.json", issuer), { [customFetch]: boundedFetch(issuer) });
    keysByIssuer.set(issuer, keys);
  }
  return keys;
}

function boundedFetch(issuer: string) {
  let fetches: number[] = [];
  return async (url: string, init: { headers: Headers; method: "GET"; redirect: "manual"; signal: AbortSignal }) => {
    const now = Date.now();
    fetches = fetches.filter((at) => now - at < FETCH_WINDOW_MS);
    if (fetches.length >= FETCHES_PER_WINDOW) throw unreachable(issuer);
    fetches.push(now);
    try {
      const res = await fetch(url, init);
      const body = res.status === 200 ? await readBoundedBytes(res.body, MAX_KEYS_BYTES) : null;
      if (body) return new Response(body as BodyInit);
    } catch {
      // Reported below.
    }
    throw unreachable(issuer);
  };
}

function unreachable(issuer: string): FlamingoError {
  return new FlamingoError("UPSTREAM_UNAVAILABLE", `The keys of ${issuer} could not be fetched.`, {
    hint: "Try again in a moment.",
  });
}
