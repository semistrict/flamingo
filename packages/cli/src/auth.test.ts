import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeTokenResolver, resolveCredential } from "./auth.ts";
import { CredentialStore } from "./auth/credential-store.ts";
import { introduceSignIn } from "./auth/introduce.ts";

const issuer = "https://auth.example.org";
const mcpUrl = issuer + "/mcp";

describe("rotating stored OAuth credentials", () => {
  let dir: string;
  const target = () => ({ mcpUrl, token: undefined, store: new CredentialStore(dir) });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "flamingo-refresh-"));
    await target().store.update(mcpUrl, () => ({
      client: { client_id: "cli", redirect_uris: ["http://localhost/callback"], issuer },
      tokens: { access_token: "expired", token_type: "Bearer", refresh_token: "rotate-once", issuer },
    }));
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });

  function mockIssuer() {
    const exchange = vi.fn(async (body: BodyInit | null | undefined) => {
      const params = new URLSearchParams(String(body));
      expect(params.get("grant_type")).toBe("refresh_token");
      expect(params.get("refresh_token")).toBe("rotate-once");
      return Response.json({ access_token: "fresh", token_type: "Bearer", refresh_token: "rotated" });
    });
    const fetchFn: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({ resource: mcpUrl, authorization_servers: [issuer] });
      }
      if (path === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
          response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
        });
      }
      if (path === "/token") return exchange(init?.body);
      throw new Error("Unexpected OAuth request to " + path);
    };
    vi.stubGlobal("fetch", fetchFn);
    return { exchange, fetchFn };
  }

  it("introduces a sign-in with its ID token, and with the access token where that is not taken", async () => {
    const { store } = target();
    await store.update(mcpUrl, () => ({ tokens: { access_token: "access", token_type: "Bearer", id_token: "id", issuer } }));
    const server = (accepted: string) =>
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toBe(new URL("/auth/me", mcpUrl).toString());
        return new Headers(init?.headers).get("Authorization") === `Bearer ${accepted}`
          ? Response.json({ user: { claims: { email: "ada@acme.example" } }, org: { name: "Acme" } })
          : Response.json({}, { status: 401 });
      });
    const names = { account: "ada@acme.example", organization: "Acme" };
    const withIdToken = server("id");
    expect(await introduceSignIn(mcpUrl, store, withIdToken)).toEqual(names);
    expect(withIdToken).toHaveBeenCalledOnce();
    expect(await introduceSignIn(mcpUrl, store, server("access"))).toEqual(names);
    const unreachable = async () => { throw new TypeError("fetch failed"); };
    expect(await introduceSignIn(mcpUrl, store, unreachable)).toEqual({ account: null, organization: null });
  });

  it("serializes independent MCP and native callers and reuses the winner even after a late 401", async () => {
    const { exchange, fetchFn } = mockIssuer();
    const first = await resolveCredential(target());
    const late = await resolveCredential(target());
    const native = nativeTokenResolver(target());
    expect(await first.token()).toBe("expired");
    expect(await native()).toBe("expired");
    const unauthorized = { response: new Response(null, { status: 401 }), serverUrl: new URL(mcpUrl), fetchFn };
    const [, result] = await Promise.all([first.onUnauthorized!(unauthorized), native({ refresh: true })]);
    await late.onUnauthorized!(unauthorized);
    expect([await first.token(), result, await late.token()]).toEqual(["fresh", "fresh", "fresh"]);
    expect(exchange).toHaveBeenCalledTimes(1);
    expect((await target().store.get(mcpUrl)).tokens?.refresh_token).toBe("rotated");
    expect(await readdir(dir)).toEqual(["credentials.json"]);
  });

  it.each(["logout", "login"])("preserves a concurrent %s during an in-flight refresh", async (action) => {
    const { exchange } = mockIssuer();
    const late = nativeTokenResolver(target());
    expect(await late()).toBe("expired");
    const peer = target().store;
    const replacement = { tokens: { access_token: "new-session", token_type: "Bearer", issuer } };
    let change: Promise<void> | undefined;
    exchange.mockImplementationOnce(async () => {
      // Start the other command after the stale credentials have been read, before rotation commits.
      change = action === "logout" ? peer.remove(mcpUrl) : peer.update(mcpUrl, () => replacement);
      await Promise.race([change, delay(100)]);
      return Response.json({ access_token: "fresh", token_type: "Bearer", refresh_token: "rotated" });
    });

    await expect(nativeTokenResolver(target())({ refresh: true })).resolves.toBe("fresh");
    await change;
    if (action === "logout") await expect(late({ refresh: true })).rejects.toThrow("Not signed in");
    else await expect(late({ refresh: true })).resolves.toBe("new-session");
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(await peer.get(mcpUrl)).toEqual(action === "logout" ? {} : replacement);
    expect(await readdir(dir)).toEqual(["credentials.json"]);
  });

  it("recovers an abandoned lock and releases the lock after a failed refresh", async () => {
    const lock = target().store.path + ".lock";
    await mkdir(lock);
    const marker = join(lock, "2147483647.abandoned");
    await writeFile(marker, "");
    await utimes(marker, 0, 0);
    vi.stubGlobal("fetch", async () => { throw new Error("offline"); });
    const native = nativeTokenResolver(target());
    await expect(native({ refresh: true })).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["credentials.json"]);
    mockIssuer();
    await expect(native({ refresh: true })).resolves.toBe("fresh");
  });

  it("leaves explicit tokens alone", async () => {
    const explicit = { ...target(), token: "explicit" };
    expect((await resolveCredential(explicit)).onUnauthorized).toBeUndefined();
    expect(await nativeTokenResolver(explicit)({ refresh: true })).toBe("explicit");
    expect((await target().store.get(mcpUrl)).tokens?.access_token).toBe("expired");
  });
});
