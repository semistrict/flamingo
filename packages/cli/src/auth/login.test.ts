import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../cli.ts";
import { CredentialStore } from "./credential-store.ts";
import { resolveCredential } from "./credentials.ts";
import { login } from "./login.ts";
import { CliOAuthProvider } from "./oauth-provider.ts";

/** A protected resource (`/mcp`) and its OAuth 2.1 authorization server, as small as the flow needs. */
async function startFakeServer() {
  const codes = new Map<string, { challenge: string; redirectUri: string }>();
  const calls = { register: 0, token: [] as Record<string, string>[] };
  let origin = "";

  const readBody = async (req: IncomingMessage) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    return body;
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, origin);
    const json = (status: number, body: unknown) =>
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));

    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return json(200, { resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["data:read"] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (url.pathname === "/register" && req.method === "POST") {
      calls.register++;
      return json(201, { ...JSON.parse(await readBody(req)), client_id: `clt_${calls.register}` });
    }
    if (url.pathname === "/authorize") {
      // The user approves: redirect back with a code bound to the PKCE challenge.
      const code = `code_${codes.size + 1}`;
      const redirectUri = url.searchParams.get("redirect_uri")!;
      codes.set(code, { challenge: url.searchParams.get("code_challenge")!, redirectUri });
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state")!);
      return res.writeHead(302, { Location: back.toString() }).end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
      calls.token.push(params);
      const grant = codes.get(params.code ?? "");
      const challenge = createHash("sha256").update(params.code_verifier ?? "").digest("base64url");
      if (!grant || grant.challenge !== challenge || grant.redirectUri !== params.redirect_uri) {
        return json(400, { error: "invalid_grant" });
      }
      return json(200, { access_token: "flgo_tok", token_type: "Bearer", expires_in: 3600, refresh_token: "rt_1" });
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { mcpUrl: `${origin}/mcp`, calls, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** Plays the browser: follow the authorization server's redirect back to the CLI. */
const approveInBrowser = (url: URL) => void fetch(url);

describe("flamingo login", () => {
  let dir: string;
  let fake: Awaited<ReturnType<typeof startFakeServer>>;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "flamingo-login-"));
    fake = await startFakeServer();
  });
  afterEach(async () => {
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("registers, authorizes with PKCE through a loopback redirect, and stores the tokens privately", async () => {
    const store = new CredentialStore(dir);
    await login({ mcpUrl: fake.mcpUrl, store, showAuthorizationUrl: approveInBrowser });

    const stored = await store.get(fake.mcpUrl);
    expect(stored.tokens).toMatchObject({ access_token: "flgo_tok", refresh_token: "rt_1" });
    expect(stored.client).toMatchObject({ client_id: "clt_1", client_name: "Flamingo CLI" });
    expect((await stat(store.path)).mode & 0o777).toBe(0o600);
    expect(fake.calls.token[0]).toMatchObject({ grant_type: "authorization_code", client_id: "clt_1", resource: fake.mcpUrl });

    // Later commands use the stored sign-in.
    const credential = await resolveCredential({ mcpUrl: fake.mcpUrl, token: undefined, store });
    expect(credential).toBeInstanceOf(CliOAuthProvider);

    // Signing in again reuses the registration (same loopback port) but not the old tokens.
    await login({ mcpUrl: fake.mcpUrl, store, showAuthorizationUrl: approveInBrowser });
    expect(fake.calls.register).toBe(1);
    expect(fake.calls.token).toHaveLength(2);
  });

  it("rejects an authorization response that does not belong to this login", async () => {
    const store = new CredentialStore(dir);
    const forged = (url: URL) => {
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.search = "?code=code_x&state=forged";
      void fetch(back);
    };

    await expect(login({ mcpUrl: fake.mcpUrl, store, showAuthorizationUrl: forged })).rejects.toThrow(
      "does not match this login",
    );
    expect((await store.get(fake.mcpUrl)).tokens).toBeUndefined();
    expect(fake.calls.token).toEqual([]);
  });

  it("asks to sign in again instead of opening a browser outside login", async () => {
    const store = new CredentialStore(dir);
    const provider = await CliOAuthProvider.load(store, fake.mcpUrl);
    await expect(provider.redirectToAuthorization(new URL("https://auth.example/authorize"))).rejects.toThrow(
      "has expired",
    );
  });

  it("#16586 & #16581: login emits no SEP-2352 warning and saves --server to user config", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const serverOrigin = new URL(fake.mcpUrl).origin;
      const out: string[] = [];
      const err: string[] = [];
      const openedUrls: string[] = [];
      const code = await runCli(["login", "--server", serverOrigin], {
        io: {
          stdout: (m) => out.push(m),
          stderr: (m) => err.push(m),
          openUrl: (u) => {
            openedUrls.push(u);
            void fetch(u);
          },
          env: { FLAMINGO_CONFIG_DIR: dir },
          cwd: dir,
        },
      });
      expect(code).toBe(0);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(openedUrls).toHaveLength(1);
      expect(openedUrls[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/authorize\?/);

      const savedConfig = JSON.parse(await readFile(join(dir, "config.json"), "utf8")) as { server?: string };
      expect(savedConfig.server).toBe(serverOrigin);

      // Subsequent `flamingo status --offline` remembers the saved server and reports signedIn: true.
      const statusOut: string[] = [];
      const statusCode = await runCli(["status", "--offline"], {
        io: {
          stdout: (m) => statusOut.push(m),
          stderr: () => {},
          env: { FLAMINGO_CONFIG_DIR: dir },
          cwd: dir,
        },
      });
      expect(statusCode).toBe(0);
      const status = JSON.parse(statusOut.join("\n")) as {
        server: { value: string; source: string };
        auth: { signedIn: boolean };
      };
      expect(status.server).toEqual({ value: serverOrigin, source: "user" });
      expect(status.auth.signedIn).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
