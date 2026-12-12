import { parse } from "acorn";
import { FlamingoError } from "@flamingo/protocol";

export const PAGE_EVAL_HINT = "Check the page script and its inputs. Handle rejected promises and return a JSON value. Check for side effects before retrying.";

const options = { ecmaVersion: "latest", allowAwaitOutsideFunction: true } as const;

/**
 * Prepare source without executing it. Keep the parser out of the page bundles.
 * Prefer expressions so object literals and anonymous functions keep their meaning.
 * For a script, return its last expression unless an earlier return wins.
 */
export function preparePageExpression(source: string): string {
  try {
    const expression = source.trimEnd().replace(/;+$/, "");
    const { body } = parse("(" + expression + "\n)", options);
    if (body.length === 1 && body[0]?.type === "ExpressionStatement") return expression;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }

  try {
    const { body } = parse(source, { ...options, allowReturnOutsideFunction: true });
    while (body.at(-1)?.type === "EmptyStatement") body.pop();
    const last = body.at(-1);
    if (last?.type === "ExpressionStatement") {
      // A trailing semicolon must not turn a function expression into a script.
      if (body.length === 1) return source.slice(last.expression.start, last.expression.end);
      source = source.slice(0, last.start) + "return " + source.slice(last.start);
    }
    return "async function () {\n" + source + "\n}";
  } catch (error) {
    throw new FlamingoError("INVALID_QUERY", "Invalid page script. " + (error instanceof Error ? error.message : String(error)), {
      hint: "Check the JavaScript syntax. Use top-level await or an async function for asynchronous work.",
    });
  }
}
