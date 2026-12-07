// The main module of every code isolate (loaded as text into the Dynamic Worker Loader, next to
// the user's module, `user.js`). Each isolate serves one run: a run of `code_execute` code (a
// default-exported function of `env`), or one instance of a stored binding (a default-exported
// class whose methods are its API) for one run. It builds `env` from the host object the Worker
// passes, captures the console, and reports what the code returned or threw. The isolate has no
// network and no bindings: everything goes through the host. `code_execute` code's env holds only
// `CALLER` and the stored bindings; a binding's also holds `DB`, and only bindings fetch.
//
// `env.NAME` is a binding's live instance, a Workers RPC stub: code calls its methods directly,
// and whatever objects those return (`RpcTarget`s, functions) stay live, passed by reference, so
// `env.Tasks.get(id).close()` pipelines into one round trip.
import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
// A namespace import: a module without a default export still loads, so the harness can say what is wrong.
import * as userModule from "./user.js";

const exported = userModule.default;
const MAX_LOG_LINES = 100;
const MAX_LOG_LINE_LENGTH = 4000;

/** This isolate's run: its console output, its host, and whether it is a binding. */
const run = { logs: [], dropped: 0, host: null, binding: false, open: false, instances: [] };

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
    if (!run.open) return;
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
  if (!run.open) return Promise.reject(new Error("fetch() only works while code runs."));
  if (!run.binding) {
    return Promise.reject(new Error("code_execute code has no network: call a stored binding (env.NAME) that reaches the outside API."));
  }
  return run.host.fetch(new Request(input, init));
};

/**
 * `env`: `CALLER`, each stored binding's instance (started by the host on first use), and for a
 * binding `DB`. Host failures arrive as errors named `FlamingoError` with `code`, `details` and `hint`.
 */
function envFor(bindings, caller, host, withDatabase) {
  const env = { CALLER: Object.freeze(caller) };
  if (withDatabase) {
    env.DB = Object.freeze({
      get: (path) => host.dbGet(path),
      query: (query) => host.dbQuery(query),
      create: (collection, data, options) => host.dbCreate(collection, data, options),
      update: (path, patch, options) => host.dbUpdate(path, patch, options),
      delete: (path, options) => host.dbDelete(path, options),
      batch: (operations) => host.dbBatch(operations),
    });
  }
  for (const name of bindings) {
    let instance;
    Object.defineProperty(env, name, {
      enumerable: true,
      get: () => {
        if (!instance) {
          instance = host.binding(name);
          run.instances.push(instance);
        }
        return instance;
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
  for (let proto = cls.prototype; proto && proto !== Object.prototype && proto !== RpcTarget.prototype; proto = Object.getPrototypeOf(proto)) {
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

/**
 * What code reaches of a binding's instance: its class's public methods, nothing else (not
 * `this.env`), each working only while the run does.
 */
function publicFace(instance, methods) {
  class Binding extends RpcTarget {}
  for (const method of methods) {
    Object.defineProperty(Binding.prototype, method, {
      value(...args) {
        if (!run.open) throw new Error("This run already finished: its env no longer works.");
        return instance[method](...args);
      },
    });
  }
  return new Binding();
}

function isFlamingoError(err) {
  return err instanceof Error && err.name === "FlamingoError" && typeof err.code === "string";
}

function describeThrown(err) {
  if (isFlamingoError(err)) {
    const error = { code: err.code, message: err.message, details: err.details ?? {}, hint: err.hint ?? "" };
    if (typeof err.retryable === "boolean") error.retryable = err.retryable;
    return { name: err.name, message: err.message, error };
  }
  if (err instanceof Error) return { name: err.name, message: err.message, ...(err.stack ? { stack: err.stack } : {}) };
  let message;
  try {
    message = typeof err === "string" ? err : (JSON.stringify(err) ?? String(err));
  } catch {
    message = String(err);
  }
  return { name: "Error", message };
}

/** Let go of the binding instances this run used: holding them would keep their isolates' work open. */
async function release() {
  run.open = false;
  await Promise.all(run.instances.splice(0).map((instance) => instance.then((stub) => stub[Symbol.dispose](), () => {})));
}

/** Start this isolate's run. */
function begin(host, binding) {
  if (run.host) throw new Error("A code isolate serves one run.");
  Object.assign(run, { host, binding, open: true });
}

function output() {
  return { logs: run.logs, droppedLogs: run.dropped };
}

/** Ends a binding's run: its methods stop working; returns its console output. */
class Control extends RpcTarget {
  async close() {
    await release();
    run.host[Symbol.dispose]();
    return output();
  }
}

export default class CodeHarness extends WorkerEntrypoint {
  /** `code_execute`: call the module's default export with `env`; its result as JSON. */
  async execute(bindings, caller, host) {
    begin(host, false);
    try {
      if (typeof exported !== "function" || isClass(exported)) {
        throw new TypeError("code_execute code must export a function as its default export: export default async function (env) { ... }");
      }
      const value = await exported(envFor(bindings, caller, host, false));
      let json;
      try {
        json = value === undefined ? null : JSON.parse(JSON.stringify(value));
      } catch (err) {
        throw new TypeError(`The result must be JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { ok: true, value: json, ...output() };
    } catch (err) {
      return { ok: false, thrown: describeThrown(err), ...output() };
    } finally {
      await release();
    }
  }

  /**
   * A stored binding: construct its class with `env` (also its `this.env`); its public face, and a
   * control to end it. The instance outlives this call, so it keeps its own copy of the host (a
   * stub received as an argument is disposed when the call returns).
   */
  open(bindings, caller, received) {
    const host = received.dup();
    begin(host, true);
    try {
      const { cls, methods } = bindingClass();
      const env = envFor(bindings, caller, host, true);
      const instance = new cls(env);
      if (instance.env === undefined) instance.env = env;
      return { ok: true, instance: publicFace(instance, methods), control: new Control() };
    } catch (err) {
      run.open = false;
      return { ok: false, thrown: describeThrown(err), ...output() };
    }
  }

  /** Loading the isolate already parsed the module and ran its top-level code. */
  inspect() {
    return { methods: bindingClass().methods };
  }
}
