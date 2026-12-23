import {
  doNames,
  slugifyMentionHandle,
  type AuthContext,
  type PresenceAgentInfo,
  type PresenceController,
  type PrincipalType,
} from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import { computeInitials } from "./protocol.ts";

export interface ResolvedPresenceActor {
  /** Stable viewer identity key (`usr_...`, `agt_...`, or `usr_...:agent:<agentId>` so an agent never collapses with its controller's human tab). */
  presenceId: string;
  uid: string | null;
  name: string;
  initials: string;
  principalType: PrincipalType;
  agent?: PresenceAgentInfo;
}

function nonEmpty(value: unknown, maxLen = 80): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function humanNameFromClaims(claims: Record<string, unknown>): string | null {
  return (
    nonEmpty(claims.name) ??
    nonEmpty(claims.preferred_username) ??
    nonEmpty(claims.email) ??
    null
  );
}

function shortId(id: string): string {
  return id.length > 18 ? `${id.slice(0, 12)}…` : id;
}

function controllerFromClaims(auth: AuthContext): PresenceController | null {
  const claims = auth.claims ?? {};
  const act =
    claims.act && typeof claims.act === "object" && !Array.isArray(claims.act)
      ? (claims.act as Record<string, unknown>)
      : null;

  const explicitName =
    nonEmpty(claims.controlled_by_name) ??
    nonEmpty(claims.owner_name) ??
    nonEmpty(claims.sponsor_name) ??
    nonEmpty(act?.name) ??
    nonEmpty(act?.preferred_username) ??
    nonEmpty(act?.email) ??
    null;

  const explicitUid =
    nonEmpty(claims.controlled_by_uid, 128) ??
    nonEmpty(claims.owner_uid, 128) ??
    nonEmpty(claims.owner_id, 128) ??
    nonEmpty(claims.sponsor_uid, 128) ??
    nonEmpty(act?.sub, 128) ??
    auth.roleSimulation?.authorizedByUid ??
    null;

  if (explicitName) {
    return { uid: explicitUid, name: explicitName };
  }
  if (explicitUid) {
    return { uid: explicitUid, name: shortId(explicitUid) };
  }
  return null;
}

/**
 * Derive server-verified presence identity (including agent badge & human controller attribution)
 * strictly from `AuthContext`. Client-supplied display names can only act as a fallback when no
 * verified name exists, and can never forge or hide agent/controller attribution.
 */
export function resolvePresenceActorSync(
  auth: AuthContext,
  socketId: string,
  fallbackClientName?: string,
  resolvedController?: PresenceController | null,
): ResolvedPresenceActor {
  const clientName = nonEmpty(fallbackClientName);
  const humanClaimName = humanNameFromClaims(auth.claims ?? {});
  const fallbackId = auth.uid ? shortId(auth.uid) : "Guest";

  // Case 1: Interactive coding agent acting on behalf of a signed-in human (`principalType: "user"` + `actorAgent`).
  if (auth.principalType === "user" && auth.actorAgent) {
    const agentName = nonEmpty(auth.actorAgent.name) ?? clientName ?? "Agent";
    const controllerName = resolvedController?.name ?? humanClaimName ?? fallbackId;
    const agent: PresenceAgentInfo = {
      id: auth.actorAgent.id,
      name: agentName,
      handle: auth.actorAgent.handle || slugifyMentionHandle(agentName),
      kind: auth.actorAgent.kind,
      controlledBy: {
        uid: resolvedController?.uid ?? auth.uid,
        name: controllerName,
      },
    };
    return {
      presenceId: `${auth.uid ?? socketId}:agent:${auth.actorAgent.id}`,
      uid: auth.uid,
      name: agentName,
      initials: computeInitials(agentName),
      principalType: "user",
      agent,
    };
  }

  // Case 2: Headless / runtime agent (`principalType: "agent"`, or role-simulated agent).
  const simulatedAgent = auth.roleSimulation?.principalType === "agent";
  if (auth.principalType === "agent" || simulatedAgent) {
    const agentId = auth.agent?.id ?? auth.actorAgent?.id ?? auth.uid ?? socketId;
    const agentName =
      nonEmpty(auth.roleSimulation?.displayName) ??
      nonEmpty(auth.actorAgent?.name) ??
      nonEmpty(auth.agent?.name) ??
      nonEmpty(auth.claims?.agent_name) ??
      nonEmpty(auth.claims?.name) ??
      clientName ??
      shortId(agentId);
    const kind = auth.agent?.kind ?? auth.actorAgent?.kind ?? "runtime";
    const controlledBy = resolvedController !== undefined ? resolvedController : controllerFromClaims(auth);
    const agent: PresenceAgentInfo = {
      id: agentId,
      name: agentName,
      handle: auth.agent?.handle ?? auth.actorAgent?.handle ?? slugifyMentionHandle(agentName),
      kind,
      controlledBy: controlledBy ?? null,
    };
    return {
      presenceId: auth.uid ? `${auth.uid}:agent:${agentId}` : `${socketId}:agent:${agentId}`,
      uid: auth.uid,
      name: agentName,
      initials: computeInitials(agentName),
      principalType: "agent",
      agent,
    };
  }

  // Case 3: Regular human (or service) viewer.
  const displayName = (humanClaimName ?? clientName ?? fallbackId).slice(0, 80);
  return {
    presenceId: auth.uid ?? socketId,
    uid: auth.uid,
    name: displayName,
    initials: computeInitials(displayName),
    principalType: auth.principalType,
  };
}

