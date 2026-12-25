// The main module of every code isolate (loaded as text into the Dynamic Worker Loader, next to
// the user's module, `user.js`). Each isolate serves one run: a run of `code_execute` code (a
// default-exported function of `env`), or one instance of a stored binding (a default-exported
// class whose methods are its API) for one run. It builds `env` from the host object the Worker
// passes, captures the console, and reports what the code returned or threw. The isolate has no
// network and no bindings: everything goes through the host. Both envs hold `CALLER`, `DB` and the
// stored bindings. `code_execute` code's `DB` is a page's database capability, as the caller with
// Security Rules enforced; a binding's is the host's, with no rules. Only bindings fetch.
//
// `env.NAME` is a binding's live instance, a Workers RPC stub: code calls its methods directly,
// and whatever objects those return (`RpcTarget`s, functions) stay live, passed by reference, so
// `env.TASKS.get(id).close()` pipelines into one round trip. The run owns every stub it hands
// code, and disposes them all when it ends (see `own`).
import { RpcPromise, RpcProperty, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
// A namespace import: a module without a default export still loads, so the harness can say what is wrong.
import * as userModule from "./user.js";
import { transact } from "./transaction.js";

const exported = userModule.default;
const MAX_LOG_LINES = 100;
const MAX_LOG_LINE_LENGTH = 4000;

/** This isolate's run: its console output, its host, whether it is a binding, and the stubs it owns. */
const run = { logs: [], dropped: 0, host: null, binding: false, open: false, owned: new Set() };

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

/*
 * Workers RPC leaves disposing to the caller: whoever receives a stub (or a promise of one) owns
 * it, and a stub nobody disposes keeps the isolate behind it working, long after the run. Code
 * should not have to manage that, so the run is the owner. Code gets each stub through a face, a
 * proxy that behaves like it (calls, pipelined calls, properties, `await`, `dup()`), and whatever
 * new stubs and promises code makes through faces go to the run, which disposes them when it ends.
 * Disposing a promise disposes its result, stubs inside it included, so the promises are enough.
 *
 * Two more rules make long-lived instances (a page's binding lives as long as the page) safe:
 * - A call's promise that settles to plain data has nothing left to keep: the run lets go of it
 *   then, rather than holding every call made all day (`ownCall`).
 * - Stubs a binding's method receives (a caller's callback, objects passed back) would be
 *   released when the call returns: the run takes copies, so the binding may keep them (`adopt`).
 *   So it is for the methods of the objects a binding returns, which callers get lent (`lend`).
 */

/** Each face's stub, to pass the stub itself back over RPC (a proxy does not serialize). */
const stubOfFace = new WeakMap();

function isRpc(value) {
  return value instanceof RpcStub || value instanceof RpcPromise || value instanceof RpcProperty;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Take `stub` (or promise) for the run, which disposes it at the end; code gets its face. */
function own(stub) {
  run.owned.add(stub);
  return face(stub);
}

/** Take a call's promise for the run until it settles to plain data (or fails); code gets its face. */
function ownCall(promise) {
  run.owned.add(promise);
  const letGo = () => {
    if (run.owned.delete(promise)) {
      try {
        promise[Symbol.dispose]();
      } catch {
        // Nothing left to let go of.
      }
    }
  };
  promise.then((value) => {
    if (!holdsRpc(value)) letGo();
  }, letGo);
  return face(promise);
}

/** Whether `value` holds a stub (in arrays and plain objects): what a settled promise keeps alive. */
function holdsRpc(value, seen = new Set()) {
  if (isRpc(value)) return true;
  if (!Array.isArray(value) && !isPlainObject(value)) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some((item) => holdsRpc(item, seen));
}

/** Arguments a binding's method received: a copy of each stub in them, for the run (see above). */
function adopt(value, copies = new Map()) {
  if (value instanceof RpcStub) return own(value.dup());
  return copyTree(value, copies, adopt);
}

/** What code sees of `stub` (a stub, a promise, or a property: the stub it came from owns that). */
function face(stub) {
  const then = (onResolved, onRejected) =>
    stub
      .then(faces, (err) => {
        throw fromWire(err);
      })
      .then(onResolved, onRejected);
  const proxy = new Proxy(stub, {
    apply: (target, _self, args) => ownCall(Reflect.apply(target, undefined, stubs(args))),
    get: (target, prop) => {
      if (prop === "dup") return () => own(target.dup());
      if (prop === Symbol.dispose) return () => target[Symbol.dispose]();
      if (target instanceof RpcStub) {
        // A stub is not a promise: `await` gives the stub itself.
        if (prop === "then") return undefined;
      } else if (prop === "then") {
        return then;
      } else if (prop === "catch") {
        return (onRejected) => then(undefined, onRejected);
      } else if (prop === "finally") {
        return (onFinally) => then(
          (value) => (onFinally?.(), value),
          (err) => {
            onFinally?.();
            throw err;
          },
        );
      }
      const value = Reflect.get(target, prop);
      return isRpc(value) ? face(value) : value;
    },
  });
  stubOfFace.set(proxy, stub);
  return proxy;
}

/** A result for code: every stub in it (in arrays and plain objects) behind its face. */
function faces(value, copies = new Map()) {
  if (isRpc(value)) return face(value);
  return copyTree(value, copies, faces);
}

/** Arguments for a call: every face in them back to its stub. */
function stubs(value, copies = new Map()) {
  const stub = stubOfFace.get(value);
  if (stub) return stub;
  return copyTree(value, copies, stubs);
}

/** What stands in for each object a binding returned, and the class of the stand-ins of each class. */
const lentTargets = new WeakMap();
const lentClasses = new WeakMap();

/**
 * A result of a binding's method, for its caller: faces back to their stubs, and each object with
 * methods (`RpcTarget`) or function of the binding's own behind a stand-in, whose calls keep what
 * they receive as the binding's own methods do.
 */
function lend(value, copies = new Map()) {
  const stub = stubOfFace.get(value);
  if (stub) return stub;
  if (isRpc(value)) return value;
  const isFunction = typeof value === "function";
  if (!isFunction && !(value instanceof RpcTarget)) return copyTree(value, copies, lend);
  let lent = lentTargets.get(value);
  if (!lent) {
    lent = isFunction ? async (...args) => lend(await value(...adopt(args))) : new (lentClass(Object.getPrototypeOf(value)))(value);
    lentTargets.set(value, lent);
    // Handed back by a caller, or returned again, it is itself.
    lentTargets.set(lent, lent);
  }
  return lent;
}

/** A class of stand-ins with the members RPC reaches of an object: its prototypes' methods and getters. */
function lentClass(proto) {
  let Lent = lentClasses.get(proto);
  if (Lent) return Lent;
  Lent = class extends RpcTarget {
    #target;
    constructor(target) {
      super();
      this.#target = target;
    }
    static targetOf(lent) {
      return lent.#target;
    }
  };
  const { targetOf } = Lent;
  delete Lent.targetOf;
  for (let from = proto; from && from !== RpcTarget.prototype && from !== Object.prototype; from = Object.getPrototypeOf(from)) {
    for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(from))) {
      if (name === "constructor" || Object.hasOwn(Lent.prototype, name)) continue;
      if (typeof descriptor.value === "function") {
        Object.defineProperty(Lent.prototype, name, {
          async value(...args) {
            return lend(await targetOf(this)[name](...adopt(args)));
          },
        });
      } else if (descriptor.get) {
        Object.defineProperty(Lent.prototype, name, {
          get() {
            const value = targetOf(this)[name];
            return typeof value?.then === "function" && !isRpc(value) ? value.then((settled) => lend(settled)) : lend(value);
          },
        });
      }
    }
  }
  if (typeof proto[Symbol.dispose] === "function") {
    Object.defineProperty(Lent.prototype, Symbol.dispose, {
      value() {
        targetOf(this)[Symbol.dispose]();
      },
    });
  }
  lentClasses.set(proto, Lent);
  return Lent;
}

