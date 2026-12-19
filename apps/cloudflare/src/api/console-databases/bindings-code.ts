import {
  BindingNameSchema,
  BindingScheduleCreateSchema,
  BindingScheduleUpdateSchema,
  FlamingoError,
  MAX_CODE_SOURCE_BYTES,
  MAX_QUERY_LIMIT,
  MAX_SCHEDULE_RUN_HISTORY,
  RESERVED_BINDINGS_COLLECTION,
  parseBindingDefinition,
  parseInput,
  type BindingSchedule,
  type BindingScheduleRun,
  type CodeExecuteResult,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { bindingModule, type CodeRuntime, type StoredBinding } from "@flamingo/core";
import type { Env } from "../../env.ts";
import { jsonError } from "../../http.ts";
import { databaseCodeRunner, databaseCodeRuntime } from "../../code/service.ts";
import { methodNotAllowed, requireConsoleDbOwner } from "./auth.ts";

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

export interface ConsoleBindingMutationResponse {
  binding: ConsoleBindingInfo;
  created: boolean;
}

export interface ConsoleBindingDeleteResponse {
  deleted: boolean;
  name: string;
}

export interface ConsoleCodeExecuteResponse {
  result: CodeExecuteResult;
  durationMs: number;
}

export interface ConsoleDatabaseSchedulesResponse {
  schedules: BindingSchedule[];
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

const MAX_CONSOLE_CODE_BYTES = 64 * 1024;
const MAX_CONSOLE_CODE_REQUEST_BYTES = 128 * 1024;
const MAX_CONSOLE_BINDING_REQUEST_BYTES = MAX_CODE_SOURCE_BYTES * 2 + 16 * 1024;
const MAX_CONSOLE_SCHEDULE_REQUEST_BYTES = 32 * 1024;

const CONSOLE_DATABASE_BINDINGS_RE = /^\/api\/console\/databases\/([^/]+)\/bindings$/;
const CONSOLE_DATABASE_BINDING_ITEM_RE = /^\/api\/console\/databases\/([^/]+)\/bindings\/([^/]+)$/;
const CONSOLE_DATABASE_CODE_EXECUTE_RE = /^\/api\/console\/databases\/([^/]+)\/code\/execute$/;
const CONSOLE_DATABASE_SCHEDULES_RE = /^\/api\/console\/databases\/([^/]+)\/schedules$/;
const CONSOLE_DATABASE_SCHEDULE_ITEM_RE = /^\/api\/console\/databases\/([^/]+)\/schedules\/([^/]+)$/;
const CONSOLE_DATABASE_SCHEDULE_RUN_RE = /^\/api\/console\/databases\/([^/]+)\/schedules\/([^/]+)\/run$/;
const CONSOLE_DATABASE_SCHEDULE_RUNS_RE = /^\/api\/console\/databases\/([^/]+)\/schedules\/([^/]+)\/runs$/;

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

function parseBindingNameParam(raw: string): string {
  const name = decodePathSegment(raw, "binding name");
  const checked = BindingNameSchema.safeParse(name);
  if (!checked.success) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid binding name '${name}': ${checked.error.issues[0]?.message ?? "malformed"}`,
      {
        details: { name },
        hint: "Use UPPER_SNAKE_CASE (e.g. BILLING or TRACKER); 'DB' and 'CALLER' are reserved.",
      },
    );
  }
  return checked.data;
}

function parseIfMatchVersion(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const unquoted = trimmed.replace(/^W\//i, "").replace(/^"(.*)"$/, "$1").trim();
  if (!/^\d+$/.test(unquoted)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid If-Match header '${raw}'.`, {
      details: { ifMatch: raw },
      hint: "Send the binding's numeric version (e.g. If-Match: 2).",
    });
  }
  const version = Number(unquoted);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new FlamingoError("INVALID_QUERY", `Invalid If-Match version '${raw}'.`, {
      details: { ifMatch: raw },
      hint: "Send a positive integer version from GET /bindings or the previous PUT response.",
    });
  }
  return version;
}

async function loadBindingVersions(
  db: ReturnType<Env["DATABASE_DO"]["getByName"]>,
  auth: Parameters<ReturnType<Env["DATABASE_DO"]["getByName"]>["queryRecords"]>[0],
): Promise<Map<string, number>> {
  const versions = new Map<string, number>();
  let cursor: string | null = null;
  try {
    do {
      const page: QueryResponse = await db.queryRecords(auth, {
        collection: RESERVED_BINDINGS_COLLECTION,
        limit: MAX_QUERY_LIMIT,
        collectionGroup: false,
        explain: false,
        ...(cursor ? { cursor } : {}),
      });
      for (const rec of page.records) {
        versions.set(rec.id, rec.version);
      }
      cursor = page.nextCursor;
    } while (cursor);
  } catch {
    // Non-fatal: version metadata enables optimistic concurrency (If-Match) in Bindings Studio.
  }
  return versions;
}

