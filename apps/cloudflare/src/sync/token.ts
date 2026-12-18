import { deriveSshHostKey } from "@flamingo/core/ssh/host-key";
import { isDatabaseOwner } from "@flamingo/core";
import { currentMembership, databaseRoles, requireScope } from "../auth.ts";
import { doNames, FlamingoError, normalizeScopes, type AuthContext, type PrincipalType } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { sealJson, unsealJson } from "../sealed.ts";

/** Default lifetime of a minted SSH/rsync/scp sync token (15 minutes). */
export const DEFAULT_SYNC_TOKEN_TTL_SECONDS = 900;
export const MIN_SYNC_TOKEN_TTL_SECONDS = 60;
export const MAX_SYNC_TOKEN_TTL_SECONDS = 3600;

export type SyncScope = "project" | "pages";
export type SyncMode = "readwrite" | "readonly";

const TOKEN_PREFIX = "fls1_";

interface SyncTokenPayload {
  v: 2;
  org: string;
  db: string;
  uid: string | null;
  pt: PrincipalType;
  iss: string | null;
  guest: boolean;
  sc: string[];
  s: SyncScope;
  m: SyncMode;
  exp: number;
  aa?: { id: string; name: string; handle: string; kind: "coding" | "runtime" };
  dn?: string;
  session?: AuthContext["session"];
}

export interface VerifiedSyncToken {
  databaseId: string;
  scope: SyncScope;
  mode: SyncMode;
  expiresAt: number;
  auth: AuthContext;
}

export interface SyncCommandEndpoints {
  host: string;
  port: number;
  hostKey: string;
  hostKeyFingerprint: string;
}

export interface MintedSyncSession {
  databaseId: string;
  scope: SyncScope;
  mode: SyncMode;
  expiresAt: string;
  host: string;
  port: number;
  remotePath: string;
  hostKey: string;
  hostKeyFingerprint: string;
  commands: {
    rsyncPull: string;
    scpPull: string;
    rsyncPush?: string;
    rsyncPushPrune?: string;
    rsyncDryRun?: string;
    scpPush?: string;
  };
  hint: string;
}

/** Resolve the deployment's SSH sync endpoint and deterministic Ed25519 host key. */
export async function resolveSyncEndpoint(env: Env, origin: string): Promise<SyncCommandEndpoints> {
  if (!env.SESSION_SECRET) {
    throw new FlamingoError("INTERNAL_ERROR", "SESSION_SECRET is not configured.", {
      retryable: false,
      hint: "Configure SESSION_SECRET before minting sync commands.",
    });
  }
  const hostKey = await deriveSshHostKey(env.SESSION_SECRET);
  let host = env.SYNC_SSH_HOST?.trim();
  if (!host) {
    try {
      const parsed = new URL(env.PUBLIC_ORIGIN || origin);
      host = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost"
        ? parsed.hostname
        : `sync.${parsed.hostname}`;
    } catch {
      host = "127.0.0.1";
    }
  }
  const parsedPort = env.SYNC_SSH_PORT ? Number(env.SYNC_SSH_PORT) : 22;
  const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 22;
  return {
    host,
    port,
    hostKey: hostKey.authorizedKey,
    hostKeyFingerprint: hostKey.fingerprint,
  };
}

/** The token selects a database. Only current membership and database roles grant access. */
async function syncCaller(env: Env, snapshot: AuthContext, databaseId: string, mode: SyncMode) {
  requireScope(snapshot, mode === "readonly" ? "data:read" : "db:manage");
  const [auth, meta] = await Promise.all([
    currentMembership(env, snapshot),
    env.ORG_DO.getByName(doNames.org(snapshot.orgId)).getDatabaseMeta(databaseId),
  ]);
  if (!meta) throw new FlamingoError("NOT_FOUND", `Database '${databaseId}' not found.`);
  const caller = { ...auth, dbRoles: await databaseRoles(env, auth, databaseId) };
  if (mode === "readwrite" && !isDatabaseOwner(caller)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Write sync requires database ownership.");
  }
  return caller;
}

/** Mint a short-lived AES-256-GCM sealed sync token bound to the caller's identity and database. */
export async function mintSyncToken(
  env: Env,
  auth: AuthContext,
  options: {
    databaseId: string;
    scope: SyncScope;
    mode: SyncMode;
    ttlSeconds?: number;
  },
): Promise<{ token: string; expiresAt: number }> {
  auth = await syncCaller(env, auth, options.databaseId, options.mode);
  const ttl = Math.max(
    MIN_SYNC_TOKEN_TTL_SECONDS,
    Math.min(MAX_SYNC_TOKEN_TTL_SECONDS, options.ttlSeconds ?? DEFAULT_SYNC_TOKEN_TTL_SECONDS),
  );
  const expiresAt = Math.min(auth.expiresAt ?? Infinity, Date.now() + ttl * 1000);
  const payload: SyncTokenPayload = {
    v: 2,
    org: auth.orgId,
    db: options.databaseId,
    uid: auth.uid,
    pt: auth.principalType,
    iss: auth.issuer,
    guest: Boolean(auth.isGuest),
    sc: normalizeScopes(auth.scopes),
    s: options.scope,
    m: options.mode,
    exp: expiresAt,
    ...(auth.session ? { session: auth.session } : {}),
    ...(auth.actorAgent
      ? {
          aa: {
            id: auth.actorAgent.id,
            name: auth.actorAgent.name,
            handle: auth.actorAgent.handle,
            kind: auth.actorAgent.kind,
          },
        }
      : {}),
    ...(typeof auth.claims?.name === "string" ? { dn: auth.claims.name } : {}),
  };
  const sealed = await sealJson(env, "sync-token", payload);
  return { token: `${TOKEN_PREFIX}${sealed}`, expiresAt };
}