/** `value` with `map` applied inside its arrays and plain objects (copies; anything else as is). */
function copyTree(value, copies, map) {
  if (!Array.isArray(value) && !isPlainObject(value)) return value;
  if (copies.has(value)) return copies.get(value);
  const copy = Array.isArray(value) ? [] : {};
  copies.set(value, copy);
  for (const [key, item] of Object.entries(value)) copy[key] = map(item, copies);
  return copy;
}

/**
 * A failure from the host or `env.DB`, as code sees it: an error named `FlamingoError` with `code`,
 * `details` and `hint`. Flamingo's capabilities (`env.DB` of code) send theirs as a canonical
 * envelope in the message, which this unpacks; the host's arrive that way already.
 */
function fromWire(err) {
  if (!(err instanceof Error) || isFlamingoError(err)) return err;
  let envelope;
  try {
    envelope = JSON.parse(err.message)?.error;
  } catch {
    return err;
  }
  if (!envelope || typeof envelope.code !== "string" || typeof envelope.message !== "string") return err;
  const error = new Error(envelope.message);
  error.name = "FlamingoError";
  Object.assign(error, { code: envelope.code, details: envelope.details ?? {}, hint: envelope.hint ?? "" });
  if (typeof envelope.retryable === "boolean") error.retryable = envelope.retryable;
  return error;
}

