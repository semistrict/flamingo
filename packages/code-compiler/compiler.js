// Calls the compiler's wasm so that no source can spoil it for the next. Source that is nested too
// deeply runs out of stack in the middle of a call, and an instance that was left like that fails
// from then on, or worse. So whatever makes a call throw also ends the instance. The compiler isolate
// (`isolate.js`) and Node.js (`node.ts`) both use this.
import { compile, compileSite, initSync } from "./wasm/compiler-glue.js";

const CRASHED = "This is nested too deeply, or too large, to compile. Split it into smaller files, and keep long data in the site's records.";

/** `loadModule` answers the compiled `compiler.wasm`, and is called once, when it is first needed. */
export function createCompiler(loadModule) {
  let module;
  let isReady = false;

  function start() {
    if (isReady) return;
    module ??= loadModule();
    initSync({ module });
  }

  /** What `run` gives, or `onCrash()`. The instance counts as spoiled until `run` is through. */
  function call(run, onCrash) {
    start();
    isReady = false;
    let result;
    try {
      result = run();
    } catch {
      return onCrash();
    }
    isReady = true;
    return result;
  }

  function compileFiles(files, allPaths) {
    return call(
      () => compileSite(files, allPaths),
      () => {
        if (files.length === 1) return { modules: [], errors: [{ path: files[0].path, line: 1, column: 1, message: CRASHED }] };
        // One of them did it: which, shows when each is compiled by itself.
        const results = files.map((file) => compileFiles([file], allPaths));
        return { modules: results.flatMap(({ modules }) => modules), errors: results.flatMap(({ errors }) => errors) };
      },
    );
  }

  return {
    compile: (source, declarations) =>
      call(
        () => compile(source, declarations),
        () => ({ ok: false, errors: [`1:1: ${CRASHED}`] }),
      ),
    compileSite: compileFiles,
  };
}
