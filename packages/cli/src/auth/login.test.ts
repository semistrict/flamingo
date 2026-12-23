import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../cli.ts";
import { CredentialStore } from "./credential-store.ts";
import { nativeTokenResolver, resolveCredential } from "../auth.ts";
import { login } from "./login.ts";
import { CliOAuthProvider } from "./oauth-provider.ts";

/** A protected resource (`/mcp`) and its OAuth 2.1 authorization server, as small as the flow needs. */
async function startFakeServer(options?: { flamingoClientId?: string; scopesSupported?: string[] }) {
  const codes = new Map<string, { challenge: string; redirectUri: string }>();
  const challenges = new Map<string, { salt: string; difficulty: number; clientId: string }>();
  let activeRefreshToken = "rt_1";
  let refreshCount = 0;
  const calls = {
    register: 0,
    authorize: [] as Record<string, string>[],
    token: [] as Record<string, string>[],
    temporaryChallenge: [] as Record<string, unknown>[],
    temporaryProvision: [] as Record<string, unknown>[],
  };
  let origin = "";

  const hasLeadingZeroBits = (hash: Buffer, bits: number) => {
    const fullBytes = Math.floor(bits / 8);
    for (let i = 0; i < fullBytes; i++) if (hash[i] !== 0) return false;
    const rem = bits % 8;
    if (rem > 0 && (hash[fullBytes]! & (0xff << (8 - rem))) !== 0) return false;
    return true;
  };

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
      return json(200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: options?.scopesSupported ?? ["data:read"],
        ...(options?.flamingoClientId ? { flamingo_client_id: options.flamingoClientId } : {}),
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/openid-configuration") {
      return json(200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        temporary_account_challenge_endpoint: `${origin}/oauth/temporary/challenge`,
        temporary_account_endpoint: `${origin}/oauth/temporary`,
        jwks_uri: `${origin}/.well-known/jwks.json`,
        userinfo_endpoint: `${origin}/oauth/userinfo`,
        revocation_endpoint: `${origin}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        subject_types_supported: ["pairwise"],
        id_token_signing_alg_values_supported: ["ML-DSA-65"],
        scopes_supported: ["openid", "offline_access"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        claims_supported: ["sub", "temporary", "temporary_expires_at"],
      });
    }
    if (url.pathname === "/oauth/temporary/challenge" && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      calls.temporaryChallenge.push(body);
      const token = `ch_${calls.temporaryChallenge.length}`;
      const salt = `salt_${calls.temporaryChallenge.length}`;
      const difficulty = 4;
      challenges.set(token, { salt, difficulty, clientId: String(body.client_id ?? "") });
      return json(200, { challenge: token, algorithm: "sha256", salt, difficulty, expires_in: 300 });
    }
    if (url.pathname === "/oauth/temporary" && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      calls.temporaryProvision.push(body);
      const entry = challenges.get(String(body.challenge ?? ""));
      if (!entry || entry.clientId !== body.client_id) {
        return json(400, { error: "invalid_challenge", error_description: "Unknown or mismatched challenge." });
      }
      challenges.delete(String(body.challenge ?? ""));
      const digest = createHash("sha256").update(`${entry.salt}:${String(body.solution ?? "")}`).digest();
      if (!hasLeadingZeroBits(digest, entry.difficulty)) {
        return json(400, { error: "invalid_pow", error_description: "Proof-of-work solution did not meet difficulty." });
      }
      const expiresAtSec = Math.floor(Date.now() / 1000) + 3600;
      return json(200, {
        access_token: `bat_temp_${calls.temporaryProvision.length}`,
        token_type: "Bearer",
        expires_in: 3600,
        scope: String(body.scope ?? "openid offline_access"),
        refresh_token: `brt_temp_${calls.temporaryProvision.length}`,
        temporary: true,
        temporary_expires_at: expiresAtSec,
        claim_url: `${origin}/claim?token=clm_${calls.temporaryProvision.length}`,
        org_id: `org_temp_${calls.temporaryProvision.length}`,
      });
    }
    if (url.pathname === "/register" && req.method === "POST") {
      calls.register++;
      return json(201, { ...JSON.parse(await readBody(req)), client_id: `clt_${calls.register}` });
    }
    if (url.pathname === "/authorize") {
      calls.authorize.push(Object.fromEntries(url.searchParams.entries()));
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
      if (params.grant_type === "refresh_token") {
        // Single-use refresh token rotation: reusing an already-rotated token fails with invalid_grant.
        if (params.refresh_token !== activeRefreshToken) {
          return json(400, { error: "invalid_grant", error_description: "Refresh token already used." });
        }
        refreshCount++;
        activeRefreshToken = `rt_rotated_${refreshCount}`;
        return json(200, {
          access_token: `flgo_refreshed_${refreshCount}`,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: activeRefreshToken,
        });
      }
      const grant = codes.get(params.code ?? "");
      const challenge = createHash("sha256").update(params.code_verifier ?? "").digest("base64url");
      if (!grant || grant.challenge !== challenge || grant.redirectUri !== params.redirect_uri) {
        return json(400, { error: "invalid_grant" });
      }
      activeRefreshToken = "rt_1";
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

  it("only requests connection management on opt-in, including on re-login", async () => {
    const store = new CredentialStore(dir);
    for (const connections of [false, true, false]) {
      let scopes: string[] = [];
      await login({ mcpUrl: fake.mcpUrl, store, connections, showAuthorizationUrl(url) {
        scopes = url.searchParams.get("scope")!.split(" ");
        approveInBrowser(url);
      } });
      expect(scopes.includes("connections:manage")).toBe(connections);
    }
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
    expect(await credential.token()).toBe("flgo_tok");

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

  it("always requires an explicit base URL at login (never defaults or reuses saved config) and always saves it", async () => {
    const serverOrigin = new URL(fake.mcpUrl).origin;

    // 1. Fresh config dir: `login` and `login --temporary` fail without an explicit base URL.
    const noUrlErr: string[] = [];
    expect(
      await runCli(["login"], {
        io: { stdout: () => {}, stderr: (m) => noUrlErr.push(m), env: { FLAMINGO_CONFIG_DIR: dir }, cwd: dir },
      }),
    ).toBe(1);
    expect(noUrlErr.join("\n")).toContain("Missing explicit server URL");

    const noUrlTempErr: string[] = [];
    expect(
      await runCli(["login", "--temporary"], {
        io: { stdout: () => {}, stderr: (m) => noUrlTempErr.push(m), env: { FLAMINGO_CONFIG_DIR: dir }, cwd: dir },
      }),
    ).toBe(1);
    expect(noUrlTempErr.join("\n")).toContain("Missing explicit server URL");

    // 2. Rejects invalid URLs and rejects passing both positional URL and --server.
    const badUrlErr: string[] = [];
    expect(
      await runCli(["login", "--server", "not-a-url"], {
        io: { stdout: () => {}, stderr: (m) => badUrlErr.push(m), env: { FLAMINGO_CONFIG_DIR: dir }, cwd: dir },
      }),
    ).toBe(1);
    expect(badUrlErr.join("\n")).toContain("Invalid server URL");

    const bothErr: string[] = [];
    expect(
      await runCli(["login", serverOrigin, "--server", serverOrigin], {
        io: { stdout: () => {}, stderr: (m) => bothErr.push(m), env: { FLAMINGO_CONFIG_DIR: dir }, cwd: dir },
      }),
    ).toBe(1);
    expect(bothErr.join("\n")).toContain("not both");

    // 3. Explicit URL via FLAMINGO_URL succeeds (stripping trailing slash) and saves to user config.
    const envLoginErr: string[] = [];
    expect(
      await runCli(["login"], {
        io: {
          stdout: () => {},
          stderr: (m) => envLoginErr.push(m),
          openUrl: (u) => { void fetch(u); },
          env: { FLAMINGO_CONFIG_DIR: dir, FLAMINGO_URL: `${serverOrigin}/` },
          cwd: dir,
        },
      }),
    ).toBe(0);
    expect(envLoginErr.join("\n")).toContain("(saved as default server)");
    expect(JSON.parse(await readFile(join(dir, "config.json"), "utf8"))).toEqual({ server: serverOrigin });

    // 4. Even after server is saved in user config (and .flamingo.json), `login` still requires an explicit URL.
    await writeFile(join(dir, ".flamingo.json"), JSON.stringify({ server: serverOrigin }), "utf8");
    const reloginErr: string[] = [];
    expect(
      await runCli(["login"], {
        io: { stdout: () => {}, stderr: (m) => reloginErr.push(m), env: { FLAMINGO_CONFIG_DIR: dir }, cwd: dir },
      }),
    ).toBe(1);
    expect(reloginErr.join("\n")).toContain("Missing explicit server URL");
    expect(reloginErr.join("\n")).toContain(`--server ${serverOrigin}`);

    // 5. Positional server URL works and saves normalized URL to user config.
    const posConfigDir = await mkdtemp(join(tmpdir(), "flamingo-login-pos-"));
    try {
      expect(
        await runCli(["login", `${serverOrigin}/`], {
          io: {
            stdout: () => {},
            stderr: () => {},
            openUrl: (u) => { void fetch(u); },
            env: { FLAMINGO_CONFIG_DIR: posConfigDir },
            cwd: posConfigDir,
          },
        }),
      ).toBe(0);
      expect(JSON.parse(await readFile(join(posConfigDir, "config.json"), "utf8"))).toEqual({ server: serverOrigin });

      // 6. Temporary login via FLAMINGO_URL also saves the base URL to user config.
      const tempConfigDir = await mkdtemp(join(tmpdir(), "flamingo-login-temp-"));
      try {
        expect(
          await runCli(["login", "--temporary"], {
            io: {
              stdout: () => {},
              stderr: () => {},
              env: { FLAMINGO_CONFIG_DIR: tempConfigDir, FLAMINGO_URL: `${serverOrigin}/` },
              cwd: tempConfigDir,
            },
          }),
        ).toBe(0);
        expect(JSON.parse(await readFile(join(tempConfigDir, "config.json"), "utf8"))).toEqual({ server: serverOrigin });
      } finally {
        await rm(tempConfigDir, { recursive: true, force: true });
      }
    } finally {
      await rm(posConfigDir, { recursive: true, force: true });
    }
  });

  it("provisions a temporary workspace with `flamingo login --temporary`, refuses overwrite without --force, and surfaces claim status", async () => {
    const serverOrigin = new URL(fake.mcpUrl).origin;
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      ["login", "--temporary", "--server", serverOrigin, "--workspace-name", "Scratch App"],
      {
        io: {
          stdout: (m) => out.push(m),
          stderr: (m) => err.push(m),
          env: { FLAMINGO_CONFIG_DIR: dir },
          cwd: dir,
        },
      },
    );
    expect(code).toBe(0);
    expect(fake.calls.temporaryChallenge).toEqual([{ client_id: serverOrigin }]);
    expect(fake.calls.temporaryProvision).toHaveLength(1);
    expect(fake.calls.temporaryProvision[0]).toMatchObject({
      client_id: serverOrigin,
      resource: fake.mcpUrl,
      workspace_name: "Scratch App",
      agent_name: "Flamingo CLI",
      return_uri: `${serverOrigin}/`,
    });

    const parsedOut = JSON.parse(out.join("\n")) as {
      server: string;
      temporary: boolean;
      claimUrl: string;
      expiresAt: string;
      bouncerOrgId: string;
    };
    expect(parsedOut.server).toBe(serverOrigin);
    expect(parsedOut.temporary).toBe(true);
    expect(parsedOut.claimUrl).toBe(`${serverOrigin}/claim?token=clm_1`);
    expect(parsedOut.bouncerOrgId).toBe("org_temp_1");
    expect(err.join("\n")).toContain("Solving proof-of-work challenge");
    expect(err.join("\n")).toContain(parsedOut.claimUrl);

    const store = new CredentialStore(dir);
    const stored = await store.get(fake.mcpUrl);
    expect(stored.tokens).toMatchObject({ access_token: "bat_temp_1", refresh_token: "brt_temp_1" });
    expect(stored.client).toEqual({ client_id: serverOrigin, redirect_uris: [] });
    expect(stored.temporary).toMatchObject({
      claimUrl: parsedOut.claimUrl,
      bouncerOrgId: "org_temp_1",
      clientId: serverOrigin,
    });
    expect((await stat(store.path)).mode & 0o777).toBe(0o600);

    // Refuses to overwrite existing credentials without --force.
    const dupErr: string[] = [];
    const dupCode = await runCli(["login", "--temporary", "--server", serverOrigin], {
      io: {
        stdout: () => {},
        stderr: (m) => dupErr.push(m),
        env: { FLAMINGO_CONFIG_DIR: dir },
        cwd: dir,
      },
    });
    expect(dupCode).toBe(1);
    expect(dupErr.join("\n")).toContain("Already signed in");

    // Offline status reports temporary metadata + claimUrl.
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
      auth: { signedIn: boolean; temporary?: boolean; claimUrl?: string; expiresAt?: string };
    };
    expect(status.auth).toMatchObject({
      signedIn: true,
      temporary: true,
      claimUrl: parsedOut.claimUrl,
      expiresAt: parsedOut.expiresAt,
    });

    // Passing --force replaces the temporary workspace with a fresh one.
    const forceOut: string[] = [];
    const forceCode = await runCli(["login", "--temporary", "--force", "--server", serverOrigin], {
      io: {
        stdout: (m) => forceOut.push(m),
        stderr: () => {},
        env: { FLAMINGO_CONFIG_DIR: dir },
        cwd: dir,
      },
    });
    expect(forceCode).toBe(0);
    expect(JSON.parse(forceOut.join("\n")).claimUrl).toBe(`${serverOrigin}/claim?token=clm_2`);
    expect((await store.get(fake.mcpUrl)).tokens?.access_token).toBe("bat_temp_2");
  });

  it("discovers private-app client_id from /.well-known/bouncer.json when RFC 9728 metadata is absent", async () => {
    const privatePubKey = Buffer.alloc(1952, 7).toString("base64url");
    let privateOrigin = "";
    const privateAppServer: Server = createServer((req, res) => {
      const url = new URL(req.url!, privateOrigin);
      if (url.pathname === "/.well-known/bouncer.json") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            origin: privateOrigin,
            keys: [{ kid: "pq_test", alg: "ML-DSA-65", use: "sig", public_key: privatePubKey }],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => privateAppServer.listen(0, "127.0.0.1", resolve));
    privateOrigin = `http://127.0.0.1:${(privateAppServer.address() as AddressInfo).port}`;

    try {
      const issuerOrigin = new URL(fake.mcpUrl).origin;
      const out: string[] = [];
      const code = await runCli(["login", "--temporary", "--server", privateOrigin], {
        io: {
          stdout: (m) => out.push(m),
          stderr: () => {},
          env: { FLAMINGO_CONFIG_DIR: dir, BOUNCER_ISSUER: issuerOrigin },
          cwd: dir,
        },
      });
      expect(code).toBe(0);
      expect(fake.calls.temporaryProvision).toHaveLength(1);
      expect(String(fake.calls.temporaryProvision[0]?.client_id)).toMatch(/^urn:bouncer:private:[A-Za-z0-9_-]{43}$/);
      expect(fake.calls.temporaryProvision[0]?.resource).toBeUndefined();
      expect(fake.calls.temporaryProvision[0]?.return_uri).toBe(`${privateOrigin}/`);
    } finally {
      await new Promise((resolve) => privateAppServer.close(resolve));
    }
  });

  it("serializes concurrent OAuth refreshes so single-use refresh tokens only hit /token once", async () => {
    const store = new CredentialStore(dir);
    await login({ mcpUrl: fake.mcpUrl, store, showAuthorizationUrl: approveInBrowser });
    expect(fake.calls.token).toHaveLength(1);

    const credA = await resolveCredential({ mcpUrl: fake.mcpUrl, token: undefined, store: new CredentialStore(dir) });
    const credB = await resolveCredential({ mcpUrl: fake.mcpUrl, token: undefined, store: new CredentialStore(dir) });
    expect(await credA.token()).toBe("flgo_tok");
    expect(await credB.token()).toBe("flgo_tok");

    const unauthorized = {
      response: new Response(null, { status: 401 }),
      serverUrl: new URL(fake.mcpUrl),
      fetchFn: fetch,
    };
    await Promise.all([credA.onUnauthorized!(unauthorized), credB.onUnauthorized!(unauthorized)]);

    expect(await credA.token()).toBe("flgo_refreshed_1");
    expect(await credB.token()).toBe("flgo_refreshed_1");
    const refreshCalls = fake.calls.token.filter((p) => p.grant_type === "refresh_token");
    expect(refreshCalls).toHaveLength(1);
    expect((await store.get(fake.mcpUrl)).tokens).toMatchObject({
      access_token: "flgo_refreshed_1",
      refresh_token: "rt_rotated_1",
    });
    expect(await readdir(dir)).toEqual(["credentials.json"]);
  });

  it("recovers a stale abandoned lock and writes credentials atomically without leftover temp files", async () => {
    const store = new CredentialStore(dir);
    await login({ mcpUrl: fake.mcpUrl, store, showAuthorizationUrl: approveInBrowser });

    // Plant a stale lock left behind by a crashed process (dead PID, >30s old)
    const lockDir = `${store.path}.lock`;
    await mkdir(lockDir, { mode: 0o700 });
    const staleMarker = join(lockDir, "2147483647.stale");
    await writeFile(staleMarker, JSON.stringify({ pid: 2147483647, createdAt: 0 }), { mode: 0o600 });
    await utimes(staleMarker, 0, 0);

    const resolver = nativeTokenResolver({ mcpUrl: fake.mcpUrl, token: undefined, store: new CredentialStore(dir) });
    expect(await resolver({ refresh: true })).toBe("flgo_refreshed_1");

    // Concurrent atomic writes preserve valid JSON, 0o600 permissions, and leave no .tmp or .lock artifacts
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        new CredentialStore(dir).update(`https://srv-${i}.example/mcp`, (cur) => ({
          ...cur,
          tokens: { access_token: `tok_${i}`, token_type: "Bearer" },
        })),
      ),
    );
    const entries = await readdir(dir);
    expect(entries).toEqual(["credentials.json"]);
    expect((await stat(store.path)).mode & 0o777).toBe(0o600);
    const raw = JSON.parse(await readFile(store.path, "utf8")) as { servers: Record<string, unknown> };
    for (let i = 0; i < 6; i++) {
      expect(raw.servers[`https://srv-${i}.example/mcp`]).toMatchObject({
        tokens: { access_token: `tok_${i}` },
      });
    }
  });

  it("uses pre-registered flamingo_client_id and scopes_supported from protected-resource metadata without registering", async () => {
    const preRegistered = await startFakeServer({
      flamingoClientId: "langsmith-cli-public",
      scopesSupported: ["openid", "offline_access", "profile"],
    });
    try {
      const store = new CredentialStore(dir);
      await login({ mcpUrl: preRegistered.mcpUrl, store, showAuthorizationUrl: approveInBrowser });

      expect(preRegistered.calls.register).toBe(0);
      expect(preRegistered.calls.authorize).toHaveLength(1);
      expect(preRegistered.calls.authorize[0]).toMatchObject({
        client_id: "langsmith-cli-public",
        scope: "openid offline_access profile",
      });
      expect(preRegistered.calls.token).toHaveLength(1);
      expect(preRegistered.calls.token[0]).toMatchObject({
        grant_type: "authorization_code",
        client_id: "langsmith-cli-public",
      });
      expect((await store.get(preRegistered.mcpUrl)).client?.client_id).toBe("langsmith-cli-public");

      // Refresh uses the same pre-registered client_id without registering.
      const resolver = nativeTokenResolver({ mcpUrl: preRegistered.mcpUrl, token: undefined, store });
      expect(await resolver({ refresh: true })).toBe("flgo_refreshed_1");
      expect(preRegistered.calls.register).toBe(0);
      expect(preRegistered.calls.token[1]).toMatchObject({
        grant_type: "refresh_token",
        client_id: "langsmith-cli-public",
      });
    } finally {
      await preRegistered.close();
    }
  });
});
