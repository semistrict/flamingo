import type { DatabaseMeta } from "@flamingo/protocol";
import { formatApiError } from "@/lib/api-error";
import { buildSessionHeaders } from "@/lib/session-headers";

export type LaunchStarterResult =
  | { ok: true; database: DatabaseMeta }
  | { ok: false; status: number; message: string };

export async function launchStarterDatabase(input: {
  slug: string;
  sessionId?: string | null;
  name?: string;
}): Promise<LaunchStarterResult> {
  try {
    const payload: { template: string; name?: string } = {
      template: input.slug,
      ...(input.name ? { name: input.name } : {}),
    };
    const res = await fetch("/api/console/databases", {
      method: "POST",
      headers: buildSessionHeaders(input.sessionId, {
        Accept: "application/json",
        "Content-Type": "application/json",
      }),
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        message: formatApiError(data, res.status),
      };
    }
    return { ok: true, database: data as DatabaseMeta };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      message: err instanceof Error ? err.message : "Network error while launching starter.",
    };
  }
}
