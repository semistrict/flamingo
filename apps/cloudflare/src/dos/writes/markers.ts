import {
  doNames,
  FlamingoError,
  isGenericAgentDisplayName,
  slugifyMentionHandle,
  type AuthContext,
} from "@flamingo/protocol";
import { isDatabaseOwner, processSiteRefsForWrite } from "@flamingo/core";
import type { DatabaseWritesDependencies, DatabaseWritesMeta } from "./types.ts";

export function resolveCallerDisplayName(auth: AuthContext): string | null {
  if (auth.principalType === "agent") {
    const agentName =
      auth.agent?.name ??
      auth.actorAgent?.name ??
      (typeof auth.claims.agent_name === "string" ? auth.claims.agent_name : null);
    if (agentName && agentName.trim()) return agentName.trim();
  }
  const claimName =
    (typeof auth.claims.name === "string" && auth.claims.name.trim()) ||
    (typeof auth.claims.preferred_username === "string" && auth.claims.preferred_username.trim()) ||
    (typeof auth.claims.email === "string" && auth.claims.email.trim()) ||
    null;
  if (claimName) return claimName;
  if (auth.actorAgent?.name) return auth.actorAgent.name;
  return auth.uid;
}

/**
 * Generic `{ "$actor": "caller" }` inline marker resolution (works in any collection or extension).
 * Stamps a verified caller snapshot `{ id, name, handle, type, isOwner, agentName?, agentHandle? }`.
 */
export function buildCallerActorStamp(hydrated: AuthContext): Record<string, unknown> {
  const displayName = resolveCallerDisplayName(hydrated) ?? hydrated.uid ?? "Member";
  const isOwner = isDatabaseOwner(hydrated);
  const resolvedAgentName =
    hydrated.actorAgent?.name ||
    hydrated.agent?.name ||
    (typeof hydrated.claims.agent_name === "string" && hydrated.claims.agent_name.trim()
      ? hydrated.claims.agent_name.trim()
      : null);
  const agentName =
    resolvedAgentName && !isGenericAgentDisplayName(resolvedAgentName)
      ? resolvedAgentName.slice(0, 80)
      : null;
  const agentHandle = agentName ? slugifyMentionHandle(agentName) : null;
  return {
    id: hydrated.uid ?? "member",
    name: displayName,
    handle: slugifyMentionHandle(displayName),
    type: hydrated.principalType,
    isOwner,
    ...(agentName ? { agentName, agentHandle } : {}),
  };
}

export function resolveInlineActorMarkers(
  hydrated: AuthContext,
  data: Record<string, unknown>,
): Record<string, unknown> {
  let stamp: Record<string, unknown> | null = null;
  const getStamp = () => (stamp ??= buildCallerActorStamp(hydrated));
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj);
      if (keys.length === 1 && obj.$actor === "caller") {
        return { ...getStamp() };
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) out[k] = walk(v);
      return out;
    }
    return value;
  };
  return walk(data) as Record<string, unknown>;
}

export async function resolveDbRefsForWrite(
  deps: Pick<DatabaseWritesDependencies, "env">,
  meta: DatabaseWritesMeta,
  data: Record<string, unknown>,
  nowIso: string,
  existingData?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const orgStub = deps.env.ORG_DO.getByName(doNames.org(meta.orgId));
  const cache = new Map<string, { orgId: string; siteId: string; name: string }>();

  // Map existing $siteRef entries by (fieldPath, targetSiteId) so an unchanged dangling ref
  // does not block unrelated updates on a record after the target site is deleted.
  const existingByField = new Map<string, { siteId: string; orgId: string; name: string }>();
  if (existingData) {
    const collectExisting = (node: unknown, prefix: string): void => {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          collectExisting(node[i], prefix ? `${prefix}[${i}]` : `[${i}]`);
        }
        return;
      }
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, unknown>;
      if (typeof obj.$siteRef === "string" && obj.$siteRef.length > 0) {
        existingByField.set(`${prefix}|${obj.$siteRef}`, {
          siteId: obj.$siteRef,
          orgId: typeof obj.orgId === "string" ? obj.orgId : meta.orgId,
          name: typeof obj.name === "string" ? obj.name : obj.$siteRef,
        });
        return;
      }
      for (const [k, v] of Object.entries(obj)) {
        collectExisting(v, prefix ? `${prefix}.${k}` : k);
      }
    };
    collectExisting(existingData, "");
  }

  return processSiteRefsForWrite(
    data,
    async (ref) => {
      if (ref.targetOrgId && ref.targetOrgId !== meta.orgId) {
        throw new FlamingoError(
          "ORG_MISMATCH",
          `Cross-org $siteRef to org '${ref.targetOrgId}' is not permitted.`,
        );
      }
      const hit = cache.get(ref.targetSiteId);
      if (hit) return hit;
      const siteMeta = await orgStub.getDatabaseMeta(ref.targetSiteId);
      if (!siteMeta) {
        const prev = existingByField.get(`${ref.fieldPath}|${ref.targetSiteId}`);
        if (prev) return prev;
        throw new FlamingoError(
          "NOT_FOUND",
          `Referenced site '${ref.targetSiteId}' not found in org '${meta.orgId}'.`,
        );
      }
      const resolved = { orgId: siteMeta.orgId, siteId: siteMeta.id, name: siteMeta.name };
      cache.set(ref.targetSiteId, resolved);
      return resolved;
    },
    nowIso,
  );
}
