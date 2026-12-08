import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { compile as compileWasm, initSync } from "./wasm/compiler-glue.js";
import type { CompileResult } from "./index.ts";

// The `test` script builds the wasm first (`build.ts`), as the Worker's build does.
const compile = (source: string, declarations = false) => compileWasm(source, declarations) as CompileResult;

beforeAll(() => {
  initSync({ module: new WebAssembly.Module(readFileSync(new URL("./wasm/compiler.wasm", import.meta.url))) });
});

describe("the code compiler (oxc, wasm)", () => {
  it("erases types, leaving the JavaScript as written", () => {
    const result = compile(`import { RpcTarget, type WorkerEntrypoint } from "cloudflare:workers";
interface Step { by: number }
export default class Counter extends RpcTarget {
  declare private env: unknown;
  #n: number = 0;
  add({ by }: Step): number { return (this.#n += by) satisfies number; }
}`);
    expect(result).toEqual({
      ok: true,
      js: `import { RpcTarget } from "cloudflare:workers";
export default class Counter extends RpcTarget {
\t#n = 0;
\tadd({ by }) {
\t\treturn this.#n += by;
\t}
}
`,
    });
  });

  it("extracts declarations from the module alone: public API and doc comments, never private state", () => {
    const result = compile(
      `/** Greets people. */
export default class Greeter {
  #greeting = "hello";
  /** A greeting for \`name\`. */
  async hello(name: string): Promise<string> { return this.#greeting + " " + name; }
}`,
      true,
    );
    expect(result).toMatchObject({
      ok: true,
      declarations: `/** Greets people. */
export default class Greeter {
\t#private;
\t/** A greeting for \`name\`. */
\thello(name: string): Promise<string>;
}
`,
      warnings: [],
    });
  });

  it("warns where a declaration cannot say exactly what the source does", () => {
    expect(compile("export default class { async reset(everything) { return everything; } }", true)).toMatchObject({
      ok: true,
      warnings: [
        "1:36: TS9011: Parameter must have an explicit type annotation with --isolatedDeclarations.",
        "1:30: TS9008: Method must have an explicit return type annotation with --isolatedDeclarations.",
      ],
    });
  });

  it("refuses what does not parse, naming the line and column", () => {
    expect(compile("export default class {\n  go(: string) {}\n}")).toEqual({ ok: false, errors: ["2:6: Unexpected token"] });
  });
});
