import {
  defaultPersonalPlacementForProvider,
  doNames,
  findProviderById,
  FlamingoError,
  matchProviderByHosts,
  PersonalConnectionCreateBodySchema,
  type PersonalConnectionSummary,
  type Provider,
} from "@flamingo/protocol";
import { orgMemberOnly, resolveAuthFromBouncerSession } from "../auth.ts";
import {
  hostsCover,
  normalizePersonalConnectionName,
  normalizePersonalHosts,
  type StoredPersonalConnection,
} from "../dos/personal-connections.ts";
import { canUsePersonalConnection, isAwsConnection, probePersonalConnection } from "../dos/shared-api.ts";
import type { Env } from "../env.ts";
import { requireApiSession } from "./shared.ts";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const LIST_PATH = "/api/console/personal-connections";
const ITEM_RE = /^\/api\/console\/personal-connections\/([^/]+)$/;
const TEST_RE = /^\/api\/console\/personal-connections\/([^/]+)\/test$/;
const GRANT_RE = /^\/api\/console\/personal-connections\/([^/]+)\/grants\/([^/]+)\/([^/]+)$/;

async function requirePersonalConsoleUser(request: Request, env: Env, action: string) {
  const session = await requireApiSession(request, env, action);
  if (session.temporary) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Temporary accounts cannot manage personal connections.");
  }
  const auth = orgMemberOnly(await resolveAuthFromBouncerSession(env, session));
  if (!canUsePersonalConnection({ ...auth, personalSession: true }) || !auth.uid) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Sign in with a personal organization account to manage personal connections.");
  }
  return { session, auth, uid: auth.uid };
}

async function readJsonObject(request: Request): Promise<unknown> {
  const text = (await request.text()).trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new FlamingoError("INVALID_QUERY", "Request body must be valid JSON.");
  }
}

type ResolvedDatabaseEntry =
  | { status: "found"; name: string }
  | { status: "missing" }
  | { status: "error" };

async function resolveDatabaseNames(
  env: Env,
  orgId: string,
  databaseIds: Iterable<string>,
): Promise<Map<string, ResolvedDatabaseEntry>> {
  const unique = [...new Set(databaseIds)];
  if (!unique.length) return new Map();
  const org = env.ORG_DO.getByName(doNames.org(orgId));
  const entries: Array<readonly [string, ResolvedDatabaseEntry]> = await Promise.all(
    unique.map(async (id): Promise<readonly [string, ResolvedDatabaseEntry]> => {
      try {
        const meta = await org.getDatabaseMeta(id);
        return [id, meta ? { status: "found", name: meta.name } : { status: "missing" }];
      } catch {
        return [id, { status: "error" }];
      }
    }),
  );
  return new Map(entries);
}

async function hydrateAndPruneConnections(
  env: Env,
  orgId: string,
  member: ReturnType<Env["MEMBER_DO"]["getByName"]>,
  stored: StoredPersonalConnection[],
): Promise<PersonalConnectionSummary[]> {
  const resolved = await resolveDatabaseNames(
    env,
    orgId,
    stored.flatMap((conn) => conn.grants.map((g) => g.databaseId)),
  );
  const pruneCalls: Array<Promise<unknown>> = [];
  const connections: PersonalConnectionSummary[] = stored.map((conn) => {
    const activeGrants: PersonalConnectionSummary["grants"] = [];
    for (const grant of conn.grants) {
      const entry = resolved.get(grant.databaseId);
      if (entry?.status === "missing") {
        pruneCalls.push(
          member.revokePersonalConnectionGrant(conn.name, grant.databaseId, grant.apiAlias).catch(() => false),
        );
        continue;
      }
      activeGrants.push({
        siteId: grant.databaseId,
        apiAlias: grant.apiAlias,
        generation: grant.generation,
        hosts: grant.hosts,
        paths: grant.paths,
        methods: grant.methods,
        grantedAt: grant.grantedAt,
        siteName: entry?.status === "found" ? entry.name : null,
      });
    }
    return { ...conn, grants: activeGrants };
  });
  if (pruneCalls.length) {
    await Promise.all(pruneCalls);
  }
  return connections;
}

/**
 * Handle `/api/console/personal-connections*` routes for Settings → Connections.
 * All secrets are stored sealed in the signed-in user's `MemberDO` and are never returned.
 */
