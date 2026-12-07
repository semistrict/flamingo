import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { FakeAws, type FakeKeyState } from "@flamingo/fake-aws";

/**
 * The fake AWS STS and KMS (`@flamingo/fake-aws`) served over HTTP to a Worker built in `e2e` mode,
 * which sends what it would send to `https://<service>.<region>.amazonaws.com/<path>` to
 * `<AWS_ENDPOINT_OVERRIDE>/<service>.<region>.amazonaws.com/<path>` (`apps/cloudflare/src/aws-endpoint.ts`).
 * STS verifies each web identity token against the issuer's published discovery document and JWKS,
 * fetched over HTTP from the issuer (the Worker), as AWS does.
 */
export class FakeAwsServer {
  readonly aws = new FakeAws({ fetchIssuer: (url) => fetch(url) });
  readonly #server: Server;
  #url = "";

  private constructor() {
    this.#server = createServer((req, res) => void this.#serve(req, res));
  }

  static async start(): Promise<FakeAwsServer> {
    const server = new FakeAwsServer();
    await new Promise<void>((resolve) => server.#server.listen(0, "127.0.0.1", resolve));
    const { port } = server.#server.address() as { port: number };
    server.#url = `http://127.0.0.1:${port}`;
    return server;
  }

  /** The value of the Worker's `AWS_ENDPOINT_OVERRIDE`. */
  get url(): string {
    return this.#url;
  }

  /** A new KMS key, and a role trusting `issuer`'s tokens for `orgId`, in the fake account. */
  async customerKey(orgId: string, issuer: string, region = "eu-west-1"): Promise<{ keyArn: string; roleArn: string }> {
    const keyArn = `arn:aws:kms:${region}:111122223333:key/${crypto.randomUUID()}`;
    const roleArn = `arn:aws:iam::111122223333:role/flamingo-${orgId}`;
    await this.aws.addKey(keyArn);
    this.aws.roles.set(roleArn, { issuer, subject: `org:${orgId}`, audience: "sts.amazonaws.com" });
    return { keyArn, roleArn };
  }

  setKeyState(keyArn: string, state: FakeKeyState): void {
    this.aws.setKeyState(keyArn, state);
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // `/<host>/<path>`: the request as it was addressed to AWS.
      const [, host = "", ...rest] = (req.url ?? "/").split("/");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(name, value);
        else if (Array.isArray(value)) headers.set(name, value.join(", "));
      }
      const request = new Request(`https://${host}/${rest.join("/")}`, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
      });
      const response = (await this.aws.handle(request)) ?? new Response(`Not an AWS host: ${host}`, { status: 404 });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(String(err));
    }
  }
}
