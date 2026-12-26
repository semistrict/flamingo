/** `flamingo/vite`: what the builds of sites need besides Vite's own plugins. */
import { hideFunctionsThatRunLater } from "./run-later.ts";

export { fileRoutes, type FileRoutesOptions } from "./file-routes.ts";

const COMPILED = /\.(jsx|tsx?)$/;

/** The parts of a Vite plugin it has, so that its types need no Vite. */
export interface FunctionsRunLater {
  name: string;
  enforce: "pre";
  transform: {
    filter: { id: { include: RegExp; exclude: RegExp }; code: RegExp };
    handler(this: Parser, code: string, id: string): { code: string; map: null } | null;
  };
}

interface Parser {
  parse(code: string, options: { lang: "jsx" | "ts" | "tsx" }): object;
}

/**
 * A plugin for Vite, to put before `react({ compiler: true })`. Without it, components read what the
 * functions they give to hooks will need while they render, which fails when it is not there yet:
 * `useAction(() => env.TASKS.remove(open.id))` while nothing is `open`.
 */
export function functionsRunLater(): FunctionsRunLater {
  return {
    name: "flamingo:functions-run-later",
    enforce: "pre",
    transform: {
      filter: { id: { include: /\.(jsx|tsx?)(\?|$)/, exclude: /\/node_modules\// }, code: /\buse[A-Z0-9]/ },
      handler(code, id) {
        const lang = COMPILED.exec(id.split("?")[0]!)?.[1];
        if (!lang) return null;
        const hidden = hideFunctionsThatRunLater(code, this.parse(code, { lang: lang as "jsx" | "ts" | "tsx" }));
        return hidden === code ? null : { code: hidden, map: null };
      },
    },
  };
}