/** Verify and decode a sealed sync token carried as the SSH username. */
export async function readSyncToken(env: Env, username: string): Promise<VerifiedSyncToken | null> {
  if (!username.startsWith(TOKEN_PREFIX)) return null;
  const payload = await unsealJson<SyncTokenPayload>(env, "sync-token", username.slice(TOKEN_PREFIX.length));
  if (!payload || payload.v !== 2) return null;
  if (typeof payload.exp !== "number" || Date.now() > payload.exp) return null;
  if (!payload.org || !payload.db) return null;

  const auth: AuthContext = {
    orgId: payload.org,
    uid: payload.uid,
    principalType: payload.pt,
    issuer: payload.iss,
    scopes: normalizeScopes(payload.sc),
    dbRoles: [],
    isGuest: payload.guest,
    agent: null,
    session: payload.session ?? null,
    claims: {
      ...(payload.dn ? { name: payload.dn } : {}),
    },
    member: null,
    ...(payload.aa ? { actorAgent: payload.aa } : {}),
    expiresAt: payload.exp,
  };

  const caller = await syncCaller(env, auth, payload.db, payload.m).catch(() => null);
  if (!caller) return null;
  return {
    databaseId: payload.db,
    scope: payload.s,
    mode: payload.m,
    expiresAt: payload.exp,
    auth: caller,
  };
}

/** Format copy-pasteable `rsync` and `scp` commands pinned to the Worker's Ed25519 host key. */
export function buildSyncCommands(params: {
  endpoint: SyncCommandEndpoints;
  token: string;
  scope: SyncScope;
  mode: SyncMode;
  databaseId: string;
  expiresAt: number;
}): MintedSyncSession {
  const { endpoint, token, scope, mode, databaseId, expiresAt } = params;
  const { host, port, hostKey, hostKeyFingerprint } = endpoint;
  const remotePath = scope === "pages" ? "/pages/" : "/";
  const localDir = scope === "pages" ? "./pages/" : "./";
  const hostPattern = port === 22 ? host : `[${host}]:${port}`;
  const knownHostsOpt = `KnownHostsCommand=/usr/bin/env echo ${hostPattern} ${hostKey}`;
  const sshPortFlag = port === 22 ? "" : `-p ${port} `;
  const scpPortFlag = port === 22 ? "" : `-P ${port} `;

  const sshTransport = `ssh ${sshPortFlag}-o BatchMode=yes -o UserKnownHostsFile=/dev/null -o StrictHostKeyChecking=yes -o '${knownHostsOpt}'`;
  const scpOpts = `${scpPortFlag}-o BatchMode=yes -o UserKnownHostsFile=/dev/null -o StrictHostKeyChecking=yes -o '${knownHostsOpt}'`;
  const excludes = "--exclude='.git' --exclude='node_modules' --exclude='.DS_Store' --exclude='.flamingo.json'";
  const remote = `${token}@${host}:${remotePath}`;

  const rsyncPull = `rsync -av -e "${sshTransport}" ${remote} ${localDir}`;
  const scpPull = `scp -r ${scpOpts} ${remote} ${localDir}`;

  const commands: MintedSyncSession["commands"] = {
    rsyncPull,
    scpPull,
    ...(mode === "readwrite"
      ? {
          rsyncPush: `rsync -av ${excludes} -e "${sshTransport}" ${localDir} ${remote}`,
          rsyncPushPrune: `rsync -av --delete ${excludes} -e "${sshTransport}" ${localDir} ${remote}`,
          rsyncDryRun: `rsync -avn ${excludes} -e "${sshTransport}" ${localDir} ${remote}`,
          scpPush:
            scope === "pages"
              ? `scp -r ${scpOpts} ./pages/. ${token}@${host}:/pages/`
              : `scp -r ${scpOpts} flamingo.jsonc flamingo.rules pages apis bindings ${token}@${host}:/`,
        }
      : {}),
  };

  return {
    databaseId,
    scope,
    mode,
    expiresAt: new Date(expiresAt).toISOString(),
    host,
    port,
    remotePath,
    hostKey,
    hostKeyFingerprint,
    commands,
    hint:
      scope === "pages"
        ? "Workflow (download → edit → sync): run commands.rsyncPull to download ./pages/, edit locally with your filesystem/grep/edit tools, then run commands.rsyncPush (or commands.rsyncDryRun / commands.rsyncPushPrune) to validate, checkpoint, and sync back. Omit -z on rsync."
        : "Workflow (download → edit → sync): run commands.rsyncPull to download (flamingo.jsonc, flamingo.rules, pages/, apis/, bindings/), edit locally with your filesystem/grep/edit tools, then run commands.rsyncPush (or commands.rsyncDryRun / commands.rsyncPushPrune) to validate, checkpoint, and sync back. Omit -z on rsync.",
  };
}
