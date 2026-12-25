export const INSPECTOR_TABS = [
  "records",
  "comments",
  "rules",
  "bindings",
  "git",
  "checkpoints",
  "internals",
  "logs",
  "audit",
] as const;

export type InspectorTab = (typeof INSPECTOR_TABS)[number];

export interface InspectorSearch {
  collection?: string;
  /** In the Git tab: the full ref name or commit id to look at, when not the default branch. */
  ref?: string;
}

export const OWNER_ONLY_TABS = new Set<InspectorTab>([
  "comments",
  "rules",
  "bindings",
  "checkpoints",
  "internals",
  "logs",
]);

export type LiveConnectionStatus = "connecting" | "live" | "reconnecting";

export function shortId(val: string, max = 18): string {
  return val.length > max ? `${val.slice(0, max)}…` : val;
}

export function parseJsonSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function formatJsonEditor(
  current: string,
  setter: (v: string) => void,
  onError: (m: string) => void,
) {
  try {
    const parsed = JSON.parse(current);
    setter(JSON.stringify(parsed, null, 2));
    onError("");
  } catch (err) {
    onError(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}
