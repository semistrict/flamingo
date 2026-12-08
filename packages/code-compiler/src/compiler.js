// The main module of the TypeScript compiler isolate (loaded as text into the Dynamic Worker
// Loader, next to `typescript.js`, the TypeScript compiler itself). It turns the TypeScript of
// `code_execute` code and stored bindings into the JavaScript their isolates run, and extracts a
// binding's declarations. It parses source and never runs it, so one isolate serves every database.
// No type checking: types are erased (`transpileModule`), and declarations come from each module on
// its own (`transpileDeclaration`, as with `isolatedDeclarations`), so no lib files are needed.
import { WorkerEntrypoint } from "cloudflare:workers";
import ts from "./typescript.js";

const COMPILER_OPTIONS = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  // A module is compiled on its own: keep every import as written (type-only ones are erased).
  isolatedModules: true,
};

/** `line:column: message` for each diagnostic. */
function describe(diagnostics) {
  return diagnostics.map((d) => {
    const message = ts.flattenDiagnosticMessageText(d.messageText, " ");
    if (!d.file || d.start === undefined) return message;
    const { line, character } = ts.getLineAndCharacterOfPosition(d.file, d.start);
    return `${line + 1}:${character + 1}: ${message}`;
  });
}

export default class Compiler extends WorkerEntrypoint {
  /**
   * `source` (TypeScript; JavaScript is TypeScript too) as JavaScript, or its syntax errors. With
   * `declarations`, also its declarations (`.d.ts`), and what they could not express exactly
   * (`warnings`: a member without a type annotation shows as inferred, or `unknown`).
   */
  compile(source, { declarations = false } = {}) {
    const fileName = "module.ts";
    const js = ts.transpileModule(source, { fileName, compilerOptions: COMPILER_OPTIONS, reportDiagnostics: true });
    const errors = describe(js.diagnostics ?? []);
    if (errors.length > 0) return { ok: false, errors };
    if (!declarations) return { ok: true, js: js.outputText };
    const dts = ts.transpileDeclaration(source, {
      fileName,
      compilerOptions: { ...COMPILER_OPTIONS, declaration: true },
      reportDiagnostics: true,
    });
    return { ok: true, js: js.outputText, declarations: dts.outputText, warnings: describe(dts.diagnostics ?? []) };
  }
}
