import { RpcTarget } from "cloudflare:workers";
import { FlamingoError } from "@flamingo/protocol";
import type { ToolCaller, ToolHost, ToolModule, ToolOutcome, ToolRuntime, ToolThrown } from "@flamingo/core";
import { rpcGuard } from "../rpc-errors.ts";
import HARNESS_SOURCE from "./harness.js?raw";

/** The compatibility date tool isolates run at (the Worker's own). */
const TOOL_COMPATIBILITY_DATE = "2026-12-04";

/** The harness's entrypoint (see `harness.js`). */
interface ToolHarness {
  check(): Promise<void>;
  run(input: unknown, caller: ToolCaller, host: ToolHostTarget): Promise<ToolOutcome>;
}

/**
 * Runs tools in Dynamic Worker Loader isolates: the harness plus the tool's module, with no
 * network (`globalOutbound: null`), no bindings, no importable `env`, and a CPU limit. Isolates
 * are reused per tool version within one database (`scope`), never across databases, so module
 * state never leaks between tenants.
 */
export class WorkerLoaderToolRuntime implements ToolRuntime {
  readonly #loader: WorkerLoader | undefined;
  readonly #scope: string;

  constructor(loader: WorkerLoader | undefined, scope: string) {
    this.#loader = loader;
    this.#scope = scope;
  }

  async run(module: ToolModule, input: unknown, caller: ToolCaller, host: ToolHost): Promise<ToolOutcome> {
    const harness = this.#harness(module);
    try {
      return await harness.run(input, caller, new ToolHostTarget(host));
    } catch (err) {
      throw sandboxFailure(err);
    }
  }

  async check(module: ToolModule): Promise<ToolThrown | null> {
    try {
      await this.#harness(module).check();
      return null;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      return { name: error.name, message: error.message, ...(error.stack ? { stack: error.stack } : {}) };
    }
  }

  #harness(module: ToolModule): ToolHarness {
    if (!this.#loader) {
      throw new FlamingoError("INTERNAL_ERROR", "This Flamingo deployment cannot run database tools.", {
        retryable: false,
        hint: "The operator must give the Worker a Dynamic Worker Loader binding named LOADER.",
      });
    }
    const code = (): WorkerLoaderWorkerCode => ({
      compatibilityDate: TOOL_COMPATIBILITY_DATE,
      compatibilityFlags: ["nodejs_als", "disallow_importable_env"],
      mainModule: "harness.js",
      modules: { "harness.js": HARNESS_SOURCE, "tool.js": module.source },
      globalOutbound: null,
      // Enforced in production. Local workerd (cf dev, vitest) does not enforce it: a tool that
      // spins there blocks the whole process, so tests never exercise CPU limits.
      limits: { cpuMs: module.limits.cpuMs },
    });
    const worker = module.key ? this.#loader.get(`flamingo-tool:${this.#scope}:${module.key}`, code) : this.#loader.load(code());
    return worker.getEntrypoint() as unknown as ToolHarness;
  }
}

/**
 * The host object a tool's isolate calls (`ctx.db.*`, `ctx.tools.call`, `ctx.fetch`): one per
 * call, delegating to the runner's {@link ToolHost}. Failures cross as canonical envelopes.
 * Real private fields: RPC exposes an `RpcTarget`'s prototype methods, nothing else.
 */
export class ToolHostTarget extends RpcTarget {
  readonly #host: ToolHost;

  constructor(host: ToolHost) {
    super();
    this.#host = host;
  }

  get(path: string) {
    return rpcGuard(() => this.#host.get(path));
  }

  query(request: unknown) {
    return rpcGuard(() => this.#host.query(request));
  }

  create(collection: string, data: unknown, options?: unknown) {
    return rpcGuard(() => this.#host.create(collection, data, options));
  }

  update(path: string, patch: unknown, options?: unknown) {
    return rpcGuard(() => this.#host.update(path, patch, options));
  }

  delete(path: string, options?: unknown) {
    return rpcGuard(() => this.#host.delete(path, options));
  }

  batch(operations: unknown) {
    return rpcGuard(() => this.#host.batch(operations));
  }

  callTool(name: string, input: unknown) {
    return rpcGuard(() => this.#host.callTool(name, input));
  }

  fetch(request: Request) {
    return rpcGuard(() => this.#host.fetch(request));
  }
}

/** The isolate itself failed (not the tool's code, whose throws come back as an outcome). */
function sandboxFailure(err: unknown): FlamingoError {
  if (err instanceof FlamingoError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/cpu/i.test(message) && /(limit|exceeded)/i.test(message)) {
    return new FlamingoError("TOOL_TIMEOUT", `The tool used up its CPU time: ${message}`, { details: { reason: "cpu" } });
  }
  return new FlamingoError("TOOL_ERROR", `The tool could not run: ${message}`, { details: { reason: "sandbox" } });
}
