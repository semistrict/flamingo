import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { createCompiler } from "./compiler.js";

const module = new WebAssembly.Module(readFileSync(new URL("./wasm/compiler.wasm", import.meta.url)));
let compiler: ReturnType<typeof createCompiler>;
beforeEach(() => {
  compiler = createCompiler(() => module);
});

const GOOD = "export const a: number = 1;";
const TOO_DEEP = {
  "nested brackets": `export default ${"[".repeat(50_000)}${"]".repeat(50_000)};`,
  "a long sum": `export default ${"1+".repeat(50_000)}1;`,
};

describe("source the compiler cannot get through", () => {
  it.each(Object.entries(TOO_DEEP))("is an error, and leaves the compiler working: %s", (_, source) => {
    for (let round = 0; round < 5; round++) {
      expect(compiler.compile(source, false)).toEqual({ ok: false, errors: [expect.stringMatching(/^1:1: .*nested too deeply/)] });
      expect(compiler.compile(GOOD, true)).toMatchObject({ ok: true });
    }
  });

  it("does not hide that the compiler itself is missing", () => {
    const broken = createCompiler(() => {
      throw new Error("no such file");
    });
    expect(() => broken.compile(GOOD, false)).toThrow("no such file");
  });
});

it("does not take ever longer for a source with very many errors", () => {
  const started = performance.now();
  expect(compiler.compile("let a;".repeat(60_000), false)).toMatchObject({ ok: false, errors: { length: 50 } });
  expect(performance.now() - started).toBeLessThan(3_000);
});
