import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import {
  createMlDsa65TestKey,
  signMlDsa65TestJwt,
  toB64Url,
} from "../../../../apps/cloudflare/test/ml-dsa-jwt.ts";

/** Someone who can sign in, and the one organization they are in. */
export interface FakePerson {
  sub: string;
  name: string;
  org: { id: string; name: string };
}

/**
 * A stand-in for Bouncer over HTTP, for real sign-ins in a real browser: its sign-in page lists its
 * people, and a click signs in as one of them. It trusts whoever calls it (the Worker's tests check
 * client assertions, `apps/cloudflare/test/fake-bouncer.ts`), so it is for local use only.
 */
export class FakeBouncer {
  readonly #people: FakePerson[];
  readonly #codes = new Map<string, FakePerson>();
  readonly #refreshTokens = new Map<string, FakePerson>();
  readonly #signing = createMlDsa65TestKey("e2e-sig");
  readonly #encryption = ml_kem768.keygen();
  readonly #server: Server;

  private constructor(people: FakePerson[]) {
    this.#people = people;
    this.#server = createServer((req, res) => {
      this.#handle(req, res).catch((err: unknown) => {
        res.writeHead(500).end(String(err));
      });
    });
  }

  static async start(people: FakePerson[], port = 0): Promise<FakeBouncer> {
    const bouncer = new FakeBouncer(people);
    await new Promise<void>((resolve, reject) => {
      bouncer.#server.once("error", reject);
      bouncer.#server.listen(port, "127.0.0.1", resolve);
    });
    return bouncer;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const json = (body: unknown, status = 200) =>
      void res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    const { pathname } = url;
    if (pathname === "/.well-known/jwks.json") {
      const pub = toB64Url(this.#encryption.publicKey);
      return json({ keys: [this.#signing.jwk, { kty: "AKP", alg: "ML-KEM-768", use: "enc", kid: "e2e-kem", pub }] });
    }
    if (pathname === "/oauth/authorize") return this.#authorize(url, res);
    if (pathname === "/oauth/private-app") return json({});
    if (pathname === "/oauth/token") return this.#token(new URLSearchParams(await bodyOf(req)), json);
    if (pathname === "/oauth/revoke") return json({});
    const members = /^\/api\/v1\/orgs\/([^/]+)\/members$/.exec(pathname);
    if (members) {
      const inOrg = this.#people.filter((p) => p.org.id === members[1]);
      return json({
        data: inOrg.map((p) => ({ id: `mem_${p.sub}`, user_sub: p.sub, status: "active", roles: [{ slug: "member" }] })),
      });
    }
    json({ error: { code: "not_found", message: `${req.method} ${pathname}` } }, 404);
  }

  #authorize(url: URL, res: ServerResponse): void {
    const redirectUri = new URL(url.searchParams.get("redirect_uri") ?? "");
    const links = this.#people.map((person) => {
      const code = randomBytes(12).toString("hex");
      this.#codes.set(code, person);
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      return `<p><a href="${back.href.replaceAll("&", "&amp;")}">Continue as ${person.name}</a> (${person.org.name})</p>`;
    });
    res
      .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      .end(`<!doctype html><title>Sign in (local stand-in)</title><h1>Who are you?</h1>${links.join("")}`);
  }

  #token(form: URLSearchParams, json: (body: unknown, status?: number) => void): void {
    const grant = form.get("grant_type");
    if (grant === "client_credentials") {
      return json({ access_token: `bapp_${randomBytes(12).toString("hex")}`, token_type: "Bearer", expires_in: 600 });
    }
    const person =
      grant === "authorization_code"
        ? this.#codes.get(form.get("code") ?? "")
        : this.#refreshTokens.get(form.get("refresh_token") ?? "");
    if (!person) return json({ error: "invalid_grant" }, 400);
    const refreshToken = `rt_${randomBytes(12).toString("hex")}`;
    this.#refreshTokens.set(refreshToken, person);
    const idToken = signMlDsa65TestJwt(
      this.#signing.secretKey,
      { typ: "JWT", kid: this.#signing.kid },
      {
        iss: this.url,
        aud: form.get("client_id"),
        sub: person.sub,
        name: person.name,
        org_id: person.org.id,
        org_name: person.org.name,
        role: "member",
        roles: ["member"],
        permissions: ["db:manage"],
      },
    );
    json({
      id_token: idToken,
      access_token: `at_${randomBytes(12).toString("hex")}`,
      refresh_token: refreshToken,
      token_type: "Bearer",
      expires_in: 3600,
    });
  }
}

async function bodyOf(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += String(chunk);
  return body;
}
