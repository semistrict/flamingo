export function buildSessionHeaders(
  sessionId?: string | null,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    ...extra,
    ...(sessionId ? { "X-Flamingo-Session-Id": sessionId } : {}),
  };
}
