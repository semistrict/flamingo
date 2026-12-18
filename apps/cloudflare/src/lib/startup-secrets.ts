import { FlamingoError } from "@flamingo/protocol";

/** The secrets a deployment is configured with. Each is checked only when it is set. */
export const DEPLOYMENT_SECRET_NAMES = [
  "SESSION_SECRET",
  "SECRETS_KEY",
  "BOUNCER_ORIGIN_SEED",
  "PLATFORM_ADMIN_SECRET",
] as const;

export type DeploymentSecretName = (typeof DEPLOYMENT_SECRET_NAMES)[number];

export type DeploymentSecrets = Partial<Record<DeploymentSecretName, string>>;

/** The shortest secret a deployment may run with, in bytes (`openssl rand -hex 32` gives 64). */
export const MIN_DEPLOYMENT_SECRET_BYTES = 32;

/**
 * Values `deploy/workerd/compose.yaml` once shipped as defaults. They are public, so a deployment
 * running with one is protected by nothing. `deploy/workerd/entrypoint.sh` rejects the same list
 * before workerd starts; a value added here belongs there too.
 */
export const PUBLISHED_DEV_SECRETS: readonly string[] = [
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
  "bqs_jk4VM3Ls8xoBUnTkIIcU_BHzz31NYkk1FRxqtoF8itQ",
  "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
  "local-cluster-dev-secret",
];

/** Why a secret was rejected. */
export type DeploymentSecretProblem = "published_default" | "too_short";

export interface RejectedDeploymentSecret {
  name: DeploymentSecretName;
  problem: DeploymentSecretProblem;
}

const PROBLEM_TEXT: Record<DeploymentSecretProblem, string> = {
  published_default: "is a published development default",
  too_short: `is shorter than ${MIN_DEPLOYMENT_SECRET_BYTES} bytes`,
};

export interface ValidateDeploymentSecretsOptions {
  /**
   * When true (local/test origins only), accept the exact Vitest and Playwright harness
   * placeholder secrets. Published development defaults and all other short secrets are still
   * rejected unconditionally.
   */
  allowTestPlaceholders?: boolean;
}

const LOCAL_OR_TEST_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

const TEST_HARNESS_PLACEHOLDERS: Readonly<Partial<Record<DeploymentSecretName, ReadonlySet<string>>>> = {
  SECRETS_KEY: new Set(["test-secrets-key", "e2e-secrets-key"]),
  SESSION_SECRET: new Set(["test-session-secret", "e2e-session-secret"]),
  PLATFORM_ADMIN_SECRET: new Set(["e2e-secret"]),
};

/** Whether `publicOrigin` is unset or points at a loopback / `.test` / `.local` development origin. */
export function isLocalOrTestPublicOrigin(publicOrigin: string | undefined): boolean {
  const trimmed = publicOrigin?.trim();
  if (!trimmed) return true;
  try {
    const { hostname } = new URL(trimmed);
    const lower = hostname.toLowerCase();
    return (
      LOCAL_OR_TEST_HOSTS.has(lower) ||
      lower.endsWith(".localhost") ||
      lower.endsWith(".test") ||
      lower.endsWith(".local")
    );
  } catch {
    return false;
  }
}

function secretProblem(
  name: DeploymentSecretName,
  value: string | undefined,
  allowTestPlaceholders: boolean,
): DeploymentSecretProblem | null {
  if (!value) return null;
  if (PUBLISHED_DEV_SECRETS.includes(value)) return "published_default";
  if (allowTestPlaceholders && TEST_HARNESS_PLACEHOLDERS[name]?.has(value)) return null;
  if (new TextEncoder().encode(value).length < MIN_DEPLOYMENT_SECRET_BYTES) return "too_short";
  return null;
}

/**
 * The error a deployment must refuse to start with, or `null` when every secret that is set is
 * strong. The error names each rejected secret (`details.secrets`) and never carries a value.
 */
export function validateDeploymentSecrets(
  env: DeploymentSecrets,
  options?: ValidateDeploymentSecretsOptions,
): FlamingoError | null {
  const allowTestPlaceholders = options?.allowTestPlaceholders === true;
  const rejected: RejectedDeploymentSecret[] = DEPLOYMENT_SECRET_NAMES.flatMap((name) => {
    const problem = secretProblem(name, env[name], allowTestPlaceholders);
    return problem ? [{ name, problem }] : [];
  });
  if (rejected.length === 0) return null;

  const summary = rejected.map(({ name, problem }) => `${name} ${PROBLEM_TEXT[problem]}`).join("; ");
  return new FlamingoError("INTERNAL_ERROR", `This deployment's secrets are not safe to run with: ${summary}.`, {
    details: { secrets: rejected },
    retryable: false,
    hint:
      "Replace each secret in details.secrets with a fresh random value (`openssl rand -hex 32`; for " +
      "BOUNCER_ORIGIN_SEED, `generateOriginKeyPair()` from @bouncer/client), then restart. Self-hosted " +
      "on Docker: `deploy/workerd/init.sh` generates all of them.",
  });
}

export interface WorkerDeploymentSecretsEnv extends DeploymentSecrets {
  PUBLIC_ORIGIN?: string;
}

let validatedWorkerSecrets: {
  publicOrigin: string | undefined;
  sessionSecret: string | undefined;
  secretsKey: string | undefined;
  bouncerOriginSeed: string | undefined;
  platformAdminSecret: string | undefined;
} | null = null;

/**
 * Validate deployment secrets once per isolate (caching success per env-signature) for Worker
 * request handling. Rejects published development defaults unconditionally everywhere, and
 * enforces the 32-byte minimum everywhere except exact Vitest/Playwright harness placeholders
 * on unset or local/test origins.
 */
export function checkWorkerDeploymentSecrets(env: WorkerDeploymentSecretsEnv): FlamingoError | null {
  if (
    validatedWorkerSecrets !== null &&
    validatedWorkerSecrets.publicOrigin === env.PUBLIC_ORIGIN &&
    validatedWorkerSecrets.sessionSecret === env.SESSION_SECRET &&
    validatedWorkerSecrets.secretsKey === env.SECRETS_KEY &&
    validatedWorkerSecrets.bouncerOriginSeed === env.BOUNCER_ORIGIN_SEED &&
    validatedWorkerSecrets.platformAdminSecret === env.PLATFORM_ADMIN_SECRET
  ) {
    return null;
  }
  const err = validateDeploymentSecrets(env, {
    allowTestPlaceholders: isLocalOrTestPublicOrigin(env.PUBLIC_ORIGIN),
  });
  if (err) return err;
  validatedWorkerSecrets = {
    publicOrigin: env.PUBLIC_ORIGIN,
    sessionSecret: env.SESSION_SECRET,
    secretsKey: env.SECRETS_KEY,
    bouncerOriginSeed: env.BOUNCER_ORIGIN_SEED,
    platformAdminSecret: env.PLATFORM_ADMIN_SECRET,
  };
  return null;
}
