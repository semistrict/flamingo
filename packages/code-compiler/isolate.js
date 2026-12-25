// The main module of the compiler isolate (loaded as text into the Dynamic Worker Loader, next to
// `compiler.wasm`, the compiler itself: oxc, see `src/lib.rs`, with its wasm-bindgen glue, and `compiler.js`, which calls it). It
// turns the TypeScript of `code_execute` code and stored bindings into the JavaScript their
// isolates run, extracts a binding's declarations, and compiles the modules of sites' apps. It
// parses source and never runs it, so one isolate serves every database.
import { WorkerEntrypoint } from "cloudflare:workers";
import { createCompiler } from "./compiler.js";
import wasm from "./compiler.wasm";

const compiler = createCompiler(() => wasm);

export default class Compiler extends WorkerEntrypoint {
  /**
   * `source` (TypeScript; JavaScript is TypeScript too) as JavaScript, or its syntax errors. With
   * `declarations`, also its declarations (`.d.ts`), and what they could not express exactly
   * (`warnings`: a member without a type annotation shows as inferred, or `unknown`).
   */
  compile(source, { declarations = false } = {}) {
    return compiler.compile(source, declarations);
  }

  /**
   * `files` (`{ path, source }[]`), modules of the site whose files are `allPaths`, as the
   * JavaScript to serve at their paths: `{ modules, errors }`. Paths are within the site.
   */
  compileSite(files, allPaths) {
    return compiler.compileSite(files, allPaths);
  }
}
