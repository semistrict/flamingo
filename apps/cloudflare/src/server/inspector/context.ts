import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { doNames, parseCollectionPath, toFlamingoError } from "@flamingo/protocol";
import { resolveAuthFromBouncerSession } from "@/auth.ts";
import { serverFnEnv } from "../env.server.ts";
import { readServerFnSession } from "../session.server.ts";

/** Whether `raw` names a collection (top-level or nested), with or without records of its own. */
export function isCollectionPath(raw: string): boolean {
  try {
    parseCollectionPath(raw);
    return true;
  } catch {
    return false;
  }
}

export function formatErr(err: unknown): string {
  const flg = toFlamingoError(err);
  return flg.hint ? `${flg.message} (${flg.hint})` : flg.message;
}

export function parseJsonObject(
  dataJson: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataJson);
  } catch (parseErr) {
    return {
      ok: false,
      error: `Invalid JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Record data must be a JSON object." };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

export async function requireInspectorContext(databaseId: string) {
  const env = serverFnEnv();
  const request = getRequest();
  const url = new URL(request.url);
  setResponseHeader("Cache-Control", "no-store");

  const session = await readServerFnSession(request, env);
  if (!session) {
    return { env, url, session: null, auth: null, dbStub: null };
  }

  const orgId = session.orgId;
  const auth = await resolveAuthFromBouncerSession(env, session, {
    orgId,
    databaseId,
  });
  const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, databaseId));
  return { env, url, session, auth, dbStub };
}
