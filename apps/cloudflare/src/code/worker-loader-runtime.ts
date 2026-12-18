import { RpcTarget } from "cloudflare:workers";
import { FlamingoError, toFlamingoError, type CodeCaller, type CodeLogLine, type WatchEvent } from "@flamingo/protocol";
import {
  CODE_CPU_LIMIT_MS,
  type ApiGrantSnapshot,
  type BindingHost,
  type CodeHost,
  type CodeLogs,
  type CodeModule,
  type CodeOutcome,
  type CodeRuntime,
  type CodeThrown,
  type EnvHost,
  type InspectedModule,
  type OpenOutcome,
  type Watch,
} from "@flamingo/core";
import { COMPILER_VERSION, compilerModules, type CompileResult } from "@flamingo/code-compiler";
import HARNESS_SOURCE from "./harness.js?raw";

/** The compatibility date code isolates run at (the Worker's own). */
const CODE_COMPATIBILITY_DATE = "2026-12-04";

/** A binding's instance as the harness hands it over: its public face (a stub) and a control to end it. */
type HarnessOpen =
  | ({ ok: true; instance: Disposable; control: { close(): Promise<CodeLogs> } & Disposable } & Partial<Disposable>)
  | ({ ok: false; thrown: CodeThrown; logs: CodeLogLine[]; droppedLogs: number } & Partial<Disposable>);

/** The harness's entrypoint (see `harness.js`). */
interface CodeHarness {
  execute(bindings: string[], caller: CodeCaller, host: EnvHostTarget, db: unknown): Promise<CodeOutcome & Partial<Disposable>>;
  open(bindings: string[], caller: CodeCaller, host: BindingHostTarget): Promise<HarnessOpen>;
  inspect(): Promise<{ methods: string[] }>;
}

/** The compiler isolate's entrypoint (`@flamingo/code-compiler`'s `isolate.js`). */
interface Compiler {
  compile(source: string, options: { declarations: boolean }): Promise<CompileResult & Partial<Disposable>>;
}

/** How many compiled modules (stored bindings, by key) an isolate of the Worker keeps. */
const MAX_COMPILED_MODULES = 256;
const compiledByKey = new Map<string, Promise<CompileResult>>();

/**
 * Runs code in Dynamic Worker Loader isolates: the harness plus the user's module, with no
 * network (`globalOutbound: null`), no bindings, no importable `env`, and a CPU limit. Every
 * `code_execute` run, and every binding instance, gets a fresh isolate of its own: nothing of a
 * run outlives it, and console output belongs to the one run there is. Inspecting a binding
 * reuses an isolate per binding version within one database (`scope`), never across databases.
 *
 * Modules are TypeScript: a compiler isolate (oxc as wasm, `@flamingo/code-compiler`) turns each
 * into the JavaScript the harness loads. A stored binding's module (keyed) is compiled once per
 * key, its declarations included; `code_execute` code once per run, JavaScript only.
 *
 * A binding's instance crosses to code as a Workers RPC stub: code calls it, and the objects it
 * returns, directly, with promise pipelining; the Worker only passes the stub along.
 */
export class WorkerLoaderCodeRuntime implements CodeRuntime {
  readonly #loader: WorkerLoader | undefined;
  readonly #scope: string;

  constructor(loader: WorkerLoader | undefined, scope: string) {
    this.#loader = loader;
    this.#scope = scope;
  }