async function readBoundedJsonObject(
  request: Request,
  maxBytes: number,
  hint = "Keep interactive runner requests under 128 KiB (and code under 64 KiB).",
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
  const dbCodeExecuteMatch = CONSOLE_DATABASE_CODE_EXECUTE_RE.exec(url.pathname);
  if (dbCodeExecuteMatch) {
    if (request.method !== "POST") {
      return methodNotAllowed("POST", request.method);
    }
    try {
      const databaseId = decodePathSegment(dbCodeExecuteMatch[1]!, "database ID");
      const { session, auth } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "execute code",
      );
      const body = (await readBoundedJsonObject(request, MAX_CONSOLE_CODE_REQUEST_BYTES)) as {
        code?: unknown;
      } | null;
      if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.code !== "string") {
        throw new FlamingoError("INVALID_QUERY", "Request body must include string 'code'.", {
          hint: "Pass TypeScript or JavaScript module source: export default async function (env) { ... }",
        });
      }
      if (!body.code.trim()) {
        throw new FlamingoError("INVALID_QUERY", "Code must not be empty.", {
          hint: "Export a default async function accepting env, e.g. export default async function (env) { return env.CALLER; }",
        });
      }
      if (new TextEncoder().encode(body.code).byteLength > MAX_CONSOLE_CODE_BYTES) {
        throw new FlamingoError("INVALID_QUERY", "Code exceeds the 64 KiB runner limit.", {
          details: { maxBytes: MAX_CONSOLE_CODE_BYTES },
          hint: "Keep interactive runner scripts under 64 KiB, or move larger logic into a stored binding.",
        });
      }
      const startedAt = Date.now();
      const result = await databaseCodeRunner(env, url.origin, {
        orgId: session.orgId,
        databaseId,
      }).execute(auth, body.code);
      const durationMs = Math.max(0, Date.now() - startedAt);
      const payload: ConsoleCodeExecuteResponse = { result, durationMs };
      return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      return jsonError(err, { "Cache-Control": "no-store" });
    }
  }

  const dbBindingsMatch = CONSOLE_DATABASE_BINDINGS_RE.exec(url.pathname);
  if (dbBindingsMatch) {
    if (request.method !== "GET") {
      return methodNotAllowed("GET", request.method);
    }
    try {
      const databaseId = decodePathSegment(dbBindingsMatch[1]!, "database ID");
      const { session, auth, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "inspect database bindings",
      );
      const scope = { orgId: session.orgId, databaseId };
      const runtime = databaseCodeRuntime(env, scope);

      const [storedBindings, versions] = await Promise.all([
        db.listCodeBindings(auth),
        loadBindingVersions(db, auth),
      ]);
      const inspected = await inspectStoredBindings(storedBindings, (mod) => runtime.inspect(mod));
      const bindings: ConsoleBindingInfo[] = inspected.map((binding) => {
        const version = versions.get(binding.name);
        return version !== undefined ? { ...binding, version } : binding;
      });

      const payload: ConsoleDatabaseBindingsResponse = { bindings };
      return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      return jsonError(err, { "Cache-Control": "no-store" });
    }
  }

  const dbBindingItemMatch = CONSOLE_DATABASE_BINDING_ITEM_RE.exec(url.pathname);
  if (dbBindingItemMatch) {
    if (request.method !== "PUT" && request.method !== "DELETE") {
      return methodNotAllowed("PUT, DELETE", request.method);
    }
    try {
      const databaseId = decodePathSegment(dbBindingItemMatch[1]!, "database ID");
      const { session, auth, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "manage database bindings",
      );
      const name = parseBindingNameParam(dbBindingItemMatch[2]!);
      const path = `${RESERVED_BINDINGS_COLLECTION}/${name}`;

      if (request.method === "DELETE") {
        const res = await db.deleteRecord(auth, path);
        const payload: ConsoleBindingDeleteResponse = { deleted: res.deleted, name };
        return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
      }

      const ifNoneMatch = request.headers.get("If-None-Match")?.trim();
      const ifMatchVersion = parseIfMatchVersion(request.headers.get("If-Match"));

      const body = await readBoundedJsonObject(
        request,
        MAX_CONSOLE_BINDING_REQUEST_BYTES,
        "Keep stored binding source under 256 KiB.",
      );
      if (!body) {
        throw new FlamingoError("INVALID_QUERY", "Request body must be a JSON object.", {
          hint: "Send JSON with string 'description' and TypeScript 'source' fields.",
        });
      }
      const definition = parseBindingDefinition(name, {
        description: body.description,
        source: body.source,
      });
      if (!definition.source.trim()) {
        throw new FlamingoError("INVALID_QUERY", `Binding '${name}' source must not be empty.`, {
          details: { binding: name },
          hint: "Export a default class with at least one public method.",
        });
      }

      const data: Record<string, unknown> = { ...definition };
      const existing = (await db.getRecord(auth, path)) as RecordEnvelope | null;
      if (ifNoneMatch === "*" && existing) {
        throw new FlamingoError("VERSION_CONFLICT", `Binding '${name}' already exists.`, {
          details: { name },
          hint: "Choose a different binding name or edit the existing binding instead.",
        });
      }
      if (!existing && ifMatchVersion !== undefined) {
        throw new FlamingoError(
          "VERSION_CONFLICT",
          `Binding '${name}' no longer exists (expected v${ifMatchVersion}).`,
          {
            details: { name, expectedVersion: ifMatchVersion },
            hint: "Refresh the Bindings list before saving or create the binding again.",
          },
        );
      }

      const savedRecord = existing
        ? ((await db.updateRecord(
            auth,
            path,
            {
              // Replace the definition: drop fields the new one omits.
              ...Object.fromEntries(Object.keys(existing.data).map((k) => [k, { $unset: true }])),
              ...data,
            },
            ifMatchVersion !== undefined ? { ifVersion: ifMatchVersion } : undefined,
          )) as RecordEnvelope)
        : ((await db.createRecord(auth, RESERVED_BINDINGS_COLLECTION, data, {
            id: name,
          })) as RecordEnvelope);

      const runtime = databaseCodeRuntime(env, { orgId: session.orgId, databaseId });
      const inspected = await inspectStoredBindings([{ name, definition }], (mod) =>
        runtime.inspect(mod),
      );
      const payload: ConsoleBindingMutationResponse = {
        binding: { ...inspected[0]!, version: savedRecord.version },
        created: !existing,
      };
      return Response.json(payload, {
        status: existing ? 200 : 201,
        headers: { "Cache-Control": "no-store" },
      });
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
