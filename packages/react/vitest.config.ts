import { sep } from "node:path";
import { defineConfig, type Plugin } from "vitest/config";
import { compileReact } from "./scripts/build/react-compiler.ts";

const KIT = `${import.meta.dirname}${sep}src${sep}`;

/** The tests run the kit as it is built: compiled by React Compiler. */
const compiledKit: Plugin = {
  name: "compiled-kit",
  enforce: "pre",
  transform: { filter: { id: /\.tsx?$/ }, handler: async (source, id) => (id.startsWith(KIT) ? { code: await compileReact(id, source), moduleType: "jsx" } : undefined) },
};

export default defineConfig({
  plugins: [compiledKit],
  test: { environment: "happy-dom", include: ["test/**/*.test.{ts,tsx}"], setupFiles: ["test/support/setup.ts"] },
});
