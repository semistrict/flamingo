import { FlamingoError, type CodeExecuteResult } from "@flamingo/protocol";
import { bindingModule, type CodeRuntime, type StoredBinding } from "@flamingo/core";
import type { Env } from "../../env.ts";
import { jsonError } from "../../http.ts";
import { databaseCodeRunner, databaseCodeRuntime } from "../../code/service.ts";
import { requireConsoleDbOwner } from "./auth.ts";

export interface ConsoleBindingInfo {
  name: string;
  description: string;
  methods: string[];
  types: string;
  typeWarnings: string[];
  source?: string;
  inspectError?: string;
}

export interface ConsoleDatabaseBindingsResponse {
  bindings: ConsoleBindingInfo[];
}

export interface ConsoleCodeExecuteResponse {
  result: CodeExecuteResult;
  durationMs: number;
}

const MAX_CONSOLE_CODE_BYTES = 64 * 1024;
const MAX_CONSOLE_CODE_REQUEST_BYTES = 128 * 1024;

const CONSOLE_DATABASE_BINDINGS_RE = /^\/api\/console\/databases\/([^/]+)\/bindings$/;
const CONSOLE_DATABASE_CODE_EXECUTE_RE = /^\/api\/console\/databases\/([^/]+)\/code\/execute$/;

async function readBoundedJsonObject(
  request: Request,
  maxBytes: number,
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
          hint: "Keep interactive runner requests under 128 KiB (and code under 64 KiB).",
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
            hint: "Keep interactive runner requests under 128 KiB (and code under 64 KiB).",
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
  if (dbCodeExecuteMatch && request.method === "POST") {
    try {
      const databaseId = decodeURIComponent(dbCodeExecuteMatch[1]!);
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
  if (dbBindingsMatch && request.method === "GET") {
    const databaseId = decodeURIComponent(dbBindingsMatch[1]!);
    const { session, auth, db } = await requireConsoleDbOwner(
      request,
      env,
      databaseId,
      "inspect database bindings",
    );
    const scope = { orgId: session.orgId, databaseId };
    const runtime = databaseCodeRuntime(env, scope);

    const storedBindings = await db.listCodeBindings(auth);
    const bindings = await inspectStoredBindings(storedBindings, (mod) => runtime.inspect(mod));

    const payload: ConsoleDatabaseBindingsResponse = { bindings };
    return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
  }

  return null;
}
