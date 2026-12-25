import { createHash } from "node:crypto";
import { LoopbackServer, SigningKey } from "./signing-server.ts";

/** Somebody signed in to the app around Flamingo's pages, as a member of one of its organizations. */
export interface VouchedPerson {
  sub: string;
  name: string;
  org: { id: string; name: string; role: "admin" | "member" };
}

/**
 * An app's server that vouches for its users ("Trusted issuers" in docs/auth-and-sessions.md): its
 * public key, and the assertions it signs. For a Worker on this machine with it in `TRUSTED_ISSUERS`.
 */
export class FakeIssuer {
  readonly url: string;
  readonly #server: LoopbackServer;
  readonly #key = new SigningKey();

  private constructor(server: LoopbackServer) {
    this.#server = server;
    this.url = server.url;
    server.onRequest((req, res) => {
      if (req.url !== "/.well-known/jwks.json") return void res.writeHead(404).end();
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(this.#key.jwks));
    });
  }

  static async start(port?: number): Promise<FakeIssuer> {
    return new FakeIssuer(await LoopbackServer.start(port));
  }

  /** Flamingo's id for one of this issuer's organizations: both sides work it out for themselves. */
  organizationId(id: string): string {
    return `org_${this.#digest(`org|${id}`).slice(0, 20)}`;
  }

  /** Flamingo's id for one of this issuer's users. */
  userId({ sub }: VouchedPerson): string {
    return `usr_${this.#digest(sub).slice(0, 24)}`;
  }

  #digest(name: string): string {
    return createHash("sha256").update(`${this.url}|${name}`).digest("hex");
  }

  /** `person`, vouched for to `audience` (one use of Flamingo) for five minutes. */
  assertion({ sub, name, org }: VouchedPerson, audience: string): string {
    return this.#key.signJwt({ iss: this.url, aud: audience, sub, name, org });
  }

  stop(): Promise<void> {
    return this.#server.stop();
  }
}
