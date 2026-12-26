// Calls the compiler's wasm so that no source can spoil it for the next. Source that is nested too
// deeply runs out of stack in the middle of a call, and an instance that was left like that fails
// from then on, or worse. So whatever makes a call throw also ends the instance.
import { compile, initSync } from "./wasm/compiler-glue.js";

const CRASHED = "1:1: This is nested too deeply, or too large, to compile. Keep long data in the site's records.";

/** `loadModule` answers the compiled `compiler.wasm`, and is called once, when it is first needed. */
export function createCompiler(loadModule) {
  let module;
  let isReady = false;

  function start() {
    if (isReady) return;
    module ??= loadModule();
    initSync({ module });
  }

  return {
    compile(source, declarations) {
      start();
      // The instance counts as spoiled until the call is through.
      isReady = false;
      let result;
      try {
        result = compile(source, declarations);
      } catch {
        return { ok: false, errors: [CRASHED] };
      }
      isReady = true;
      return result;
    },
  };
}
