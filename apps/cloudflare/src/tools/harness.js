// The main module of every tool isolate (loaded as text into the Dynamic Worker Loader, next to
// the tool's own module, `tool.js`). It turns the host object the Worker passes each call into
// the `ctx` tools see, keeps each call's console output apart (one isolate serves concurrent
// calls), and reports what the tool returned or threw. The isolate has no network and no
// bindings: everything a tool can do goes through the host, which checks it.
import { WorkerEntrypoint } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
// A namespace import: a module without a default export still loads, so the harness can say what is wrong.
import * as toolModule from "./tool.js";

const tool = toolModule.default;

const MAX_LOG_LINES = 50;
const MAX_LOG_LINE_LENGTH = 4000;

/** The call running now: its console output and its ctx. */
const calls = new AsyncLocalStorage();

/** A Flamingo error from the host (`err.code`, `err.details`, `err.hint`), as tool code sees it. */
class FlamingoError extends Error {
  constructor(body) {
    super(body.message);
    this.name = "FlamingoError";
    this.code = body.code;
    this.details = body.details ?? {};
    this.hint = body.hint;
    this.retryable = body.retryable;
    Object.defineProperty(this, "body", { value: body, enumerable: false });
  }
}

/** Errors from the host carry their canonical envelope as their message: give the tool a FlamingoError. */
function fromHost(err) {
  const text = err instanceof Error ? err.message.trim() : "";
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.error && typeof parsed.error.code === "string") return new FlamingoError(parsed.error);
    } catch {
      // Not an envelope.
    }
  }
  return err;
}

async function host(fn) {
  try {
    return await fn();
  } catch (err) {
    throw fromHost(err);
  }
}

function format(args) {
  return args
    .map((arg) => {
      if (typeof arg === "string") return arg;
      if (arg instanceof Error) return arg.stack ?? `${arg.name}: ${arg.message}`;
      try {
        return JSON.stringify(arg) ?? String(arg);
      } catch {
        return String(arg);
      }
    })
    .join(" ");
}

for (const [method, level] of [
  ["debug", "debug"],
  ["log", "info"],
  ["info", "info"],
  ["warn", "warn"],
  ["error", "error"],
]) {
  console[method] = (...args) => {
    const call = calls.getStore();
    if (!call) return;
    if (call.logs.length >= MAX_LOG_LINES) {
      call.dropped += 1;
      return;
    }
    call.logs.push({ level, message: format(args).slice(0, MAX_LOG_LINE_LENGTH) });
  };
}

// The isolate has no network of its own: `fetch()` calls installed outside APIs through the host,
// exactly like `ctx.fetch()` (actions only).
globalThis.fetch = (input, init) => {
  const call = calls.getStore();
  if (!call) return Promise.reject(new Error("fetch() only works while a tool runs."));
  return call.ctx.fetch(input, init);
};

function contextFor(caller, hostStub) {
  return Object.freeze({
    auth: Object.freeze(caller),
    db: Object.freeze({
      get: (path) => host(() => hostStub.get(path)),
      query: (request) => host(() => hostStub.query(request)),
      create: (collection, data, options) => host(() => hostStub.create(collection, data, options)),
      update: (path, patch, options) => host(() => hostStub.update(path, patch, options)),
      delete: (path, options) => host(() => hostStub.delete(path, options)),
      batch: (operations) => host(() => hostStub.batch(operations)),
    }),
    tools: Object.freeze({
      call: (name, input = {}) => host(() => hostStub.callTool(name, input)),
    }),
    fetch: (input, init) => host(() => hostStub.fetch(new Request(input, init))),
  });
}

function describeThrown(err) {
  if (err instanceof FlamingoError) return { name: err.name, message: err.message, error: err.body };
  if (err instanceof Error) {
    return { name: err.name, message: err.message, ...(err.stack ? { stack: err.stack } : {}) };
  }
  let message;
  try {
    message = typeof err === "string" ? err : (JSON.stringify(err) ?? String(err));
  } catch {
    message = String(err);
  }
  return { name: "Error", message };
}

function assertTool() {
  if (typeof tool !== "function") {
    throw new TypeError("A tool's module must export a default function: export default async (input, ctx) => { ... }");
  }
}

export default class ToolHarness extends WorkerEntrypoint {
  /** Loading the isolate already parsed the module and ran its top-level code. */
  check() {
    assertTool();
  }

  run(input, caller, hostStub) {
    const call = { logs: [], dropped: 0, ctx: contextFor(caller, hostStub) };
    return calls.run(call, async () => {
      try {
        assertTool();
        const value = await tool(input, call.ctx);
        // Results travel as JSON (MCP, HTTP and RPC callers alike).
        let json;
        try {
          json = value === undefined ? null : JSON.parse(JSON.stringify(value));
        } catch (err) {
          throw new TypeError(`A tool's result must be JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
        return { ok: true, value: json, logs: call.logs, droppedLogs: call.dropped };
      } catch (err) {
        return { ok: false, thrown: describeThrown(err), logs: call.logs, droppedLogs: call.dropped };
      }
    });
  }
}