/** A binding's `this.env.DB`: the host's database, with no Security Rules. */
function bindingDatabase(host) {
  return Object.freeze({
    get: (path) => host.dbGet(path),
    query: (query) => host.dbQuery(query),
    create: (collection, data, options) => host.dbCreate(collection, data, options),
    update: (path, patch, options) => host.dbUpdate(path, patch, options),
    delete: (path, options) => host.dbDelete(path, options),
    batch: (operations) => host.dbBatch(operations),
    transaction: (attempt) => transact(host, attempt),
    watch: (query, onChange) => own(host.dbWatch(query, onChange)),
  });
}

/**
 * `env`: `CALLER`, `DB`, and each stored binding's instance (started by the host on first use).
 * Failures arrive as errors named `FlamingoError` with `code`, `details` and `hint`.
 */
function envFor(bindings, caller, host, db) {
  const env = { CALLER: Object.freeze(caller), DB: db };
  for (const name of bindings) {
    let instance;
    Object.defineProperty(env, name, {
      enumerable: true,
      get: () => (instance ??= own(host.binding(name))),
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
 * `this.env`), each working only while the run does. What a method returns from another binding
 * leaves as that binding's own stub.
 */
function publicFace(instance, methods) {
  class Binding extends RpcTarget {}
  for (const method of methods) {
    Object.defineProperty(Binding.prototype, method, {
      async value(...args) {
        if (!run.open) throw new Error("This run already finished: its env no longer works.");
        return lend(await instance[method](...adopt(args)));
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

/** End the run: dispose every stub and promise it owns, newest first. */
function release() {
  run.open = false;
  const owned = [...run.owned].reverse();
  run.owned.clear();
  for (const stub of owned) {
    try {
      stub[Symbol.dispose]();
    } catch {
      // Already disposed (by code), or broken: nothing left to let go of.
    }
  }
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
  close() {
    release();
    run.host[Symbol.dispose]();
    return output();
  }
}

export default class CodeHarness extends WorkerEntrypoint {
  /**
   * `code_execute`: call the module's default export with `env`; its result as JSON. `db` is the
   * page's database capability, as the caller (its stub lasts as long as this call: the run).
   */
  async execute(bindings, caller, host, db) {
    begin(host, false);
    try {
      if (typeof exported !== "function" || isClass(exported)) {
        throw new TypeError("code_execute code must export a function as its default export: export default async function (env) { ... }");
      }
      const value = await exported(envFor(bindings, caller, host, face(db)));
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
      release();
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
      const env = envFor(bindings, caller, host, bindingDatabase(host));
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
