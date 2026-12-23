import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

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
  readonly #server: Server;
  readonly #kid = randomUUID();
  readonly #keys = generateKeyPairSync("ed25519");

  private constructor(server: Server) {
    this.#server = server;
    this.url = `http://localhost:${(server.address() as AddressInfo).port}`;
    server.on("request", (req, res) => {
      if (req.url !== "/.well-known/jwks.json") return void res.writeHead(404).end();
      const key = { ...this.#keys.publicKey.export({ format: "jwk" }), kid: this.#kid, alg: "EdDSA", use: "sig" };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ keys: [key] }));
    });
  }

  static async start(port = 0): Promise<FakeIssuer> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "localhost", resolve);
    });
    return new FakeIssuer(server);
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
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: this.url, aud: audience, sub, name, org, iat: now, nbf: now, exp: now + 300, jti: randomUUID() };
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const signed = `${part({ alg: "EdDSA", typ: "JWT", kid: this.#kid })}.${part(claims)}`;
    return `${signed}.${sign(null, Buffer.from(signed), this.#keys.privateKey).toString("base64url")}`;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }
}
