import { RpcTarget } from "cloudflare:workers";
import { FlamingoError, type CodeCaller } from "@flamingo/protocol";
import type { BindingHost, CodeHost, CodeModule, CodeOutcome, CodeRuntime, CodeThrown } from "@flamingo/core";
import { rpcGuard } from "../rpc-errors.ts";
import HARNESS_SOURCE from "./harness.js?raw";

/** The compatibility date code isolates run at (the Worker's own). */
const CODE_COMPATIBILITY_DATE = "2026-12-04";

/** The harness's entrypoint (see `harness.js`). */
interface CodeHarness {
  execute(bindings: string[], caller: CodeCaller, host: CodeHostTarget): Promise<CodeOutcome>;
  invoke(method: string, args: unknown[], bindings: string[], caller: CodeCaller, host: BindingHostTarget): Promise<CodeOutcome>;
  inspect(): Promise<{ methods: string[] }>;
}

/**
 * Runs code in Dynamic Worker Loader isolates: the harness plus the user's module, with no
 * network (`globalOutbound: null`), no bindings, no importable `env`, and a CPU limit.
 * `code_execute` code gets a fresh isolate every run; a stored binding's isolate is reused per
 * binding version within one database (`scope`), never across databases, so module state never
 * leaks between tenants.
 */
export class WorkerLoaderCodeRuntime implements CodeRuntime {
  readonly #loader: WorkerLoader | undefined;
  readonly #scope: string;

  constructor(loader: WorkerLoader | undefined, scope: string) {
    this.#loader = loader;
    this.#scope = scope;
  }

  async execute(module: CodeModule, host: CodeHost): Promise<CodeOutcome> {
    const harness = this.#harness(module);
    try {
      return await harness.execute([...host.bindings], host.caller, new CodeHostTarget(host));
    } catch (err) {
      throw sandboxFailure(err);
    }
  }

  async invoke(module: CodeModule, method: string, args: unknown[], host: BindingHost): Promise<CodeOutcome> {
    const harness = this.#harness(module);
    try {
      return await harness.invoke(method, args, [...host.bindings], host.caller, new BindingHostTarget(host));
    } catch (err) {
      throw sandboxFailure(err);
    }
  }

  async inspect(module: CodeModule): Promise<{ methods: string[] } | { thrown: CodeThrown }> {
    try {
      return { methods: (await this.#harness(module).inspect()).methods };
    } catch (err) {
      if (err instanceof FlamingoError) throw err;
      const error = err instanceof Error ? err : new Error(String(err));
      return { thrown: { name: error.name, message: error.message, ...(error.stack ? { stack: error.stack } : {}) } };
    }
  }

  #harness(module: CodeModule): CodeHarness {
    if (!this.#loader) {
      throw new FlamingoError("INTERNAL_ERROR", "This Flamingo deployment cannot run code.", {
        retryable: false,
        hint: "The operator must give the Worker a Dynamic Worker Loader binding named LOADER.",
      });
    }
    const code = (): WorkerLoaderWorkerCode => ({
      compatibilityDate: CODE_COMPATIBILITY_DATE,
      compatibilityFlags: ["nodejs_als", "disallow_importable_env"],
      mainModule: "harness.js",
      modules: { "harness.js": HARNESS_SOURCE, "user.js": module.source },
      globalOutbound: null,
      // Enforced in production. Local workerd (cf dev, vitest) does not enforce it: code that
      // spins there blocks the whole process, so tests never exercise CPU limits.
      limits: { cpuMs: module.cpuMs },
    });
    const worker = module.key ? this.#loader.get(`flamingo-code:${this.#scope}:${module.key}`, code) : this.#loader.load(code());
    return worker.getEntrypoint() as unknown as CodeHarness;
  }
}

/**
 * The host object `code_execute` code's isolate calls: `env.NAME.method()`, nothing else. One per
 * run, delegating to the runner's {@link CodeHost}. Failures cross as canonical envelopes. Real
 * private fields: RPC exposes an `RpcTarget`'s prototype methods, nothing else, so agent code
 * holds no way to the database but the bindings.
 */
export class CodeHostTarget extends RpcTarget {
  readonly #host: CodeHost;

  constructor(host: CodeHost) {
    super();
    this.#host = host;
  }

  callBinding(name: string, method: string, args: unknown[]) {
    return rpcGuard(() => this.#host.callBinding(name, method, args));
  }
}

/** The host object a stored binding's isolate calls: also `this.env.DB.*` and `fetch`. */
export class BindingHostTarget extends CodeHostTarget {
  readonly #host: BindingHost;

  constructor(host: BindingHost) {
    super(host);
    this.#host = host;
  }

  dbGet(path: unknown) {
    return rpcGuard(() => this.#host.db.get(path));
  }

  dbQuery(query: unknown) {
    return rpcGuard(() => this.#host.db.query(query));
  }

  dbCreate(collection: unknown, data: unknown, options?: unknown) {
    return rpcGuard(() => this.#host.db.create(collection, data, options));
  }

  dbUpdate(path: unknown, patch: unknown, options?: unknown) {
    return rpcGuard(() => this.#host.db.update(path, patch, options));
  }

  dbDelete(path: unknown, options?: unknown) {
    return rpcGuard(() => this.#host.db.delete(path, options));
  }

  dbBatch(operations: unknown) {
    return rpcGuard(() => this.#host.db.batch(operations));
  }

  fetch(request: Request) {
    return rpcGuard(() => this.#host.fetch(request));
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
