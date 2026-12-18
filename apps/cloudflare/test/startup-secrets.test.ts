import { describe, expect, it } from "vitest";
import {
  DEPLOYMENT_SECRET_NAMES,
  PUBLISHED_DEV_SECRETS,
  validateDeploymentSecrets,
  type DeploymentSecrets,
} from "../src/lib/startup-secrets.ts";

/** What `deploy/workerd/init.sh` generates: 64 hex characters, and a `bqs_` seed of 32 bytes. */
const STRONG: Required<DeploymentSecrets> = {
  SESSION_SECRET: "5f1c9a3e7b2d4086a1c5e9f30b7d2468ace013579bdf2468ace013579bdf0a1b",
  SECRETS_KEY: "c4a8e2061f3b5d79a0c2e4f6183a5c7e9b0d2f41638a5c7e9b0d2f41638a5c7e",
  BOUNCER_ORIGIN_SEED: "bqs_Zm9yLXRlc3RzLW9ubHktbm90LWEtcmVhbC1zZWVkISE",
  PLATFORM_ADMIN_SECRET: "9e7c5a3816f4d2b09e7c5a3816f4d2b09e7c5a3816f4d2b09e7c5a3816f4d2b0",
};

/** Every value `deploy/workerd/compose.yaml` shipped as a default before secrets were generated. */
const PREVIOUSLY_PUBLISHED = [
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
  "bqs_jk4VM3Ls8xoBUnTkIIcU_BHzz31NYkk1FRxqtoF8itQ",
  "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
  "local-cluster-dev-secret",
];

describe("validateDeploymentSecrets", () => {
  it("accepts generated secrets", () => {
    expect(validateDeploymentSecrets(STRONG)).toBeNull();
  });

  it("checks a secret only when it is set", () => {
    expect(validateDeploymentSecrets({})).toBeNull();
    expect(validateDeploymentSecrets({ ...STRONG, PLATFORM_ADMIN_SECRET: undefined })).toBeNull();
    expect(validateDeploymentSecrets({ ...STRONG, PLATFORM_ADMIN_SECRET: "" })).toBeNull();
  });

  it("accepts a secret of exactly 32 bytes and rejects one byte fewer", () => {
    expect(validateDeploymentSecrets({ SESSION_SECRET: "k".repeat(32) })).toBeNull();
    expect(validateDeploymentSecrets({ SESSION_SECRET: "k".repeat(31) })?.details).toEqual({
      secrets: [{ name: "SESSION_SECRET", problem: "too_short" }],
    });
  });

  it("measures length in bytes, not characters", () => {
    // 16 characters, 32 bytes of UTF-8.
    expect(validateDeploymentSecrets({ SESSION_SECRET: "é".repeat(16) })).toBeNull();
  });

  it.each(DEPLOYMENT_SECRET_NAMES)("rejects a short %s", (name) => {
    const error = validateDeploymentSecrets({ ...STRONG, [name]: "hunter2" });
    expect(error?.details).toEqual({ secrets: [{ name, problem: "too_short" }] });
  });

  it("knows every previously published default", () => {
    expect([...PUBLISHED_DEV_SECRETS].sort()).toEqual([...PREVIOUSLY_PUBLISHED].sort());
  });

  describe.each(PREVIOUSLY_PUBLISHED)("the published default %s", (published) => {
    it.each(DEPLOYMENT_SECRET_NAMES)("is rejected as %s", (name) => {
      const error = validateDeploymentSecrets({ ...STRONG, [name]: published });
      expect(error?.details).toEqual({ secrets: [{ name, problem: "published_default" }] });
    });
  });

  it("returns a canonical, non-retryable INTERNAL_ERROR that names every rejected secret and no value", () => {
    const error = validateDeploymentSecrets({
      ...STRONG,
      SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      SECRETS_KEY: "too-short",
    });
    expect(error?.code).toBe("INTERNAL_ERROR");
    expect(error?.status).toBe(500);
    expect(error?.retryable).toBe(false);
    expect(error?.message).toContain("SESSION_SECRET is a published development default");
    expect(error?.message).toContain("SECRETS_KEY is shorter than 32 bytes");
    expect(error?.hint).toContain("openssl rand -hex 32");
    expect(error?.hint).toContain("deploy/workerd/init.sh");
    const envelope = JSON.stringify(error?.toEnvelope());
    expect(envelope).not.toContain("0123456789abcdef");
    expect(envelope).not.toContain("too-short");
  });
});
