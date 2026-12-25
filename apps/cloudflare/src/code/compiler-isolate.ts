import { COMPILER_VERSION, compilerModules, type CompilerEntrypoint } from "@flamingo/code-compiler";
import { CODE_CPU_LIMIT_MS } from "@flamingo/core";
import { CODE_COMPATIBILITY_DATE } from "./compatibility.ts";

/**
 * The compiler isolate (`@flamingo/code-compiler`: oxc, as wasm), which only parses what it is
 * given (it never runs it), so one isolate serves every database. Its wasm loads lazily, on the
 * isolate's first start. What it answers goes through {@link plain}.
 */
export function compilerIsolate(loader: WorkerLoader): CompilerEntrypoint {
  return loader
    .get(`flamingo-compiler:${COMPILER_VERSION}`, async () => ({
      compatibilityDate: CODE_COMPATIBILITY_DATE,
      ...(await compilerModules()),
      globalOutbound: null,
      limits: { cpuMs: CODE_CPU_LIMIT_MS },
    }))
    .getEntrypoint() as unknown as CompilerEntrypoint;
}
