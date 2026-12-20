import type { SharedApiCallPlan } from "../../dos/shared-api.ts";

const MIN_SCRUBBED_SECRET_LENGTH = 6;
const AUTH_SCHEME_PREFIX_RE = /^(?:bearer|basic|token|api[-_]?key)\s+(.+)$/i;

export function collectCredentialTokens(credentials: SharedApiCallPlan): string[] {
  const tokens = new Set<string>();
  const add = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed.length < MIN_SCRUBBED_SECRET_LENGTH) return;
    tokens.add(trimmed);
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) tokens.add(encoded);
    const formEncoded = new URLSearchParams([["k", trimmed]]).toString().slice(2);
    if (formEncoded !== trimmed) tokens.add(formEncoded);
  };

  for (const value of credentials.secretValues ?? []) {
    add(value);
    const schemeMatch = AUTH_SCHEME_PREFIX_RE.exec(value.trim());
    if (schemeMatch?.[1]) add(schemeMatch[1]);
  }
  if (credentials.awsSigV4) {
    add(credentials.awsSigV4.credentials.secretAccessKey);
    if (credentials.awsSigV4.credentials.sessionToken) {
      add(credentials.awsSigV4.credentials.sessionToken);
    }
  }
  return [...tokens];
}

export function headerContainsSecret(value: string, secretTokens: readonly string[]): boolean {
  if (secretTokens.length === 0) return false;
  const variants = [value];
  try {
    const uriDecoded = decodeURIComponent(value);
    if (uriDecoded !== value) variants.push(uriDecoded);
  } catch {
    // Malformed percent-encoding: fall back to raw/encoded token matching.
  }
  if (value.includes("+")) {
    try {
      const formDecoded = decodeURIComponent(value.replaceAll("+", " "));
      if (!variants.includes(formDecoded)) variants.push(formDecoded);
    } catch {
      // Malformed percent-encoding: ignore form-decoded variant.
    }
  }
  return secretTokens.some((token) => variants.some((variant) => variant.includes(token)));
}

/** The URL as logged: without the query parameters Flamingo added (they may hold credentials). */
export function loggedUrl(target: URL, addedQuery: Record<string, string>): string {
  const url = new URL(target);
  for (const name of Object.keys(addedQuery)) url.searchParams.delete(name);
  return url.href;
}
