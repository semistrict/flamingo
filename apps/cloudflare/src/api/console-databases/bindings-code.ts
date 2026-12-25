import {
  BindingScheduleCreateSchema,
  BindingScheduleUpdateSchema,
  FlamingoError,
  MAX_SCHEDULE_RUN_HISTORY,
  parseInput,
  type BindingSchedule,
  type BindingScheduleRun,
  type TriggerStatus,
} from "@flamingo/protocol";
import { bindingModule, type CodeRuntime, type StoredBinding } from "@flamingo/core";
import type { Env } from "../../env.ts";
import { jsonError, methodNotAllowed } from "../../http.ts";
import { requireConsoleDbOwner } from "./auth.ts";

export interface ConsoleBindingInfo {
  name: string;
  description: string;
  methods: string[];
  types: string;
  typeWarnings: string[];
  source?: string;
  inspectError?: string;
  version?: number;
}

export interface ConsoleDatabaseBindingsResponse {
  bindings: ConsoleBindingInfo[];
}

export interface ConsoleDatabaseSchedulesResponse {
  schedules: BindingSchedule[];
}

export interface ConsoleDatabaseTriggersResponse {
  triggers: TriggerStatus[];
}

export interface ConsoleScheduleMutationResponse {
  schedule: BindingSchedule;
}

export interface ConsoleScheduleDeleteResponse {
  deleted: boolean;
  id: string;
}

export interface ConsoleScheduleRunNowResponse {
  schedule: BindingSchedule;
  run: BindingScheduleRun;
}

export interface ConsoleScheduleRunsResponse {
  runs: BindingScheduleRun[];
}

const MAX_CONSOLE_SCHEDULE_REQUEST_BYTES = 32 * 1024;

const CONSOLE_DATABASE_BINDINGS_RE = /^\/api\/console\/sites\/([^/]+)\/bindings$/;
const CONSOLE_DATABASE_SCHEDULES_RE = /^\/api\/console\/sites\/([^/]+)\/schedules$/;
const CONSOLE_DATABASE_TRIGGERS_RE = /^\/api\/console\/sites\/([^/]+)\/triggers$/;
const CONSOLE_DATABASE_SCHEDULE_ITEM_RE = /^\/api\/console\/sites\/([^/]+)\/schedules\/([^/]+)$/;
const CONSOLE_DATABASE_SCHEDULE_RUN_RE = /^\/api\/console\/sites\/([^/]+)\/schedules\/([^/]+)\/run$/;
const CONSOLE_DATABASE_SCHEDULE_RUNS_RE = /^\/api\/console\/sites\/([^/]+)\/schedules\/([^/]+)\/runs$/;

async function plainRpc<T>(call: Promise<unknown>): Promise<T> {
  const result = await call;
  try {
    return structuredClone(result) as T;
  } finally {
    (result as Partial<Disposable> | null)?.[Symbol.dispose]?.();
  }
}

function decodePathSegment(raw: string, label: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new FlamingoError("INVALID_QUERY", `Malformed URL encoding in ${label}.`);
  }
}