/**
 * Async variant used once on `presence` / `presence_join`: when a headless agent has no controller
 * display name in its token claims, resolves the human controller's display name from `UserDO`
 * via `roleSimulation.authorizedByUid`, `claims.controlled_by_uid`/`owner_uid`, or `session.participants[0]`.
 */
export async function resolvePresenceActor(
  env: Env,
  auth: AuthContext,
  socketId: string,
  fallbackClientName?: string,
): Promise<ResolvedPresenceActor> {
  // Case 1: Coding agent acting for a signed-in human whose credential has no embedded name claim (e.g. API key).
  if (auth.principalType === "user" && auth.actorAgent) {
    if (!humanNameFromClaims(auth.claims ?? {}) && auth.uid?.startsWith("usr_")) {
      const user = await env.USER_DO.getByName(doNames.user(auth.uid))
        .getUser()
        .catch(() => null);
      const resolvedName = nonEmpty(user?.displayName) ?? nonEmpty(user?.email);
      if (resolvedName) {
        return resolvePresenceActorSync(auth, socketId, fallbackClientName, {
          uid: auth.uid,
          name: resolvedName,
        });
      }
    }
    return resolvePresenceActorSync(auth, socketId, fallbackClientName);
  }

  const simulatedAgent = auth.roleSimulation?.principalType === "agent";
  if (auth.principalType !== "agent" && !simulatedAgent) {
    return resolvePresenceActorSync(auth, socketId, fallbackClientName);
  }

  const fromClaims = controllerFromClaims(auth);
  const candidateUid =
    fromClaims?.uid ??
    (auth.session?.participants && auth.session.participants.length > 0
      ? auth.session.participants[0]!
      : null);

  if (fromClaims && (!candidateUid || fromClaims.name !== shortId(candidateUid))) {
    return resolvePresenceActorSync(auth, socketId, fallbackClientName, fromClaims);
  }

  if (candidateUid && candidateUid.startsWith("usr_")) {
    const user = await env.USER_DO.getByName(doNames.user(candidateUid))
      .getUser()
      .catch(() => null);
    const resolvedName = nonEmpty(user?.displayName) ?? nonEmpty(user?.email) ?? fromClaims?.name ?? shortId(candidateUid);
    return resolvePresenceActorSync(auth, socketId, fallbackClientName, {
      uid: candidateUid,
      name: resolvedName,
    });
  }

  return resolvePresenceActorSync(auth, socketId, fallbackClientName, fromClaims);
}
