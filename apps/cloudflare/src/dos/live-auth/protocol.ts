import {
  FilterOperatorSchema,
  QueryWhereSchema,
  type AuthContext,
  type LiveQueryServerFrame,
  type QueryWhere,
} from "@flamingo/protocol";

/** Whether a caller's verified token has passed its expiration timestamp. */
export function isAuthExpired(auth: AuthContext, nowMs = Date.now()): boolean {
  const expMs =
    typeof auth.expiresAt === "number" && Number.isFinite(auth.expiresAt)
      ? auth.expiresAt
      : typeof auth.claims?.exp === "number" && Number.isFinite(auth.claims.exp)
        ? Math.floor(auth.claims.exp * 1000)
        : null;
  return expMs !== null && expMs <= nowMs;
}

/** What a socket is told once `auth` is its caller. */
export function authOkFrame(auth: AuthContext): Extract<LiveQueryServerFrame, { op: "auth_ok" }> {
  const expiresAt = auth.expiresAt ?? null;
  return { op: "auth_ok", principalId: auth.uid, expiresAt, ttlMs: expiresAt === null ? null : expiresAt - Date.now() };
}

export function sendWsFrame(ws: WebSocket, frame: LiveQueryServerFrame): void {
  try {
    ws.send(JSON.stringify(frame));
  } catch {
    // socket already closed
  }
}

export function computeInitials(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return "?";
  const parts = cleaned.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

const liveOperators = FilterOperatorSchema.strict();

/** The protocol checks the outer clause. Check nested filters even on an empty collection. */
export function validLiveFilter(where?: QueryWhere): boolean {
  const pending = where ? [where] : [];
  while (pending.length) {
    for (const [field, value] of Object.entries(pending.pop()!)) {
      if (field === "$and" || field === "$or") {
        if (!Array.isArray(value)) return false;
        for (const child of value) {
          const clause = QueryWhereSchema.safeParse(child);
          if (!clause.success) return false;
          pending.push(clause.data);
        }
      } else if (!field || field.startsWith("$")) {
        return false;
      } else if (value && typeof value === "object" && !Array.isArray(value)) {
        const keys = Object.keys(value);
        if (keys.length && keys.every((key) => key.startsWith("$")) && !liveOperators.safeParse(value).success) {
          return false;
        }
      }
    }
  }
  return true;
}