async function readBoundedJsonObject(
  request: Request,
  maxBytes: number,
  hint = "Keep request bodies within the allowed size limit.",
): Promise<Record<string, unknown> | null> {
  const rawContentLength = request.headers.get("Content-Length");
  if (rawContentLength !== null) {
    const contentLength = Number(rawContentLength);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Request body exceeds the ${Math.floor(maxBytes / 1024)} KiB limit.`,
        {
          details: { maxBytes, contentLength },
          hint,
        },
      );
    }
  }
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new FlamingoError(
          "INVALID_QUERY",
          `Request body exceeds the ${Math.floor(maxBytes / 1024)} KiB limit.`,
          {
            details: { maxBytes },
            hint,
          },
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Inspect each stored binding once in parallel, isolating compilation/load failures per binding
 * so a single broken module never takes down the Bindings inspector endpoint.
 */
export async function inspectStoredBindings(
  storedBindings: readonly StoredBinding[],
  inspect: CodeRuntime["inspect"],
): Promise<ConsoleBindingInfo[]> {
  const sorted = [...storedBindings].sort((a, b) => a.name.localeCompare(b.name));
  const settled = await Promise.allSettled(
    sorted.map(async (stored) => inspect(await bindingModule(stored.definition.source))),
  );
  return settled.map((result, index) => {
    const stored = sorted[index]!;
    const base = {
      name: stored.name,
      description: stored.definition.description,
      source: stored.definition.source,
    };
    if (result.status === "rejected") {
      const reason = result.reason;
      const message = reason instanceof Error ? reason.message : String(reason);
      return {
        ...base,
        methods: [],
        types: "",
        typeWarnings: [],
        inspectError: message || "Binding inspection failed.",
      };
    }
    const inspected = result.value;
    if ("thrown" in inspected) {
      return {
        ...base,
        methods: [],
        types: "",
        typeWarnings: [],
        inspectError: inspected.thrown.message || "Binding inspection failed.",
      };
    }
    return {
      ...base,
      methods: inspected.methods,
      types: inspected.types,
      typeWarnings: inspected.typeWarnings,
    };
  });
}

export async function handleConsoleBindingsAndCodeRequest(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  const dbBindingsMatch = CONSOLE_DATABASE_BINDINGS_RE.exec(url.pathname);
  if (dbBindingsMatch) {
    if (request.method !== "GET") {
      return methodNotAllowed("GET", request.method);
    }
    try {
      const databaseId = decodePathSegment(dbBindingsMatch[1]!, "database ID");
      const { auth, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "inspect database bindings",
      );
      const storedBindings = await db.listBindings(auth);
      const bindings: ConsoleBindingInfo[] = storedBindings.map((binding) => ({
        name: binding.name,
        description: binding.definition.description,
        methods: binding.methods,
        types: binding.types,
        typeWarnings: binding.typeWarnings,
        source: binding.definition.source,
        version: binding.version,
      }));

      const payload: ConsoleDatabaseBindingsResponse = { bindings };
      return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      return jsonError(err, { "Cache-Control": "no-store" });
    }
  }

  const dbScheduleRunMatch = CONSOLE_DATABASE_SCHEDULE_RUN_RE.exec(url.pathname);
  if (dbScheduleRunMatch) {
    if (request.method !== "POST") {
      return methodNotAllowed("POST", request.method);
    }
    try {
      const databaseId = decodePathSegment(dbScheduleRunMatch[1]!, "database ID");
      const scheduleId = decodePathSegment(dbScheduleRunMatch[2]!, "schedule ID");
      const { auth, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "run scheduled bindings",
      );
      const outcome = await plainRpc<{ schedule: BindingSchedule; run: BindingScheduleRun }>(
        db.runScheduleNow(auth, scheduleId),
      );
      const payload: ConsoleScheduleRunNowResponse = {
        schedule: outcome.schedule,
        run: outcome.run,
      };
      return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      return jsonError(err, { "Cache-Control": "no-store" });
    }
  }

  const dbScheduleRunsMatch = CONSOLE_DATABASE_SCHEDULE_RUNS_RE.exec(url.pathname);
  if (dbScheduleRunsMatch) {
    if (request.method !== "GET") {
      return methodNotAllowed("GET", request.method);
    }
    try {
      const databaseId = decodePathSegment(dbScheduleRunsMatch[1]!, "database ID");
      const scheduleId = decodePathSegment(dbScheduleRunsMatch[2]!, "schedule ID");
      const { auth, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "inspect scheduled binding runs",
      );
      const rawLimit = url.searchParams.get("limit");
      let limit: number | undefined;
      if (rawLimit !== null && rawLimit.trim() !== "") {
        const parsedLimit = Number(rawLimit);
        if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_SCHEDULE_RUN_HISTORY) {
          throw new FlamingoError(
            "INVALID_QUERY",
            `Invalid limit '${rawLimit}'. Expected an integer between 1 and ${MAX_SCHEDULE_RUN_HISTORY}.`,
          );
        }
        limit = parsedLimit;
      }
      const runs = await plainRpc<BindingScheduleRun[]>(db.listScheduleRuns(auth, scheduleId, limit));
      const payload: ConsoleScheduleRunsResponse = { runs };
      return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      return jsonError(err, { "Cache-Control": "no-store" });
    }
  }

  const dbScheduleItemMatch = CONSOLE_DATABASE_SCHEDULE_ITEM_RE.exec(url.pathname);
  if (dbScheduleItemMatch) {
    if (request.method !== "PATCH" && request.method !== "DELETE") {
      return methodNotAllowed("PATCH, DELETE", request.method);
    }
    try {
      const databaseId = decodePathSegment(dbScheduleItemMatch[1]!, "database ID");
      const scheduleId = decodePathSegment(dbScheduleItemMatch[2]!, "schedule ID");
      const { auth, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "manage scheduled bindings",
      );

      if (request.method === "DELETE") {
        const res = await db.deleteSchedule(auth, scheduleId);
        const payload: ConsoleScheduleDeleteResponse = { deleted: res.deleted, id: res.id };
        return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
      }

      const body = await readBoundedJsonObject(
        request,
        MAX_CONSOLE_SCHEDULE_REQUEST_BYTES,
        "Keep schedule update payloads under 32 KiB.",
      );
      if (!body) {
        throw new FlamingoError("INVALID_QUERY", "Request body must be a JSON object.", {
          hint: "Send JSON fields to update (e.g. { enabled: false } or { schedule: 'every 15m' }).",
        });
      }
      const patch = parseInput(BindingScheduleUpdateSchema, body, "schedule update");
      const schedule = await plainRpc<BindingSchedule>(db.updateSchedule(auth, scheduleId, patch));
      const payload: ConsoleScheduleMutationResponse = { schedule };
      return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      return jsonError(err, { "Cache-Control": "no-store" });
    }
  }

  const dbTriggersMatch = CONSOLE_DATABASE_TRIGGERS_RE.exec(url.pathname);
  if (dbTriggersMatch) {
    if (request.method !== "GET") return methodNotAllowed("GET", request.method);
    try {
      const databaseId = decodePathSegment(dbTriggersMatch[1]!, "database ID");
      const { auth, db } = await requireConsoleDbOwner(request, env, databaseId, "list triggers");
      const payload: ConsoleDatabaseTriggersResponse = { triggers: await plainRpc<TriggerStatus[]>(db.listTriggers(auth)) };
      return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      return jsonError(err, { "Cache-Control": "no-store" });
    }
  }

  const dbSchedulesMatch = CONSOLE_DATABASE_SCHEDULES_RE.exec(url.pathname);
  if (dbSchedulesMatch) {
    if (request.method !== "GET" && request.method !== "POST") {
      return methodNotAllowed("GET, POST", request.method);
    }
    try {
      const databaseId = decodePathSegment(dbSchedulesMatch[1]!, "database ID");
      const { auth, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        request.method === "GET" ? "list scheduled bindings" : "create scheduled bindings",
      );

      if (request.method === "GET") {
        const schedules = await plainRpc<BindingSchedule[]>(db.listSchedules(auth));
        const payload: ConsoleDatabaseSchedulesResponse = { schedules };
        return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
      }

      const body = await readBoundedJsonObject(
        request,
        MAX_CONSOLE_SCHEDULE_REQUEST_BYTES,
        "Keep schedule creation payloads under 32 KiB.",
      );
      if (!body) {
        throw new FlamingoError("INVALID_QUERY", "Request body must be a JSON object.", {
          hint: "Send JSON with name, bindingName, method, schedule, and optional args/enabled fields.",
        });
      }
      const input = parseInput(BindingScheduleCreateSchema, body, "schedule");
      const schedule = await plainRpc<BindingSchedule>(db.createSchedule(auth, input));
      const payload: ConsoleScheduleMutationResponse = { schedule };
      return Response.json(payload, {
        status: 201,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return jsonError(err, { "Cache-Control": "no-store" });
    }
  }

  return null;
}
