import { RpcTarget } from "cloudflare:workers";
import { FlamingoError, toFlamingoError, type CodeCaller, type CodeLogLine } from "@flamingo/protocol";
import type { BindingHost, CodeHost, CodeLogs, CodeModule, CodeOutcome, CodeRuntime, CodeThrown, OpenOutcome } from "@flamingo/core";
import HARNESS_SOURCE from "./harness.js?raw";

/** The compatibility date code isolates run at (the Worker's own). */
const CODE_COMPATIBILITY_DATE = "2026-12-04";

/** A binding's instance as the harness hands it over: its public face (a stub) and a control to end it. */
type HarnessOpen =
  | ({ ok: true; instance: Disposable; control: { close(): Promise<CodeLogs> } & Disposable } & Partial<Disposable>)
  | ({ ok: false; thrown: CodeThrown; logs: CodeLogLine[]; droppedLogs: number } & Partial<Disposable>);

/** The harness's entrypoint (see `harness.js`). */
interface CodeHarness {
  execute(bindings: string[], caller: CodeCaller, host: CodeHostTarget): Promise<CodeOutcome & Partial<Disposable>>;
  open(bindings: string[], caller: CodeCaller, host: BindingHostTarget): Promise<HarnessOpen>;
  inspect(): Promise<{ methods: string[] }>;
}

/**
 * Runs code in Dynamic Worker Loader isolates: the harness plus the user's module, with no
 * network (`globalOutbound: null`), no bindings, no importable `env`, and a CPU limit. Every
 * `code_execute` run, and every binding instance, gets a fresh isolate of its own: nothing of a
 * run outlives it, and console output belongs to the one run there is. Inspecting a binding
 * reuses an isolate per binding version within one database (`scope`), never across databases.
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
      return plain(await this.#harness(module, true).execute([...host.bindings], host.caller, new CodeHostTarget(host)));
    } catch (err) {
      throw sandboxFailure(err);
    }
  }

  async open(module: CodeModule, host: BindingHost): Promise<OpenOutcome> {
    let opened: HarnessOpen;
    try {
      opened = await this.#harness(module, true).open([...host.bindings], host.caller, new BindingHostTarget(host));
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

  async inspect(module: CodeModule): Promise<{ methods: string[] } | { thrown: CodeThrown }> {
    try {
      return { methods: plain(await this.#harness(module, false).inspect()).methods };
    } catch (err) {
      if (err instanceof FlamingoError) throw err;
      const error = err instanceof Error ? err : new Error(String(err));
      return { thrown: { name: error.name, message: error.message, ...(error.stack ? { stack: error.stack } : {}) } };
    }
  }

  /** The harness in an isolate for `module`: a fresh one (a run), or one reused by the module's key. */
  #harness(module: CodeModule, fresh: boolean): CodeHarness {
    if (!this.#loader) {
      throw new FlamingoError("INTERNAL_ERROR", "This Flamingo deployment cannot run code.", {
        retryable: false,
        hint: "The operator must give the Worker a Dynamic Worker Loader binding named LOADER.",
      });
    }
    const code = (): WorkerLoaderWorkerCode => ({
      compatibilityDate: CODE_COMPATIBILITY_DATE,
      compatibilityFlags: ["disallow_importable_env"],
      mainModule: "harness.js",
      modules: { "harness.js": HARNESS_SOURCE, "user.js": module.source },
      globalOutbound: null,
      // Enforced in production. Local workerd (cf dev, vitest) does not enforce it: code that
      // spins there blocks the whole process, so tests never exercise CPU limits.
      limits: { cpuMs: module.cpuMs },
    });
    const worker = fresh || !module.key ? this.#loader.load(code()) : this.#loader.get(`flamingo-code:${this.#scope}:${module.key}`, code);
    return worker.getEntrypoint() as unknown as CodeHarness;
  }
}

/**
 * The host object `code_execute` code's isolate calls: `env.NAME`, nothing else. One per run,
 * delegating to the runner's {@link CodeHost}. Failures cross as `FlamingoError`s (Workers RPC
 * carries their `code`, `details` and `hint`). Real private fields: RPC exposes an `RpcTarget`'s
 * prototype methods, nothing else, so agent code holds no way to the database but the bindings.
 */
export class CodeHostTarget extends RpcTarget {
  readonly #host: CodeHost;

  constructor(host: CodeHost) {
    super();
    this.#host = host;
  }

  /** Binding `name`'s instance for the run: its stub, duplicated, since every holder disposes its own. */
  binding(name: unknown) {
    return hostCall(async () => ((await this.#host.binding(String(name))) as { dup(): unknown }).dup());
  }
}

/** The host object a binding's isolate calls: also `this.env.DB.*` and `fetch`. */
export class BindingHostTarget extends CodeHostTarget {
  readonly #host: BindingHost;

  constructor(host: BindingHost) {
    super(host);
    this.#host = host;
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
