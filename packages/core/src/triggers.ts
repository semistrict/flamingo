import {
  matchPathTemplate,
  parseDocumentPath,
  type RecordEnvelope,
  type TimeTriggerSpec,
  type TriggerSpec,
  type TriggerWriteType,
} from "@flamingo/protocol";
import { dataFieldProblem } from "./indexing.ts";
import { isTimestampMarker } from "./markers.ts";
import { getDataFieldValue } from "./query.ts";

/** What a trigger's method is called with. */
export interface TriggerEvent {
  /** The trigger's name. */
  trigger: string;
  /** What happened to the document since the last call for it, or `due`: its time came. */
  type: TriggerWriteType | "due";
  path: string;
  /** What the wildcards of the trigger's `match` stand for. */
  params: Record<string, string>;
  /** Rises with every write to the site: the same event keeps its `seq` when it is tried again. */
  seq: number;
  /** 1 for the first call about this event; more when earlier ones failed. */
  attempt: number;
  /** The document as it is now; `null` once deleted. */
  record: RecordEnvelope | null;
}

/** What a write means to a trigger. */
export type TriggerEffect =
  /** Call it, at once or `at` a time. `existed`: whether the document was there before the write. */
  | { kind: "call"; at: number | null; existed: boolean }
  /** The time it was to be called at no longer stands. */
  | { kind: "cancel" };

export const isTimeTrigger = (spec: TriggerSpec): spec is TimeTriggerSpec => "at" in spec;

/** The moment a field names: an ISO 8601 date and time, or a server timestamp. */
export function momentOf(value: unknown): number | null {
  const iso = isTimestampMarker(value) ? value.$ts : value;
  if (typeof iso !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(iso)) return null;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? at : null;
}

/** When a document asks for a time trigger to be called. */
export function dueAt(spec: TimeTriggerSpec, record: RecordEnvelope | null): number | null {
  return record && momentOf(getDataFieldValue(record.data, spec.at));
}

/** What a write that took a document from `before` to `after` means to a trigger, if anything. */
export function triggerEffect(spec: TriggerSpec, before: RecordEnvelope | null, after: RecordEnvelope | null): TriggerEffect | null {
  const path = (after ?? before)?.path;
  if (path === undefined || matchPathTemplate(spec.match, path) === null) return null;
  const existed = before !== null;
  if (isTimeTrigger(spec)) {
    const at = dueAt(spec, after);
    if (at === dueAt(spec, before)) return null;
    return at === null ? { kind: "cancel" } : { kind: "call", at, existed };
  }
  const type = !existed ? "create" : after === null ? "delete" : "update";
  return spec.on.includes(type) ? { kind: "call", at: null, existed } : null;
}

/**
 * What a trigger is told of a document it is due to be called for: `existed` when the last call
 * for it (or the first write since) found it, and is it there now. `null` when nothing of what
 * the trigger asked for is left to tell, such as a document created and deleted meanwhile.
 */
export function pendingEventType(spec: TriggerSpec, existed: boolean, exists: boolean): TriggerEvent["type"] | null {
  if (isTimeTrigger(spec)) return exists ? "due" : null;
  if (!existed && !exists) return null;
  const type = !existed ? "create" : exists ? "update" : "delete";
  return spec.on.includes(type) ? type : null;
}

/** Why a trigger cannot be declared, or `null` when it can. */
export function triggerProblem(spec: TriggerSpec): string | null {
  try {
    // Any document ID stands for a `{wildcard}` one.
    parseDocumentPath(spec.match.replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, "id"));
  } catch {
    return `'${spec.match}' does not match documents, as 'tasks/{taskId}' does`;
  }
  const problem = isTimeTrigger(spec) ? dataFieldProblem(spec.at) : null;
  return problem && `'${(spec as TimeTriggerSpec).at}' ${problem}`;
}
