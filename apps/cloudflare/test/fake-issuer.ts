import { SELF } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";
import { deriveOrgId, deriveUserId } from "../src/identity-ids.ts";
import { APP_ORIGIN } from "./fake-bouncer.ts";

/** The first of `TRUSTED_ISSUERS` in `vitest.config.ts`. */
export const ISSUER = "https://d7.semistrict.com";
export const EMBED_AUDIENCE = `${APP_ORIGIN}/v1/embed`;
export const TOKEN_AUDIENCE = `${APP_ORIGIN}/oauth/token`;

/** Somebody signed in to an app that vouches for its users, as a member of one of its organizations. */
export interface Vouched {
  sub: string;
  name?: string;
  org: { id: string; name?: string; role: "admin" | "member" };
}

/** An app that vouches for its users: its key set, and the assertions it signs. */
export class FakeIssuer {
  readonly url: string;
  /** The address of each request for its keys. */
  readonly keyRequests: string[] = [];
  /** Every other request that would have left Flamingo while installed: there should be none. */
  readonly strays: string[] = [];
  /** What it answers for its keys instead of them, if anything. */
  answer: (() => Response) | null = null;
  #kid = "key-1";
  #key: Promise<{ privateKey: CryptoKey; jwk: JWK }> = newKey();

  constructor(url: string) {
    this.url = url;
  }

  rotate(): void {
    this.#kid = `key-${crypto.randomUUID()}`;
    this.#key = newKey();
  }

  /** Vouch for `who` to `audience` for five minutes. `claims` and `header` replace what it would say. */
  async assertion(
    who: Vouched,
    audience: string,
    { claims = {}, header = {}, key }: { claims?: Record<string, unknown>; header?: Record<string, unknown>; key?: CryptoKey | Uint8Array } = {},
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: this.url,
      aud: audience,
      ...who,
      iat: now,
      nbf: now,
      exp: now + 300,
      jti: crypto.randomUUID(),
      ...claims,
    };
    return new SignJWT(payload as never)
      .setProtectedHeader({ alg: "EdDSA", typ: "JWT", kid: this.#kid, ...header } as never)
      .sign(key ?? (await this.#key).privateKey);
  }

  async publicJwk(): Promise<JWK> {
    return { ...(await this.#key).jwk, kid: this.#kid, alg: "EdDSA", use: "sig" };
  }

  /** Answer for this issuer and for the Worker itself, and for nobody else; returns the restore function. */
  install(): () => void {
    this.keyRequests.length = this.strays.length = 0;
    this.answer = null;
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.startsWith(`${APP_ORIGIN}/`)) return SELF.fetch(request);
      if (request.url !== `${this.url}/.well-known/jwks.json`) {
        this.strays.push(request.url);
        throw new TypeError(`Unexpected request to ${request.url}`);
      }
      this.keyRequests.push(request.url);
      return this.answer?.() ?? Response.json({ keys: [await this.publicJwk()] });
    }) as typeof fetch;
    return () => {
      globalThis.fetch = original;
    };
  }
}

async function newKey() {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  return { privateKey, jwk: await exportJWK(publicKey) };
}

/** What stands in for {@link ISSUER} in every test: the Worker keeps its keys from one to the next. */
export const fakeIssuer = new FakeIssuer(ISSUER);

/** The ids Flamingo gives `who`. */
export async function idsOf(who: Vouched, issuer = ISSUER): Promise<{ uid: string; orgId: string }> {
  const [uid, orgId] = await Promise.all([deriveUserId(issuer, who.sub), deriveOrgId(issuer, `org|${who.org.id}`)]);
  return { uid, orgId };
}

/** `POST /oauth/token` with an assertion. */
export function exchange(assertion: string): Promise<Response> {
  return SELF.fetch(`${APP_ORIGIN}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
}

/** An access token for `who`'s agent. */
export async function agentToken(who: Vouched): Promise<string> {
  const res = await exchange(await fakeIssuer.assertion(who, TOKEN_AUDIENCE));
  if (res.status !== 200) throw new Error(`no token: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

/** Call an MCP tool with `token`; rejects with its error's code and message. */
export async function callTool<T = Record<string, unknown>>(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<T> {
  const res = await SELF.fetch(`${APP_ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`${res.status} ${text}`);
  const json = text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
  const { result, error } = JSON.parse(json) as {
    result?: { isError?: boolean; content: Array<{ text: string }> };
    error?: { message: string };
  };
  if (!result || result.isError) throw new Error(result?.content[0]?.text ?? error?.message);
  return JSON.parse(result.content[0]!.text) as T;
}