  async execute(module: CodeModule, host: CodeHost): Promise<CodeOutcome> {
    try {
      const compiled = await this.#compile(module);
      if (!compiled.ok) return { ok: false, thrown: syntaxErrors(compiled), logs: [], droppedLogs: 0 };
      return plain(await this.#harness(module, compiled.js, true).execute([...host.bindings], host.caller, new EnvHostTarget(host), host.db));
    } catch (err) {
      throw sandboxFailure(err);
    }
  }

  async open(module: CodeModule, host: BindingHost): Promise<OpenOutcome> {
    let opened: HarnessOpen;
    try {
      const compiled = await this.#compile(module);
      if (!compiled.ok) return { ok: false, thrown: syntaxErrors(compiled), logs: [], droppedLogs: 0 };
      opened = await this.#harness(module, compiled.js, true).open([...host.bindings], host.caller, new BindingHostTarget(host));
    } catch (err) {
      throw sandboxFailure(err);
    }
    if (!opened.ok) return plain(opened);
    const { instance, control } = opened;
    return {
      ok: true,
      binding: {
        instance,
        close: async () => {
          try {
            return plain(await control.close());
          } finally {
            instance[Symbol.dispose]();
            control[Symbol.dispose]();
            opened[Symbol.dispose]?.();
          }
        },
      },
    };
  }

  async inspect(module: CodeModule): Promise<InspectedModule | { thrown: CodeThrown }> {
    let compiled: CompileResult;
    try {
      compiled = await this.#compile(module, true);
    } catch (err) {
      throw sandboxFailure(err);
    }
    if (!compiled.ok) return { thrown: syntaxErrors(compiled) };
    try {
      const { methods } = plain(await this.#harness(module, compiled.js, false).inspect());
      return { methods, types: compiled.declarations ?? "", typeWarnings: compiled.warnings ?? [] };
    } catch (err) {
      if (err instanceof FlamingoError) throw err;
      const error = err instanceof Error ? err : new Error(String(err));
      return { thrown: { name: error.name, message: error.message, ...(error.stack ? { stack: error.stack } : {}) } };
    }
  }

  /**
   * `module` compiled: a stored binding's (keyed) once per key, declarations included, kept for
   * later runs; anything else (`code_execute` code) as JavaScript only, unless `declarations`.
   */
  #compile(module: CodeModule, declarations = false): Promise<CompileResult> {
    const compile = (withDeclarations: boolean) =>
      this.#compiler()
        .compile(module.source, { declarations: withDeclarations })
        .then((result) => plain(result));
    if (!module.key) return compile(declarations);
    const cached = compiledByKey.get(module.key);
    if (cached) {
      // Most recently used last: the first entry is the one to evict.
      compiledByKey.delete(module.key);
      compiledByKey.set(module.key, cached);
      return cached;
    }
    const compiling = compile(true);
    compiledByKey.set(module.key, compiling);
    // A failure to compile at all (not syntax errors, which are a result) is not kept.
    compiling.catch(() => compiledByKey.delete(module.key!));
    while (compiledByKey.size > MAX_COMPILED_MODULES) compiledByKey.delete(compiledByKey.keys().next().value!);
    return compiling;
  }

  /**
   * The compiler isolate (`@flamingo/code-compiler`: oxc, as wasm), which only parses what it is
   * given (it never runs it), so one isolate serves every database. Its wasm loads lazily, on the
   * isolate's first start.
   */
  #compiler(): Compiler {
    return this.#worker()
      .get(`flamingo-compiler:${COMPILER_VERSION}`, async () => ({
        compatibilityDate: CODE_COMPATIBILITY_DATE,
        ...(await compilerModules()),
        globalOutbound: null,
        limits: { cpuMs: CODE_CPU_LIMIT_MS },
      }))
      .getEntrypoint() as unknown as Compiler;
  }

  /** The harness in an isolate for `module` (compiled: `js`): a fresh one (a run), or one reused by the module's key. */
  #harness(module: CodeModule, js: string, fresh: boolean): CodeHarness {
    const code = (): WorkerLoaderWorkerCode => ({
      compatibilityDate: CODE_COMPATIBILITY_DATE,
      compatibilityFlags: ["disallow_importable_env"],
      mainModule: "harness.js",
      modules: { "harness.js": HARNESS_SOURCE, "user.js": js },
      globalOutbound: null,
      // Enforced in production. Local workerd (cf dev, vitest) does not enforce it: code that
      // spins there blocks the whole process, so tests never exercise CPU limits.
      limits: { cpuMs: module.cpuMs },
    });
    const loader = this.#worker();
    const worker = fresh || !module.key ? loader.load(code()) : loader.get(`flamingo-code:${this.#scope}:${module.key}`, code);
    return worker.getEntrypoint() as unknown as CodeHarness;
  }

  #worker(): WorkerLoader {
    if (!this.#loader) {
      throw new FlamingoError("INTERNAL_ERROR", "This Flamingo deployment cannot run code.", {
        retryable: false,
        hint: "The operator must give the Worker a Dynamic Worker Loader binding named LOADER.",
      });
    }
    return this.#loader;
  }
}

/** Syntax errors, as what the code threw. */
function syntaxErrors(compiled: { errors: string[] }): CodeThrown {
  return { name: "SyntaxError", message: `The module does not compile: ${compiled.errors.join("; ")}` };
}

/**
 * The host object `code_execute` code's isolate calls for `env.NAME`, nothing else (its `env.DB`
 * is the page's capability, passed alongside). One per run, delegating to the runner's
 * {@link EnvHost}. Failures cross as `FlamingoError`s (Workers RPC carries their `code`, `details`
 * and `hint`). Real private fields: RPC exposes an `RpcTarget`'s prototype methods, nothing else,
 * so agent code holds no way past Security Rules but the bindings.
 */
