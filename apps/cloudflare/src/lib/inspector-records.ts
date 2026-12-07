import type { RecordEnvelope } from "@flamingo/protocol";

/** A record as the database inspector lists and edits it (serializable across server functions). */
export interface InspectorRecordItem {
  id: string;
  path: string;
  collection: string;
  version: number;
  dataJson: string;
  preview: string;
  route: string | null;
  ownerId: string | null;
  sessionId: string | null;
  createdByLabel: string | null;
  updatedByLabel: string | null;
  createdAt: string;
  updatedAt: string;
}

const PREVIEW_KEYS = ["title", "name", "route", "status", "summary", "text", "contentType"];

/** One-line summary of a record's data: its most descriptive fields, else its first few. */
function summarizeRecordData(data: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of PREVIEW_KEYS) {
    const val = data[key];
    if (typeof val === "string" && val.trim()) {
      parts.push(`${key}: ${val.trim().slice(0, 60)}`);
    } else if (typeof val === "number" || typeof val === "boolean") {
      parts.push(`${key}: ${String(val)}`);
    }
    if (parts.length >= 3) break;
  }
  if (parts.length === 0) {
    for (const k of Object.keys(data).slice(0, 4)) {
      const v = data[k];
      const rendered =
        typeof v === "string"
          ? v.slice(0, 40)
          : typeof v === "number" || typeof v === "boolean"
            ? String(v)
            : v === null
              ? "null"
              : Array.isArray(v)
                ? `[${v.length}]`
                : "{…}";
      parts.push(`${k}: ${rendered}`);
    }
  }
  return parts.length > 0 ? parts.join(" · ") : "{}";
}

export function toInspectorRecordItem(rec: RecordEnvelope): InspectorRecordItem {
  const data = rec.data ?? {};
  return {
    id: rec.id,
    path: rec.path,
    collection: rec.collection,
    version: rec.version,
    dataJson: JSON.stringify(data, null, 2),
    preview: summarizeRecordData(data),
    route: typeof data.route === "string" ? data.route : null,
    ownerId: rec.ownerId ?? null,
    sessionId: rec.sessionId ?? null,
    createdByLabel: rec.createdBy ? `${rec.createdBy.actorType}:${rec.createdBy.actorId}` : null,
    updatedByLabel: rec.updatedBy ? `${rec.updatedBy.actorType}:${rec.updatedBy.actorId}` : null,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}
