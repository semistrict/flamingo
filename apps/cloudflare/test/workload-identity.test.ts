import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  calculateJwkThumbprint,
  createLocalJWKSet,
  decodeProtectedHeader,
  jwtVerify,
  type JSONWebKeySet,
  type JWK,
} from "jose";
import { FlamingoError } from "@flamingo/protocol";
import { env } from "./env.ts";
import { handleWorkloadIdentityRequest } from "../src/api/workload-identity-api.ts";
import {
  canonicalWorkloadIssuer,
  DEFAULT_WORKLOAD_AUDIENCE,
  mintWorkloadToken,
  OPENID_CONFIGURATION_PATH,
  WORKLOAD_JWKS_PATH,
  WORKLOAD_TOKEN_TTL_SECONDS,
  workloadConnectionSubject,
  workloadIssuer,
  workloadOrgSubject,
} from "../src/workload-identity.ts";

const ORIGIN = "https://flamingo.test";

describe("OIDC workload identity issuer", () => {
  it("serves /.well-known/openid-configuration and /.well-known/jwks.json for GET and HEAD", async () => {
    const discoveryRes = await SELF.fetch(`${ORIGIN}${OPENID_CONFIGURATION_PATH}`);
    expect(discoveryRes.status).toBe(200);
    expect(discoveryRes.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(discoveryRes.headers.get("Content-Type")).toContain("application/json");

    const discovery = (await discoveryRes.json()) as Record<string, unknown>;
    expect(discovery).toEqual({
      issuer: ORIGIN,
      jwks_uri: `${ORIGIN}${WORKLOAD_JWKS_PATH}`,
      response_types_supported: ["id_token"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      claims_supported: ["iss", "sub", "aud", "iat", "nbf", "exp", "jti"],
    });

    const headDiscovery = await SELF.fetch(`${ORIGIN}${OPENID_CONFIGURATION_PATH}`, { method: "HEAD" });
    expect(headDiscovery.status).toBe(200);
    expect(headDiscovery.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(await headDiscovery.text()).toBe("");

    const jwksRes = await SELF.fetch(`${ORIGIN}${WORKLOAD_JWKS_PATH}`);
    expect(jwksRes.status).toBe(200);
    expect(jwksRes.headers.get("Cache-Control")).toBe("public, max-age=300");

    const jwks = (await jwksRes.json()) as { keys: JWK[] };
    expect(jwks.keys).toHaveLength(1);
    const key = jwks.keys[0]!;
    expect(key).toMatchObject({
      kty: "RSA",
      alg: "RS256",
      use: "sig",
      n: expect.any(String),
      e: expect.any(String),
      kid: expect.any(String),
    });
    // Must never leak private RSA components
    for (const secretField of ["d", "p", "q", "dp", "dq", "qi"]) {
      expect(key).not.toHaveProperty(secretField);
    }
    expect(key.kid).toBe(await calculateJwkThumbprint({ kty: key.kty, n: key.n, e: key.e }));

    const headJwks = await SELF.fetch(`${ORIGIN}${WORKLOAD_JWKS_PATH}`, { method: "HEAD" });
    expect(headJwks.status).toBe(200);
    expect(await headJwks.text()).toBe("");
  });

  it("mints RS256 workload JWTs that verify against published JWKS for connection and org subjects", async () => {
    const jwks = (await (await SELF.fetch(`${ORIGIN}${WORKLOAD_JWKS_PATH}`)).json()) as JSONWebKeySet;
    const jwkSet = createLocalJWKSet(jwks);
    const expectedKid = jwks.keys[0]!.kid;

    const connSub = workloadConnectionSubject("org_alpha", "conn_01JXYZ");
    expect(connSub).toBe("org:org_alpha:connection:conn_01JXYZ");
    expect(workloadOrgSubject("org_alpha")).toBe("org:org_alpha");

    const token = await mintWorkloadToken(env, {
      issuer: ORIGIN,
      subject: connSub,
      audience: DEFAULT_WORKLOAD_AUDIENCE,
      ttlSeconds: 120,
    });

    const protectedHeader = decodeProtectedHeader(token);
    expect(protectedHeader).toEqual({
      alg: "RS256",
      kid: expectedKid,
      typ: "JWT",
    });

    const verified = await jwtVerify(token, jwkSet, {
      issuer: ORIGIN,
      audience: DEFAULT_WORKLOAD_AUDIENCE,
      subject: connSub,
      algorithms: ["RS256"],
    });

    expect(verified.payload.iss).toBe(ORIGIN);
    expect(verified.payload.sub).toBe("org:org_alpha:connection:conn_01JXYZ");
    expect(verified.payload.aud).toBe("sts.amazonaws.com");
    expect(typeof verified.payload.jti).toBe("string");
    expect(verified.payload.jti!.length).toBeGreaterThan(10);
    expect(verified.payload.nbf).toBe(verified.payload.iat);
    expect(verified.payload.exp! - verified.payload.iat!).toBe(120);

    // Default TTL is capped at WORKLOAD_TOKEN_TTL_SECONDS (300s)
    const defaultTtlToken = await mintWorkloadToken(env, {
      issuer: ORIGIN,
      subject: workloadOrgSubject("org_alpha"),
      audience: DEFAULT_WORKLOAD_AUDIENCE,
    });
    const defaultVerified = await jwtVerify(defaultTtlToken, jwkSet, {
      issuer: ORIGIN,
      audience: DEFAULT_WORKLOAD_AUDIENCE,
    });
    expect(defaultVerified.payload.exp! - defaultVerified.payload.iat!).toBe(WORKLOAD_TOKEN_TTL_SECONDS);
  });

  it("rejects invalid TTLs and malformed subject segments", async () => {
    await expect(
      mintWorkloadToken(env, {
        issuer: ORIGIN,
        subject: workloadOrgSubject("org_1"),
        audience: DEFAULT_WORKLOAD_AUDIENCE,
        ttlSeconds: 301,
      }),
    ).rejects.toMatchObject({ code: "INVALID_QUERY" });

    await expect(
      mintWorkloadToken(env, {
        issuer: ORIGIN,
        subject: workloadOrgSubject("org_1"),
        audience: DEFAULT_WORKLOAD_AUDIENCE,
        ttlSeconds: 0,
      }),
    ).rejects.toMatchObject({ code: "INVALID_QUERY" });

    expect(() => workloadOrgSubject("org:injected")).toThrowError(FlamingoError);
    expect(() => workloadConnectionSubject("org_1", "conn:injected")).toThrowError(FlamingoError);
    expect(() => workloadConnectionSubject("org_1", "")).toThrowError(FlamingoError);
  });

  it("returns canonical 404 NOT_FOUND envelopes when WORKLOAD_IDENTITY_KEY is unconfigured", async () => {
    const unconfiguredEnv = { ...env, WORKLOAD_IDENTITY_KEY: undefined };

    for (const path of [OPENID_CONFIGURATION_PATH, WORKLOAD_JWKS_PATH]) {
      const res = await handleWorkloadIdentityRequest(
        new Request(`${ORIGIN}${path}`),
        unconfiguredEnv,
      );
      expect(res).not.toBeNull();
      expect(res!.status).toBe(404);
      const body = (await res!.json()) as { error: { code: string; message: string; hint: string } };
      expect(body.error.code).toBe("NOT_FOUND");
      expect(body.error.message).toContain("workload identity");
      expect(body.error.hint).toContain("WORKLOAD_IDENTITY_KEY");

      const headRes = await handleWorkloadIdentityRequest(
        new Request(`${ORIGIN}${path}`, { method: "HEAD" }),
        unconfiguredEnv,
      );
      expect(headRes?.status).toBe(404);
      expect(await headRes!.text()).toBe("");
    }

    await expect(
      mintWorkloadToken(unconfiguredEnv, {
        issuer: ORIGIN,
        subject: workloadOrgSubject("org_1"),
        audience: DEFAULT_WORKLOAD_AUDIENCE,
      }),
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });

  it("does not interfere with /.well-known/oauth-authorization-server, /.well-known/bouncer.json, or POST requests", async () => {
    expect(
      await handleWorkloadIdentityRequest(
        new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
        env,
      ),
    ).toBeNull();
    expect(
      await handleWorkloadIdentityRequest(new Request(`${ORIGIN}/.well-known/bouncer.json`), env),
    ).toBeNull();
    expect(
      await handleWorkloadIdentityRequest(
        new Request(`${ORIGIN}${OPENID_CONFIGURATION_PATH}`, { method: "POST" }),
        env,
      ),
    ).toBeNull();

    const oauthRes = await SELF.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`);
    expect(oauthRes.status).toBe(200);
    const oauthMeta = (await oauthRes.json()) as Record<string, unknown>;
    expect(oauthMeta.token_endpoint).toBe(`${ORIGIN}/oauth/token`);

    const bouncerRes = await SELF.fetch(`${ORIGIN}/.well-known/bouncer.json`);
    expect(bouncerRes.status).toBe(200);
  });

  it("resolves one canonical HTTPS issuer, trims blank PUBLIC_ORIGIN, prefers app_origin over requestOrigin, and refuses non-HTTPS in prod", () => {
    // Non-empty PUBLIC_ORIGIN wins over every fallback and normalizes trailing slashes
    expect(
      canonicalWorkloadIssuer(
        { PUBLIC_ORIGIN: "  https://flamingo.example.com/  " },
        "https://app.example.com",
        "https://preview.example.com",
      ),
    ).toBe("https://flamingo.example.com");

    // Empty / whitespace PUBLIC_ORIGIN is treated as unset (never returns "")
    expect(
      canonicalWorkloadIssuer(
        { PUBLIC_ORIGIN: "" },
        "https://app.example.com/",
        "https://preview.example.com",
      ),
    ).toBe("https://app.example.com");
    expect(
      canonicalWorkloadIssuer(
        { PUBLIC_ORIGIN: "   " },
        null,
        "https://preview.example.com/",
      ),
    ).toBe("https://preview.example.com");

    // Refuses non-HTTPS in production while allowing loopback and .test origins
    expect(
      canonicalWorkloadIssuer({ PUBLIC_ORIGIN: undefined }, null, "http://prod.example.com"),
    ).toBeNull();
    expect(() =>
      canonicalWorkloadIssuer({ PUBLIC_ORIGIN: "http://prod.example.com" }, "https://app.example.com"),
    ).toThrowError(FlamingoError);
    expect(() => workloadIssuer({ PUBLIC_ORIGIN: "" }, "http://prod.example.com")).toThrowError(FlamingoError);
    expect(canonicalWorkloadIssuer({ PUBLIC_ORIGIN: "" }, null, "http://127.0.0.1:8787")).toBe(
      "http://127.0.0.1:8787",
    );
    expect(canonicalWorkloadIssuer({ PUBLIC_ORIGIN: "" }, null, "http://localhost:8787/")).toBe(
      "http://localhost:8787",
    );
  });
});
