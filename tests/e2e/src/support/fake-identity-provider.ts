import { createHash, randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";
import { LoopbackServer, SigningKey } from "./signing-server.ts";

const CLIENT_ID = "flamingo-e2e";

export interface Person {
  sub: string;
  name: string;
  /** Their organization and what they are in it; without one they are admin of their own. */
  org_id?: string;
  roles?: string[];
}

/**
 * An OpenID Connect provider people sign in to Flamingo with ("Pluggable
 * OIDC sign-in" in docs/auth-and-sessions.md). It asks nothing: whoever is sent there is `person`.
 */
export class FakeIdentityProvider {
  readonly #server: LoopbackServer;
  readonly #key = new SigningKey();
  /** What each authorization code was given out for. */
  readonly #codes = new Map<string, { nonce: string; challenge: string }>();

  private constructor(
    server: LoopbackServer,
    /** Who signs in next. */
    public person: Person,
  ) {
    this.#server = server;
    const { url } = server;
    server.onRequest(async (req, res) => {
      const json = (body: unknown, status = 200) =>
        void res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      const { pathname, searchParams } = new URL(req.url ?? "/", url);
      switch (pathname) {
        case "/.well-known/openid-configuration":
          return json({
            issuer: url,
            authorization_endpoint: `${url}/authorize`,
            token_endpoint: `${url}/token`,
            jwks_uri: `${url}/jwks.json`,
          });
        case "/jwks.json":
          return json(this.#key.jwks);
        case "/authorize": {
          const code = randomUUID();
          this.#codes.set(code, {
            nonce: searchParams.get("nonce") ?? "",
            challenge: searchParams.get("code_challenge") ?? "",
          });
          const back = new URL(searchParams.get("redirect_uri")!);
          back.searchParams.set("code", code);
          back.searchParams.set("state", searchParams.get("state") ?? "");
          return void res.writeHead(302, { Location: back.href }).end();
        }
        case "/token": {
          const form = new URLSearchParams(await text(req));
          const code = form.get("code") ?? "";
          const granted = this.#codes.get(code);
          this.#codes.delete(code);
          const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
          if (granted?.challenge !== challenge) return json({ error: "invalid_grant" }, 400);
          const claims = { iss: url, aud: CLIENT_ID, ...this.person, nonce: granted.nonce };
          return json({ id_token: this.#key.signJwt(claims, 3600), token_type: "Bearer", expires_in: 3600 });
        }
        default:
          return json({ error: "not_found" }, 404);
      }
    });
  }

  static async start(person: Person): Promise<FakeIdentityProvider> {
    return new FakeIdentityProvider(await LoopbackServer.start(), person);
  }

  /** The bindings of a Worker people sign in to with this provider. */
  get workerEnv(): Record<string, string> {
    return { SIGN_IN_PROVIDER: "oidc", OIDC_ISSUER: this.#server.url, OIDC_CLIENT_ID: CLIENT_ID };
  }

  stop(): Promise<void> {
    return this.#server.stop();
  }
}