export class EnvHostTarget extends RpcTarget {
  readonly #host: EnvHost;

  constructor(host: EnvHost) {
    super();
    this.#host = host;
  }

  /** Binding `name`'s instance for the run: its stub, duplicated, since every holder disposes its own. */
  binding(name: unknown) {
    return hostCall(async () => ((await this.#host.binding(String(name))) as { dup(): unknown }).dup());
  }
}

/** The host object a binding's isolate calls: also `this.env.DB.*` and `fetch`. */
export class BindingHostTarget extends EnvHostTarget {
  readonly #host: BindingHost;
  /** The binding's watches still open, each holding the binding's callback. */
  readonly #watches = new Set<WatchTarget>();

  constructor(host: BindingHost) {
    super(host);
    this.#host = host;
  }

  /**
   * `this.env.DB.watch(query, onChange)`: changes go to the binding's `onChange` (a function in its
   * isolate), one at a time. A function received as an argument is released when this call
   * returns, so the watch keeps a copy of its own, until it is closed or the binding stops.
   */
  dbWatch(query: unknown, onChange: unknown) {
    return hostCall(async () => {
      if (typeof onChange !== "function") throw new FlamingoError("INVALID_QUERY", "env.DB.watch() takes a query and a function to call with each change.");
      const callback = (onChange as unknown as { dup(): ((event: WatchEvent) => Promise<unknown> & Partial<Disposable>) & Disposable }).dup();
      let watch: Watch;
      try {
        watch = await this.#host.db.watch(query, async (event) => {
          const called = callback(event);
          try {
            await called;
          } finally {
            called[Symbol.dispose]?.();
          }
        });
      } catch (err) {
        callback[Symbol.dispose]();
        throw err;
      }
      const target = new WatchTarget(watch, callback, () => this.#watches.delete(target));
      this.#watches.add(target);
      return target;
    });
  }

  /** The binding stopped (its harness let go of this host): its watches and their callbacks go too. */
  [Symbol.dispose](): void {
    for (const watch of [...this.#watches]) watch.close();
  }

  dbGet(path: unknown) {
    return hostCall(() => this.#host.db.get(path));
  }

  dbQuery(query: unknown) {
    return hostCall(() => this.#host.db.query(query));
  }

  dbCreate(collection: unknown, data: unknown, options?: unknown) {
    return hostCall(() => this.#host.db.create(collection, data, options));
  }

  dbUpdate(path: unknown, patch: unknown, options?: unknown) {
    return hostCall(() => this.#host.db.update(path, patch, options));
  }

  dbDelete(path: unknown, options?: unknown) {
    return hostCall(() => this.#host.db.delete(path, options));
  }

  dbBatch(operations: unknown) {
    return hostCall(() => this.#host.db.batch(operations));
  }

  fetch(request: Request) {
    return hostCall(() => this.#host.fetch(request));
  }

  apiGrants(apiId: string): Promise<ApiGrantSnapshot> {
    return hostCall(() =>
      this.#host.apiGrants
        ? this.#host.apiGrants(apiId)
        : Promise.resolve<ApiGrantSnapshot>({ state: "not_connection", resources: [], orgResources: [] }),
    );
  }
}

/** A binding's watch, as its isolate holds it (`close()`), with the callback it delivers to. */
class WatchTarget extends RpcTarget {
  readonly #watch: Watch;
  readonly #callback: Disposable;
  readonly #closed: () => void;
  #open = true;

  constructor(watch: Watch, callback: Disposable, closed: () => void) {
    super();
    this.#watch = watch;
    this.#callback = callback;
    this.#closed = closed;
  }

  close(): void {
    if (!this.#open) return;
    this.#open = false;
    this.#closed();
    this.#watch.close();
    this.#callback[Symbol.dispose]();
  }
}

/** Run a host call for a code isolate: any failure leaves as a `FlamingoError`. */
async function hostCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw toFlamingoError(err);
  }
}

/** A Workers RPC result as plain data, the result itself disposed. */
function plain<T>(result: T & Partial<Disposable>): T {
  try {
    return structuredClone(result);
  } finally {
    result[Symbol.dispose]?.();
  }
}

/** The isolate itself failed (not the code, whose throws come back as an outcome). */
function sandboxFailure(err: unknown): FlamingoError {
  if (err instanceof FlamingoError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/cpu/i.test(message) && /(limit|exceeded)/i.test(message)) {
    return new FlamingoError("CODE_TIMEOUT", `The code used up its CPU time: ${message}`, { details: { reason: "cpu" } });
  }
  return new FlamingoError("CODE_ERROR", `The code could not run: ${message}`, { details: { reason: "sandbox" } });
}