export async function handleConsolePersonalConnectionsRequest(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  if (!url.pathname.startsWith(LIST_PATH)) return null;

  if (url.pathname === LIST_PATH && request.method === "GET") {
    const { auth, uid } = await requirePersonalConsoleUser(request, env, "list personal connections");
    const member = env.MEMBER_DO.getByName(doNames.member(auth.orgId, uid));
    const stored = await member.listPersonalConnections();
    const connections = await hydrateAndPruneConnections(env, auth.orgId, member, stored);
    return Response.json({ connections }, { headers: NO_STORE_HEADERS });
  }

  if (url.pathname === LIST_PATH && request.method === "POST") {
    const { auth, uid } = await requirePersonalConsoleUser(request, env, "save personal connections");
    const parsed = PersonalConnectionCreateBodySchema.safeParse(await readJsonObject(request));
    if (!parsed.success) {
      throw new FlamingoError("INVALID_QUERY", parsed.error.issues[0]?.message ?? "Invalid personal connection payload.", {
        details: { issues: parsed.error.issues },
      });
    }
    const name = normalizePersonalConnectionName(parsed.data.name);
    const explicitPreset = parsed.data.preset && parsed.data.preset !== "custom" ? findProviderById(parsed.data.preset) : undefined;
    const namedProvider = findProviderById(name);
    const matchedByHosts = parsed.data.hosts ? matchProviderByHosts(parsed.data.hosts) : undefined;
    const provider: Provider | undefined =
      explicitPreset ??
      matchedByHosts ??
      (namedProvider && namedProvider.id !== "custom" ? namedProvider : undefined);

    if (isAwsConnection(name, provider)) {
      throw new FlamingoError("INVALID_QUERY", "AWS connections belong to the organization and do not support personal tokens.");
    }

    const rawHosts = parsed.data.hosts?.length
      ? parsed.data.hosts
      : provider && provider.hosts.length
        ? provider.hosts
        : [];
    if (!rawHosts.length) {
      throw new FlamingoError("INVALID_QUERY", "Supply at least one HTTPS hostname for a custom personal connection.");
    }
    const hosts = normalizePersonalHosts(rawHosts);

    if (explicitPreset && !hostsCover(explicitPreset.hosts, hosts)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Use a valid ${explicitPreset.name} API hostname (${explicitPreset.hosts.join(", ")}).`,
      );
    }
    if (namedProvider && namedProvider.id !== "custom" && !hostsCover(namedProvider.hosts, hosts)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Connection name '${name}' is reserved for ${namedProvider.name} (${namedProvider.hosts.join(", ")}).`,
      );
    }

    const preset = provider && provider.id !== "custom" ? provider.id : null;
    const placement = parsed.data.placement ?? defaultPersonalPlacementForProvider(provider);

    const probe = await probePersonalConnection({
      preset,
      hosts,
      placement,
      secret: parsed.data.secret,
    });
    if (probe.probed && !probe.ok) {
      if (probe.status === 0) {
        throw new FlamingoError("UPSTREAM_UNAVAILABLE", "Could not reach the provider to verify this token.");
      }
      if (probe.status === 401 || probe.status === 403) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `The provider rejected this token (HTTP ${probe.status}). Verify that the token is valid and active.`,
        );
      }
      throw new FlamingoError("INVALID_QUERY", `Provider verification failed (HTTP ${probe.status}).`);
    }

    const label = parsed.data.label?.trim() || probe.label || null;
    const member = env.MEMBER_DO.getByName(doNames.member(auth.orgId, uid));
    const saved = await member.savePersonalConnection({
      name,
      preset,
      hosts,
      placement,
      label,
      secret: parsed.data.secret,
    });
    const [connection] = await hydrateAndPruneConnections(env, auth.orgId, member, [saved]);
    return Response.json(
      { ok: true, connection, probed: probe.probed },
      { headers: NO_STORE_HEADERS },
    );
  }

  const testMatch = TEST_RE.exec(url.pathname);
  if (testMatch && request.method === "POST") {
    const { auth, uid } = await requirePersonalConsoleUser(request, env, "test personal connections");
    const name = normalizePersonalConnectionName(decodeURIComponent(testMatch[1]!));
    const member = env.MEMBER_DO.getByName(doNames.member(auth.orgId, uid));
    const result = await member.testPersonalConnection(name);
    return Response.json(
      {
        ok: result.ok,
        status: result.status,
        latencyMs: result.latencyMs,
        ...(result.ok && result.label ? { identity: result.label, label: result.label } : {}),
        ...(result.error ? { error: result.error } : {}),
      },
      { headers: NO_STORE_HEADERS },
    );
  }

  const grantMatch = GRANT_RE.exec(url.pathname);
  if (grantMatch && request.method === "DELETE") {
    const { auth, uid } = await requirePersonalConsoleUser(request, env, "revoke personal connection grants");
    const name = normalizePersonalConnectionName(decodeURIComponent(grantMatch[1]!));
    const databaseId = decodeURIComponent(grantMatch[2]!);
    const apiAlias = decodeURIComponent(grantMatch[3]!);
    const member = env.MEMBER_DO.getByName(doNames.member(auth.orgId, uid));
    const revoked = await member.revokePersonalConnectionGrant(name, databaseId, apiAlias);
    return Response.json({ ok: true, revoked }, { headers: NO_STORE_HEADERS });
  }

  const itemMatch = ITEM_RE.exec(url.pathname);
  if (itemMatch && request.method === "DELETE") {
    const { auth, uid } = await requirePersonalConsoleUser(request, env, "delete personal connections");
    const name = normalizePersonalConnectionName(decodeURIComponent(itemMatch[1]!));
    const member = env.MEMBER_DO.getByName(doNames.member(auth.orgId, uid));
    const deleted = await member.deletePersonalConnection(name);
    return Response.json({ ok: true, deleted }, { headers: NO_STORE_HEADERS });
  }

  return null;
}
