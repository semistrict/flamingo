import { FlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import type {
  BouncerOrgCreateInput,
  BouncerOrgUpdateInput,
  FlamingoSession,
} from "../bouncer.ts";
import { readSignInSession } from "../sign-in/index.ts";

/**
 * The signed-in browser user for an API call, read without refreshing: these responses do not
 * carry the session cookie, and refresh tokens are single use. Page loads refresh the session.
 */
function readApiSession(request: Request, env: Env) {
  const expectSessionId = request.headers.get("X-Flamingo-Session-Id")?.trim() || undefined;
  return readSignInSession(request, env, { refresh: false, expectSessionId });
}

export async function apiSession(request: Request, env: Env): Promise<FlamingoSession | null> {
  return (await readApiSession(request, env)).session;
}

export async function requireApiSession(request: Request, env: Env, action: string): Promise<FlamingoSession> {
  const { session, sessionMismatch, impersonationEnded } = await readApiSession(request, env);
  if (!session) {
    if (sessionMismatch || impersonationEnded) {
      throw new FlamingoError(
        "UNAUTHENTICATED",
        impersonationEnded
          ? `Your impersonation session ended before completing this request to ${action}.`
          : `Your browser session changed in another tab before completing this request to ${action}.`,
        { hint: "Reload the page and try again." },
      );
    }
    throw new FlamingoError("UNAUTHENTICATED", `Sign in to ${action}.`, {
      hint: "Sign in at /auth/login, or reload the page to renew your session.",
    });
  }
  return session;
}

function parseDomainsField(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
    throw new FlamingoError("INVALID_QUERY", "'domains' must be an array of domain strings.");
  }
  return raw
    .map((d) => d.trim().toLowerCase().replace(/^@+/, ""))
    .filter(Boolean);
}

export function parseBouncerOrgCreateInput(raw: unknown): BouncerOrgCreateInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FlamingoError("INVALID_QUERY", "Request body must be a JSON object.");
  }
  const body = raw as Record<string, unknown>;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) {
    throw new FlamingoError("INVALID_QUERY", "Organization 'name' is required.");
  }
  const out: BouncerOrgCreateInput = { name };
  if (body.slug !== undefined) {
    if (typeof body.slug !== "string" || !body.slug.trim()) {
      throw new FlamingoError("INVALID_QUERY", "Organization 'slug' must be a non-empty string.");
    }
    out.slug = body.slug.trim();
  }
  if (body.domains !== undefined) {
    out.domains = parseDomainsField(body.domains);
  }
  if (body.auto_join_domains !== undefined) {
    if (typeof body.auto_join_domains !== "boolean") {
      throw new FlamingoError("INVALID_QUERY", "'auto_join_domains' must be a boolean.");
    }
    out.auto_join_domains = body.auto_join_domains;
  }
  return out;
}

export function parseBouncerOrgUpdateInput(raw: unknown): BouncerOrgUpdateInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FlamingoError("INVALID_QUERY", "Request body must be a JSON object.");
  }
  const body = raw as Record<string, unknown>;
  const out: BouncerOrgUpdateInput = {};
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) {
      throw new FlamingoError("INVALID_QUERY", "Organization 'name' must be a non-empty string.");
    }
    out.name = body.name.trim();
  }
  if (body.slug !== undefined) {
    if (typeof body.slug !== "string" || !body.slug.trim()) {
      throw new FlamingoError("INVALID_QUERY", "Organization 'slug' must be a non-empty string.");
    }
    out.slug = body.slug.trim();
  }
  if (body.domains !== undefined) {
    out.domains = parseDomainsField(body.domains);
  }
  if (body.auto_join_domains !== undefined) {
    if (typeof body.auto_join_domains !== "boolean") {
      throw new FlamingoError("INVALID_QUERY", "'auto_join_domains' must be a boolean.");
    }
    out.auto_join_domains = body.auto_join_domains;
  }
  if (Object.keys(out).length === 0) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "Provide at least one field to update: 'name', 'slug', 'domains', or 'auto_join_domains'.",
    );
  }
  return out;
}
