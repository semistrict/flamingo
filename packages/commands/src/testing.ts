import type { AuthContext } from "@flamingo/protocol";
import type { FlamingoBackend } from "./backend.ts";
import type { ServerFeature } from "./server-features.ts";

/**
 * A backend for tests: the given methods, and every other method rejecting, so a test states
 * exactly which operations it expects to run. It has every feature unless told otherwise.
 */
export function stubBackend(methods: Partial<FlamingoBackend>): FlamingoBackend {
  const stubbed: Partial<FlamingoBackend> = { features: new Set<ServerFeature>(["code", "browser"]), ...methods };
  return new Proxy(stubbed, {
    get: (target, key: string) =>
      target[key as keyof FlamingoBackend] ??
      (() => Promise.reject(new Error(`backend.${key} is not stubbed in this test`))),
  }) as FlamingoBackend;
}

/** An agent credential with the given scopes, owner of every database. */
export function testAuth(scopes: string[] = ["*"]): AuthContext {
  return {
    orgId: "org_1",
    principalType: "agent",
    uid: "agt_1",
    issuer: null,
    member: { id: "mem_org_1:agt_1", roles: ["admin"], siteGrants: ["*"] },
    siteRoles: ["owner"],
    agent: { id: "agt_1", kind: "coding", scopes },
    session: null,
    claims: {},
    scopes,
  };
}
