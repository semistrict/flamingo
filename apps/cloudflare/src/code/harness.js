// The main module of every code isolate (loaded as text into the Dynamic Worker Loader, next to
// the user's module, `user.js`): `code_execute` code (a default-exported function of `env`) or a
// stored binding (a default-exported class whose methods are its API). It builds `env` from the
// host object the Worker passes each run, keeps each run's console output apart (one isolate
// serves concurrent runs), and reports what the code returned or threw. The isolate has no
// network and no bindings: everything goes through the host. `code_execute` code's env holds only
// `CALLER` and a proxy per stored binding; a binding's also holds `DB`, and only bindings fetch.
import { WorkerEntrypoint } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
// A namespace import: a module without a default export still loads, so the harness can say what is wrong.
import * as userModule from "./user.js";

const exported = userModule.default;
const MAX_LOG_LINES = 100;
const MAX_LOG_LINE_LENGTH = 4000;

/** The run in progress: its console output and its host. */
const runs = new AsyncLocalStorage();

/** A Flamingo error from the host (`err.code`, `err.details`, `err.hint`), as code sees it. */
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

/** Errors from the host carry their canonical envelope as their message: give the code a FlamingoError. */
async function viaHost(fn) {
  try {
    return await fn();
  } catch (err) {
    const text = err instanceof Error ? err.message.trim() : "";
    if (text.startsWith("{")) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && parsed.error && typeof parsed.error.code === "string") throw new FlamingoError(parsed.error);
      } catch (inner) {
        if (inner instanceof FlamingoError) throw inner;
      }
    }
    throw err;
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
    const run = runs.getStore();
    if (!run) return;
    if (run.logs.length >= MAX_LOG_LINES) {
      run.dropped += 1;
      return;
    }
    run.logs.push({ level, message: format(args).slice(0, MAX_LOG_LINE_LENGTH) });
  };
}

// No network of its own: in a binding, `fetch()` calls the outside APIs installed in flamingo:apis
// through the host; `code_execute` code reaches them only through bindings.
globalThis.fetch = (input, init) => {
  const run = runs.getStore();
  if (!run) return Promise.reject(new Error("fetch() only works while code runs."));
  if (!run.binding) {
    return Promise.reject(new Error("code_execute code has no network: call a stored binding (env.NAME) that reaches the outside API."));
  }
  return viaHost(() => run.host.fetch(new Request(input, init)));
};

/**
 * `env`: `CALLER`, one object per stored binding whose methods call it through the host, and for
 * a binding (`withDatabase`) `DB`.
 */
function envFor(bindings, caller, host, withDatabase) {
  const env = { CALLER: Object.freeze(caller) };
  if (withDatabase) {
    env.DB = Object.freeze({
      get: (path) => viaHost(() => host.dbGet(path)),
      query: (query) => viaHost(() => host.dbQuery(query)),
      create: (collection, data, options) => viaHost(() => host.dbCreate(collection, data, options)),
      update: (path, patch, options) => viaHost(() => host.dbUpdate(path, patch, options)),
      delete: (path, options) => viaHost(() => host.dbDelete(path, options)),
      batch: (operations) => viaHost(() => host.dbBatch(operations)),
    });
  }
  for (const name of bindings) {
    env[name] = new Proxy(Object.freeze({}), {
      get(_target, method) {
        // Not a thenable, and no symbol-keyed methods.
        if (typeof method !== "string" || method === "then") return undefined;
        return (...args) => viaHost(() => host.callBinding(name, method, args));
      },
    });
  }
  return Object.freeze(env);
}

function isClass(value) {
  return typeof value === "function" && /^class[\s{]/.test(Function.prototype.toString.call(value));
}

/** A binding class's methods: its prototype chain's functions, minus `constructor` and `_private` ones. */
function methodsOf(cls) {
  const methods = new Set();
  for (let proto = cls.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (name !== "constructor" && !name.startsWith("_") && typeof descriptor?.value === "function") methods.add(name);
    }
  }
  return [...methods].sort();
}

function bindingClass() {
  if (!isClass(exported)) {
    throw new TypeError("A binding's module must export a class as its default export: export default class { async method(...) { ... } }");
  }
  const methods = methodsOf(exported);
  if (methods.length === 0) throw new TypeError("A binding's class must have at least one method.");
  return { cls: exported, methods };
}

function describeThrown(err) {
  if (err instanceof FlamingoError) return { name: err.name, message: err.message, error: err.body };
  if (err instanceof Error) return { name: err.name, message: err.message, ...(err.stack ? { stack: err.stack } : {}) };
  let message;
  try {
    message = typeof err === "string" ? err : (JSON.stringify(err) ?? String(err));
  } catch {
    message = String(err);
  }
  return { name: "Error", message };
}

/** Run `body` as one run (of a binding, or of `code_execute` code): its console output kept apart, its result as JSON. */
function asRun(host, binding, body) {
  const run = { logs: [], dropped: 0, host, binding };
  return runs.run(run, async () => {
    try {
      const value = await body();
      let json;
      try {
        json = value === undefined ? null : JSON.parse(JSON.stringify(value));
      } catch (err) {
        throw new TypeError(`The result must be JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { ok: true, value: json, logs: run.logs, droppedLogs: run.dropped };
    } catch (err) {
      return { ok: false, thrown: describeThrown(err), logs: run.logs, droppedLogs: run.dropped };
    }
  });
}

export default class CodeHarness extends WorkerEntrypoint {
  /** `code_execute`: call the module's default export with `env`. */
  execute(bindings, caller, host) {
    return asRun(host, false, async () => {
      if (typeof exported !== "function" || isClass(exported)) {
        throw new TypeError("code_execute code must export a function as its default export: export default async function (env) { ... }");
      }
      return exported(envFor(bindings, caller, host, false));
    });
  }

  /** A stored binding: call `method` of a fresh instance whose `this.env` is `env`. */
  invoke(method, args, bindings, caller, host) {
    return asRun(host, true, async () => {
      const { cls, methods } = bindingClass();
      if (!methods.includes(method)) throw new TypeError(`The binding has no method '${method}' (it has ${methods.join(", ")}).`);
      const env = envFor(bindings, caller, host, true);
      const instance = new cls(env);
      if (instance.env === undefined) instance.env = env;
      return instance[method](...args);
    });
  }

  /** Loading the isolate already parsed the module and ran its top-level code. */
  inspect() {
    return { methods: bindingClass().methods };
  }
}
