import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** An Ed25519 key that signs JWTs, and publishes how to check them. */
export class SigningKey {
  readonly #kid = randomUUID();
  readonly #keys = generateKeyPairSync("ed25519");

  /** The public half, as a JSON Web Key Set. */
  get jwks(): { keys: object[] } {
    return { keys: [{ ...this.#keys.publicKey.export({ format: "jwk" }), kid: this.#kid, alg: "EdDSA", use: "sig" }] };
  }

  /** A JWT of `claims`, valid from now for `ttlSec`. */
  signJwt(claims: Record<string, unknown>, ttlSec = 300): string {
    const now = Math.floor(Date.now() / 1000);
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const payload = { iat: now, nbf: now, exp: now + ttlSec, jti: randomUUID(), ...claims };
    const signed = `${part({ alg: "EdDSA", typ: "JWT", kid: this.#kid })}.${part(payload)}`;
    return `${signed}.${sign(null, Buffer.from(signed), this.#keys.privateKey).toString("base64url")}`;
  }
}

/** An HTTP server on this machine, on `port` or a free one. */
export class LoopbackServer {
  readonly url: string;
  readonly #server: Server;

  private constructor(server: Server) {
    this.#server = server;
    this.url = `http://localhost:${(server.address() as AddressInfo).port}`;
  }

  static async start(port = 0): Promise<LoopbackServer> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "localhost", resolve);
    });
    return new LoopbackServer(server);
  }

  onRequest(listener: RequestListener): void {
    this.#server.on("request", listener);
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }
}
