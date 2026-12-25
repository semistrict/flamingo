import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { createCompiler } from "./compiler.js";

const module = new WebAssembly.Module(readFileSync(new URL("./wasm/compiler.wasm", import.meta.url)));
let compiler: ReturnType<typeof createCompiler>;
beforeEach(() => {
  compiler = createCompiler(() => module);
});

const GOOD = { path: "good.jsx", source: "export default () => <p>Hi</p>;" };
const TOO_DEEP = {
  "nested brackets": `export default ${"[".repeat(50_000)}${"]".repeat(50_000)};`,
  "a long sum": `export default ${"1+".repeat(50_000)}1;`,
  "nested tags": `export default () => ${"<b>".repeat(20_000)}${"</b>".repeat(20_000)};`,
};

describe("source the compiler cannot get through", () => {
  it.each(Object.entries(TOO_DEEP))("is an error in its file, and leaves the compiler working: %s", (_, source) => {
    for (let round = 0; round < 5; round++) {
      const { modules, errors } = compiler.compileSite([GOOD, { path: "deep.jsx", source }], ["good.jsx", "deep.jsx"]);
      expect(errors).toEqual([{ path: "deep.jsx", line: 1, column: 1, message: expect.stringContaining("nested too deeply") }]);
      expect(modules.map(({ path }) => path)).toEqual(["good.jsx"]);
      expect(compiler.compile("export const a: number = 1;", true)).toMatchObject({ ok: true });
    }
  });

  it("is an error of a module on its own, too", () => {
    expect(compiler.compile(TOO_DEEP["nested brackets"], false)).toEqual({ ok: false, errors: [expect.stringMatching(/^1:1: .*nested too deeply/)] });
    expect(compiler.compile("export const a = 1;", false)).toMatchObject({ ok: true });
  });

  it("does not hide that the compiler itself is missing", () => {
    const broken = createCompiler(() => {
      throw new Error("no such file");
    });
    expect(() => broken.compileSite([GOOD], ["good.jsx"])).toThrow("no such file");
  });
});

describe("a file with very many of something", () => {
  it.each([
    ["imports", `import "./a.js";`, 60_000, 0],
    ["errors", "require(1);", 60_000, 50],
    ["syntax errors", "let a;", 60_000, 50],
  ])("does not take ever longer: %s", (_, statement, count, errorCount) => {
    const started = performance.now();
    const file = { path: "many.jsx", source: statement.repeat(count) };
    const { modules, errors } = compiler.compileSite([file], ["many.jsx", "a.js"]);
    expect(errors).toHaveLength(errorCount);
    if (errorCount === 0) expect(modules[0]?.imports.at(-1)).toMatchObject({ line: 1, column: statement.length * (count - 1) + 8 });
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});
